// Rate lookup for estimated cost. All dates are "YYYY-MM-DD" calendar dates in
// Philippine time (Asia/Manila); effective periods are inclusive on both ends.

export type RateRecord = {
  month: string;
  advisoryDate: string;
  effectiveFrom: string;
  effectiveTo: string;
  ratePerKwh: number;
  source: string;
  /** ISO time the record was saved; display only. Older records may not have it. */
  savedAt?: string;
};

export type DayUsage = {
  date: string;
  kwh: number;
  hours: number;
};

export type PricedUsage = {
  cost: number | null;
  pricedHours: number;
  totalHours: number;
};

export function findRateForDate(rates: readonly RateRecord[], date: string): RateRecord | undefined {
  return rates.find((rate) => rate.effectiveFrom <= date && date <= rate.effectiveTo);
}

export function findOverlappingRate(rates: readonly RateRecord[], candidate: RateRecord): RateRecord | undefined {
  // A record with the same advisory month is replaced on save, so it is not an overlap.
  return rates.find((rate) =>
    rate.month !== candidate.month
    && rate.effectiveFrom <= candidate.effectiveTo
    && candidate.effectiveFrom <= rate.effectiveTo);
}

export type CostTile = {
  /** "full" = every recorded hour priced; "partial" = some; "none" = no hour priced */
  coverage: "full" | "partial" | "none";
  /** peso amount to show, or null when no hour is priced */
  amount: number | null;
  /** "{priced} of {recorded} hrs priced", or null when every recorded hour is priced */
  subtitle: string | null;
};

// Display summary for the Estimated Cost tile. Takes the same priced/recorded hour
// counts as the cost chart message so the two always agree.
export function costTile(pricedHours: number, recordedHours: number, totalCost: number): CostTile {
  const subtitle = `${pricedHours} of ${recordedHours} hrs priced`;
  if (pricedHours <= 0) return { coverage: "none", amount: null, subtitle };
  if (pricedHours >= recordedHours) return { coverage: "full", amount: totalCost, subtitle: null };
  return { coverage: "partial", amount: totalCost, subtitle };
}

// Cost is the sum of kWh × rate for hours whose date has an applicable rate.
// Hours without an applicable rate are left unpriced; cost is null when none are priced.
export function priceUsage(days: readonly DayUsage[], rates: readonly RateRecord[]): PricedUsage {
  let cost = 0;
  let pricedHours = 0;
  let totalHours = 0;
  for (const day of days) {
    totalHours += day.hours;
    const rate = findRateForDate(rates, day.date);
    if (!rate) continue;
    cost += day.kwh * rate.ratePerKwh;
    pricedHours += day.hours;
  }
  return { cost: pricedHours > 0 ? +cost.toFixed(2) : null, pricedHours, totalHours };
}
