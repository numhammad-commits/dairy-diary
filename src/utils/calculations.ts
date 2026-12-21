import { Contact, LedgerEntry, PaymentRecord } from '../types/dairy';

export interface CustomerMonthFinancials {
  customerId: string;
  monthKey: string;
  liters: number;
  amount: number;
  received: number;
  due: number; // max(0, amount - received)
  previousDue: number;
  totalOutstanding: number;
  entriesCount: number;
}

/**
 * Single source of truth for ONE customer's monthly financials:
 * Due = Amount - Received (for a given customer, given month)
 */
export function getCustomerMonthDue(
  contact: Contact,
  monthKey: string,
  entries: LedgerEntry[],
  paymentRecords: PaymentRecord[] = []
): CustomerMonthFinancials {
  const cEntries = entries.filter(
    (e) => e.contactId === contact.id && e.date.startsWith(monthKey)
  );

  const cPayments = paymentRecords.filter(
    (p) =>
      (p.contactId === contact.id || p.contactName === contact.name) &&
      (p.billingMonth ? p.billingMonth === monthKey : p.date.startsWith(monthKey))
  );

  // De-duplicate any duplicate payment records with identical signature
  const seenPayments = new Set<string>();
  const uniquePayments = cPayments.filter((p) => {
    const sig = `${p.id}_${p.date}_${p.timestamp || ''}_${p.amount}`;
    if (seenPayments.has(sig)) return false;
    seenPayments.add(sig);
    return true;
  });

  // This sums `totalAmount`/`receivedAmount` generically across every entry, so dairy
  // product entries (Yogurt, Paneer, Ghee, etc. — see LedgerEntry.entryType in
  // types/dairy.ts) are already included here exactly like milk, with no formula changes
  // needed. Only `liters` below stays milk-specific (product entries always report
  // liters: 0).
  const liters = cEntries.reduce((sum, e) => sum + e.liters, 0);
  const amount = cEntries.reduce((sum, e) => sum + e.totalAmount, 0);
  const entriesReceived = cEntries.reduce((sum, e) => sum + (e.receivedAmount || 0), 0);
  const paymentsReceived = uniquePayments.reduce((sum, p) => sum + (p.amount || 0), 0);
  const received = entriesReceived + paymentsReceived;

  // Due = Amount - Received (until it reaches 0)
  const due = Math.max(0, amount - received);

  // Previous balance = sum of unpaid due for ALL months BEFORE the selected month
  const priorEntries = entries.filter(
    (e) => e.contactId === contact.id && e.date.substring(0, 7) < monthKey
  );
  const priorPayments = paymentRecords.filter(
    (p) =>
      (p.contactId === contact.id || p.contactName === contact.name) &&
      (p.billingMonth || p.date.substring(0, 7)) < monthKey
  );

  const seenPrior = new Set<string>();
  const uniquePriorPayments = priorPayments.filter((p) => {
    const sig = `${p.id}_${p.date}_${p.timestamp || ''}_${p.amount}_${p.billingMonth || ''}`;
    if (seenPrior.has(sig)) return false;
    seenPrior.add(sig);
    return true;
  });

  const priorAmount = priorEntries.reduce((sum, e) => sum + e.totalAmount, 0);
  const priorReceived =
    priorEntries.reduce((sum, e) => sum + (e.receivedAmount || 0), 0) +
    uniquePriorPayments.reduce((sum, p) => sum + (p.amount || 0), 0);
  const previousDue = Math.max(0, priorAmount - priorReceived);

  // Current Month Outstanding = (Milk Amount for current month) - (Payments Received in current month)
  const totalOutstanding = due;

  return {
    customerId: contact.id,
    monthKey,
    liters,
    amount,
    received,
    due,
    previousDue,
    totalOutstanding,
    entriesCount: cEntries.length,
  };
}

/**
 * Tab Summary calculation across a group of contacts (Buy, Sell, or All).
 * CRITICAL RULE (Warning 5):
 * Total Due = SUM of each customer's (Amount - Received)
 * NOT a global Amount minus global Received.
 */
