// CASURECO III residential rates built into the app, so Estimated Cost works on any
// device (rates saved in the Rate Settings form live only in that browser).
// Sources: CASURECO III "Power Rates" advisories for October 2026 (Sept and Oct totals)
// and November 2026 (Nov total), Php per kWh, residential. The advisories state no
// effective dates, so calendar months are assumed, and the latest rate is carried
// into the following month until the next advisory is added.
import { findOverlappingRate, type RateRecord } from "./rates.ts";

export const DEFAULT_RATES: readonly RateRecord[] = [
  {
    month: "2026-09",
    advisoryDate: "2026-10-01",
    effectiveFrom: "2026-09-01",
    effectiveTo: "2026-09-30",
    ratePerKwh: 10.7766,
    source: "CASURECO III advisory, Oct 2026 · residential (Sept)",
  },
  {
    month: "2026-10",
    advisoryDate: "2026-10-01",
    effectiveFrom: "2026-10-01",
    effectiveTo: "2026-10-31",
    ratePerKwh: 11.1798,
    source: "CASURECO III advisory, Oct 2026 · residential (Oct)",
  },
  {
    month: "2026-11",
    advisoryDate: "2026-11-20",
    effectiveFrom: "2026-11-01",
    effectiveTo: "2026-12-31",
    ratePerKwh: 12.4496,
    source: "CASURECO III advisory, Nov 2026 · residential (Nov; also used for Dec)",
  },
];

/** Saved records win; a default is added only if no saved record has its month or overlaps its period. */
export function withDefaultRates(saved: readonly RateRecord[]): RateRecord[] {
  const merged = [...saved];
  for (const rate of DEFAULT_RATES) {
    if (merged.some((record) => record.month === rate.month) || findOverlappingRate(merged, rate)) continue;
    merged.push(rate);
  }
  return merged.sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
}