export function getTabSummary(
  targetContacts: Contact[],
  monthKey: string,
  entries: LedgerEntry[],
  paymentRecords: PaymentRecord[] = []
) {
  let totalLiters = 0;
  let totalAmount = 0;
  let totalReceived = 0;
  let totalDue = 0;
  let totalOutstanding = 0;
  let totalPreviousDue = 0;

  for (const contact of targetContacts) {
    const fin = getCustomerMonthDue(contact, monthKey, entries, paymentRecords);
    totalLiters += fin.liters;
    totalAmount += fin.amount;
    totalReceived += fin.received;
    totalDue += fin.due; // SUM of each customer's Due!
    totalOutstanding += fin.due; // Current Month Outstanding (live entries - payments)
    totalPreviousDue += fin.previousDue;
  }

  return {
    totalLiters,
    totalAmount,
    totalReceived,
    totalDue,
    totalOutstanding,
    totalPreviousDue,
  };
}

export type DeliveryPredictionReason = 'daily' | 'weekday' | 'cadence' | 'new' | 'irregular';

export interface DeliveryPrediction {
  predicted: boolean;
  reason: DeliveryPredictionReason;
}

const ROUTE_HISTORY_WINDOW_DAYS = 30;

function parseLocalDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function daysBetween(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

/**
 * Smart Next-Day/5-Day Route prediction: does this customer usually take milk on
 * `targetDate`? Looks at the 30 days of milk entries ending the day before `today`
 * (future days obviously have none yet, so the window is always anchored to "today").
 *
 * Checked in order:
 * 1. Too little history (<5 milk entries ever) -> predict YES ("new" customer, safer to
 *    show than silently drop from the route).
 * 2. Delivers on >=85% of days in the window -> predict YES every day ("daily"),
 *    regardless of weekday noise (Warning 4: daily customers must never be hidden).
 * 3. That weekday occurred >=2 times in the window and was hit >=60% of the time ->
 *    predict YES ("weekday" pattern, e.g. only Mon/Thu).
 * 4. Otherwise, for "every N days" customers with no single clean weekday: predict YES
 *    if targetDate lands within 1 day of the next expected multiple of their average
 *    delivery gap ("cadence").
 * 5. Otherwise predict NO ("irregular") — still shown in the UI with an unchecked,
 *    overridable checkbox (Warning 5).
 */
export function predictDeliveryForDate(
  contact: Contact,
  entries: LedgerEntry[],
  targetDate: string,
  today: string
): DeliveryPrediction {
  const todayD = parseLocalDate(today);
  const targetD = parseLocalDate(targetDate);
  const targetWeekday = targetD.getDay();

  const windowStart = new Date(todayD);
  windowStart.setDate(windowStart.getDate() - ROUTE_HISTORY_WINDOW_DAYS);

  // Only real milk deliveries count — product entries (Yogurt, Ghee, etc.) always report
  // liters: 0 and aren't part of the milk route.
  const milkEntries = entries.filter(
    (e) => e.contactId === contact.id && (e.entryType === 'milk' || e.entryType === undefined)
  );

  if (milkEntries.length < 5) {
    return { predicted: true, reason: 'new' };
  }

  const windowEntries = milkEntries.filter((e) => {
    const d = parseLocalDate(e.date);
    return d >= windowStart && d < todayD;
  });

  // Distinct delivery DATES (a contact can have both a morning and evening entry on one
  // date — that still only counts as one delivery day).
  const deliveryDates = Array.from(new Set(windowEntries.map((e) => e.date))).sort();

  const frequencyRatio = deliveryDates.length / ROUTE_HISTORY_WINDOW_DAYS;
  if (frequencyRatio >= 0.85) {
    return { predicted: true, reason: 'daily' };
  }

  const weekdayOccurrences = new Array(7).fill(0);
  const weekdayHits = new Array(7).fill(0);
  for (let i = 1; i <= ROUTE_HISTORY_WINDOW_DAYS; i++) {
    const d = new Date(todayD);
    d.setDate(d.getDate() - i);
    weekdayOccurrences[d.getDay()]++;
  }
  deliveryDates.forEach((dateStr) => {
    weekdayHits[parseLocalDate(dateStr).getDay()]++;
  });

  const isWeekdayPattern =
    weekdayOccurrences[targetWeekday] >= 2 &&
    weekdayHits[targetWeekday] / weekdayOccurrences[targetWeekday] >= 0.6;
  if (isWeekdayPattern) {
    return { predicted: true, reason: 'weekday' };
  }

  if (deliveryDates.length >= 2 && frequencyRatio >= 0.25) {
    const gaps: number[] = [];
    for (let i = 1; i < deliveryDates.length; i++) {
      gaps.push(daysBetween(parseLocalDate(deliveryDates[i - 1]), parseLocalDate(deliveryDates[i])));
    }
    const avgGap = Math.round(gaps.reduce((s, g) => s + g, 0) / gaps.length);
    if (avgGap >= 2) {
      const lastDeliveryDate = parseLocalDate(deliveryDates[deliveryDates.length - 1]);
      const daysSinceLast = daysBetween(lastDeliveryDate, targetD);
      const remainder = ((daysSinceLast % avgGap) + avgGap) % avgGap;
      const distanceToMultiple = Math.min(remainder, avgGap - remainder);
      if (distanceToMultiple <= 1) {
        return { predicted: true, reason: 'cadence' };
      }
    }
  }

  return { predicted: false, reason: 'irregular' };
}

// =========================================================================
// Reports "Daily % & Avg (Buy/Sell)" — single source of truth for the per-day
// (or per-month, for Yearly) Buy/Sell percentage, average-per-elapsed-day,
// and gross-margin math used by ReportsView.tsx. All division is zero-guarded
// via safeDiv, returning null (displayed as "—" by the caller) rather than
// NaN/Infinity.
// =========================================================================

export function safeDiv(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

/**
 * Calendar days from periodStart through `today`, inclusive, capped to the
 * selected range:
 * - Period entirely in the past (periodEnd < today): full range day count.
 * - Period entirely in the future (periodStart > today): 0 (nothing elapsed yet).
 * - Otherwise: periodStart..today inclusive (today is guaranteed <= periodEnd here).
 */
export function getElapsedDaysInPeriod(periodStart: string, periodEnd: string, today: string): number {
  const start = parseLocalDate(periodStart);
  const end = parseLocalDate(periodEnd);
  const now = parseLocalDate(today);
  if (end.getTime() < start.getTime()) return 0;
  if (end.getTime() < now.getTime()) return daysBetween(start, end) + 1;
  if (start.getTime() > now.getTime()) return 0;
  return daysBetween(start, now) + 1;
}

export interface DailyBuySellStat {
  date: string; // "YYYY-MM-DD" per day, or "YYYY-MM" per month when binned monthly
  buyLiters: number;
  sellLiters: number;
  buyAmount: number;
  sellAmount: number;
  buyPctOfPeriod: number | null; // % of period total Buy L — null ("—") only if the period has no Buy data at all
  sellPctOfPeriod: number | null; // % of period total Sell L — null ("—") only if the period has no Sell data at all
  buySplitPct: number | null; // this row's Buy share of (Buy+Sell) — null if the period has no Buy data at all
  sellSplitPct: number | null; // this row's Sell share of (Buy+Sell) — null if the period has no Sell data at all
  avgBuyRate: number | null; // Rs/L = buyAmount / buyLiters, null if buyLiters is 0
  avgSellRate: number | null; // Rs/L = sellAmount / sellLiters, null if sellLiters is 0
  grossMarginPerLiter: number | null; // avgSellRate - avgBuyRate, null unless both rates exist
  marginPct: number | null; // (grossMarginPerLiter / avgBuyRate) * 100, null unless avgBuyRate exists
}

export interface BuySellPeriodSummary {
  binBy: 'day' | 'month';
  days: DailyBuySellStat[];
  totalBuyLiters: number;
  totalSellLiters: number;
  totalBuyAmount: number;
  totalSellAmount: number;
  hasBuyData: boolean; // false when the scoped entries have zero Buy-side liters (e.g. Type filter = Sell)
  hasSellData: boolean; // false when the scoped entries have zero Sell-side liters (e.g. Type filter = Buy)
  elapsedDays: number;
  activeDaysWithEntries: number; // distinct calendar days (never months) with at least one entry in the period
  avgBuyLitersPerDay: number | null;
  avgSellLitersPerDay: number | null;
  avgBuyLitersPerActiveDay: number | null;
  avgSellLitersPerActiveDay: number | null;
  overallBuyPct: number | null; // totalBuyL / (totalBuyL + totalSellL) * 100
  overallSellPct: number | null;
  avgBuyRate: number | null; // totalBuyAmount / totalBuyLiters
  avgSellRate: number | null; // totalSellAmount / totalSellLiters
  grossMarginPerLiter: number | null;
  summaryMarginAmount: number; // totalSellAmount - totalBuyAmount (always a plain number, never null)
  summaryMarginPct: number | null; // summaryMarginAmount / totalBuyAmount * 100, null if totalBuyAmount is 0
}

/**
 * Buy/Sell daily percentages, average-per-elapsed-day, and gross margin for a Reports
 * period. `milkEntries` must already be filtered by the caller (period/date range, Type,
 * Shift, Item, Search) — this function only splits Buy vs Sell (via `getRole`) and does
 * the day-by-day (or month-by-month) math; no entry filtering happens in here.
 */
export function computeBuySellPeriodSummary(
  milkEntries: LedgerEntry[],
  periodStart: string,
  periodEnd: string,
  today: string,
  getRole: (entry: LedgerEntry) => 'buyer' | 'seller',
  binBy: 'day' | 'month' = 'day'
): BuySellPeriodSummary {
  const byDate = new Map<string, LedgerEntry[]>();
  milkEntries.forEach((e) => {
    const list = byDate.get(e.date);
    if (list) list.push(e);
    else byDate.set(e.date, [e]);
  });

  const start = parseLocalDate(periodStart);
  const end = parseLocalDate(periodEnd);

  // Build the ordered list of bin keys ("YYYY-MM-DD" per day, or "YYYY-MM" per month)
  // together with the raw entries belonging to each bin.
  const rawBins: { key: string; entries: LedgerEntry[] }[] = [];

  if (binBy === 'day') {
    const totalDaysInRange = Math.max(0, daysBetween(start, end) + 1);
    for (let i = 0; i < totalDaysInRange; i++) {
      const d = new Date(start);
      d.setDate(d.getDate() + i);
      const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      rawBins.push({ key: dateStr, entries: byDate.get(dateStr) || [] });
    }
  } else {
    let cursor = new Date(start.getFullYear(), start.getMonth(), 1);
    const endMonth = new Date(end.getFullYear(), end.getMonth(), 1);
    while (cursor.getTime() <= endMonth.getTime()) {
      const monthKey = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}`;
      const monthEntries: LedgerEntry[] = [];
      byDate.forEach((list, dateStr) => {
        if (dateStr.startsWith(monthKey)) monthEntries.push(...list);
      });
      rawBins.push({ key: monthKey, entries: monthEntries });
      cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
    }
  }

  let totalBuyLiters = 0;
  let totalSellLiters = 0;
  let totalBuyAmount = 0;
  let totalSellAmount = 0;

  const rawTotals = rawBins.map((bin) => {
    let buyLiters = 0;
    let sellLiters = 0;
    let buyAmount = 0;
    let sellAmount = 0;
    bin.entries.forEach((e) => {
      if (getRole(e) === 'seller') {
        buyLiters += e.liters;
        buyAmount += e.totalAmount;
      } else {
        sellLiters += e.liters;
        sellAmount += e.totalAmount;
      }
    });
    totalBuyLiters += buyLiters;
    totalSellLiters += sellLiters;
    totalBuyAmount += buyAmount;
    totalSellAmount += sellAmount;
    return { date: bin.key, buyLiters, sellLiters, buyAmount, sellAmount };
  });

  // Distinct calendar DAYS (never months, regardless of binBy) with at least one entry
  // in the period — this is what "active days" means for the Avg/day label.
  // buyActiveDays/sellActiveDays are role-specific (a day can be active for one side but
  // not the other) — used as the denominator for the per-active-day averages below, so a
  // Buy-only day and a Sell-only day don't get lumped into one combined count.
  let activeDaysWithEntries = 0;
  let buyActiveDays = 0;
  let sellActiveDays = 0;
  byDate.forEach((entriesForDate, dateStr) => {
    if (dateStr < periodStart || dateStr > periodEnd) return;
    activeDaysWithEntries++;
    if (entriesForDate.some((e) => getRole(e) === 'seller')) buyActiveDays++;
    if (entriesForDate.some((e) => getRole(e) === 'buyer')) sellActiveDays++;
  });

  const hasBuyData = totalBuyLiters > 0;
  const hasSellData = totalSellLiters > 0;

  const days: DailyBuySellStat[] = rawTotals.map((d) => {
    const avgBuyRate = safeDiv(d.buyAmount, d.buyLiters);
    const avgSellRate = safeDiv(d.sellAmount, d.sellLiters);
    const grossMarginPerLiter = avgBuyRate !== null && avgSellRate !== null ? avgSellRate - avgBuyRate : null;
    const marginPct =
      grossMarginPerLiter !== null && avgBuyRate !== null && avgBuyRate > 0
        ? (grossMarginPerLiter / avgBuyRate) * 100
        : null;
    const rowTotal = d.buyLiters + d.sellLiters;
    return {
      date: d.date,
      buyLiters: d.buyLiters,
      sellLiters: d.sellLiters,
      buyAmount: d.buyAmount,
      sellAmount: d.sellAmount,
      buyPctOfPeriod: hasBuyData ? (d.buyLiters / totalBuyLiters) * 100 : null,
      sellPctOfPeriod: hasSellData ? (d.sellLiters / totalSellLiters) * 100 : null,
      buySplitPct: hasBuyData ? (rowTotal > 0 ? (d.buyLiters / rowTotal) * 100 : 0) : null,
      sellSplitPct: hasSellData ? (rowTotal > 0 ? (d.sellLiters / rowTotal) * 100 : 0) : null,
      avgBuyRate,
      avgSellRate,
      grossMarginPerLiter,
      marginPct,
    };
  });

  const elapsedDays = getElapsedDaysInPeriod(periodStart, periodEnd, today);
  const avgBuyLitersPerDay = safeDiv(totalBuyLiters, elapsedDays);
  const avgSellLitersPerDay = safeDiv(totalSellLiters, elapsedDays);
  const avgBuyLitersPerActiveDay = safeDiv(totalBuyLiters, buyActiveDays);
  const avgSellLitersPerActiveDay = safeDiv(totalSellLiters, sellActiveDays);
  const totalLiters = totalBuyLiters + totalSellLiters;
  const overallBuyPct = totalLiters > 0 ? (totalBuyLiters / totalLiters) * 100 : null;
  const overallSellPct = totalLiters > 0 ? (totalSellLiters / totalLiters) * 100 : null;
  const avgBuyRate = safeDiv(totalBuyAmount, totalBuyLiters);
  const avgSellRate = safeDiv(totalSellAmount, totalSellLiters);
  const grossMarginPerLiter = avgBuyRate !== null && avgSellRate !== null ? avgSellRate - avgBuyRate : null;
  const summaryMarginAmount = totalSellAmount - totalBuyAmount;
  const summaryMarginPct = totalBuyAmount > 0 ? (summaryMarginAmount / totalBuyAmount) * 100 : null;

  return {
    binBy,
    days,
    totalBuyLiters,
    totalSellLiters,
    totalBuyAmount,
    totalSellAmount,
    hasBuyData,
    hasSellData,
    elapsedDays,
    activeDaysWithEntries,
    avgBuyLitersPerDay,
    avgSellLitersPerDay,
    avgBuyLitersPerActiveDay,
    avgSellLitersPerActiveDay,
    overallBuyPct,
    overallSellPct,
    avgBuyRate,
    avgSellRate,
    grossMarginPerLiter,
    summaryMarginAmount,
    summaryMarginPct,
  };
}

export interface BuySellBasisAverages {
  basisDate: string;
  elapsedDays: number;
  activeDaysWithEntries: number;
  totalBuyLiters: number;
  totalSellLiters: number;
  totalBuyAmount: number;
  totalSellAmount: number;
  hasBuyData: boolean;
  hasSellData: boolean;
  avgBuyLitersPerElapsedDay: number | null;
  avgSellLitersPerElapsedDay: number | null;
  avgBuyLitersPerActiveDay: number | null;
  avgSellLitersPerActiveDay: number | null;
  avgBuyRate: number | null;
  avgSellRate: number | null;
  grossMarginPerLiter: number | null;
  marginPct: number | null;
  marginAmount: number;
}

/**
 * Buy/Sell averages/rates/margin scoped to entries dated on or before `basisDate` —
 * independent of computeBuySellPeriodSummary's full-period totals and daily breakdown.
 * Powers the Reports "Average basis" toggle (Present-today vs Up-to-latest-entry-date).
 */
export function computeBuySellBasisAverages(
  milkEntries: LedgerEntry[],
  periodStart: string,
  basisDate: string,
  getRole: (entry: LedgerEntry) => 'buyer' | 'seller'
): BuySellBasisAverages {
  const scoped = milkEntries.filter((e) => e.date <= basisDate);

  let totalBuyLiters = 0;
  let totalSellLiters = 0;
  let totalBuyAmount = 0;
  let totalSellAmount = 0;
  const activeDates = new Set<string>();
  const buyActiveDates = new Set<string>();
  const sellActiveDates = new Set<string>();

  scoped.forEach((e) => {
    activeDates.add(e.date);
    if (getRole(e) === 'seller') {
      totalBuyLiters += e.liters;
      totalBuyAmount += e.totalAmount;
      buyActiveDates.add(e.date);
    } else {
      totalSellLiters += e.liters;
      totalSellAmount += e.totalAmount;
      sellActiveDates.add(e.date);
    }
  });

  const hasBuyData = totalBuyLiters > 0;
  const hasSellData = totalSellLiters > 0;
  const elapsedDays = getElapsedDaysInPeriod(periodStart, basisDate, basisDate);
  const activeDaysWithEntries = activeDates.size;
  const avgBuyLitersPerElapsedDay = safeDiv(totalBuyLiters, elapsedDays);
  const avgSellLitersPerElapsedDay = safeDiv(totalSellLiters, elapsedDays);
  const avgBuyLitersPerActiveDay = safeDiv(totalBuyLiters, buyActiveDates.size);
  const avgSellLitersPerActiveDay = safeDiv(totalSellLiters, sellActiveDates.size);
  const avgBuyRate = safeDiv(totalBuyAmount, totalBuyLiters);
  const avgSellRate = safeDiv(totalSellAmount, totalSellLiters);
  const grossMarginPerLiter = avgBuyRate !== null && avgSellRate !== null ? avgSellRate - avgBuyRate : null;
  const marginAmount = totalSellAmount - totalBuyAmount;
  const marginPct =
    grossMarginPerLiter !== null && avgBuyRate !== null && avgBuyRate > 0
      ? (grossMarginPerLiter / avgBuyRate) * 100
      : null;

  return {
    basisDate,
    elapsedDays,
    activeDaysWithEntries,
    totalBuyLiters,
    totalSellLiters,
    totalBuyAmount,
    totalSellAmount,
    hasBuyData,
    hasSellData,
    avgBuyLitersPerElapsedDay,
    avgSellLitersPerElapsedDay,
    avgBuyLitersPerActiveDay,
    avgSellLitersPerActiveDay,
    avgBuyRate,
    avgSellRate,
    grossMarginPerLiter,
    marginPct,
    marginAmount,
  };
}
