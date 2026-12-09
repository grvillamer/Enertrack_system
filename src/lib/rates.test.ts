import { test } from "node:test";
import assert from "node:assert/strict";
import { costTile, findOverlappingRate, findRateForDate, priceUsage, type RateRecord } from "./rates.ts";

const october: RateRecord = {
  month: "2026-10",
  advisoryDate: "2026-10-10",
  effectiveFrom: "2026-10-16",
  effectiveTo: "2026-10-23",
  ratePerKwh: 12.5,
  source: "test",
};
const november: RateRecord = {
  month: "2026-11",
  advisoryDate: "2026-10-20",
  effectiveFrom: "2026-10-24",
  effectiveTo: "2026-11-23",
  ratePerKwh: 13,
  source: "test",
};
const rates = [october, november];

test("finds the rate for a date inside the effective period", () => {
  assert.equal(findRateForDate(rates, "2026-10-20"), october);
  assert.equal(findRateForDate(rates, "2026-11-05"), november);
});

test("effective-from and effective-through dates are inclusive", () => {
  assert.equal(findRateForDate(rates, "2026-10-16"), october);
  assert.equal(findRateForDate(rates, "2026-10-23"), october);
  assert.equal(findRateForDate(rates, "2026-10-24"), november);
  assert.equal(findRateForDate(rates, "2026-11-23"), november);
});

test("no rate applies before the first effective period", () => {
  assert.equal(findRateForDate(rates, "2026-10-15"), undefined);
});

test("no rate applies after the last effective period", () => {
  assert.equal(findRateForDate(rates, "2026-11-24"), undefined);
});

test("no rate applies when there are no saved records", () => {
  assert.equal(findRateForDate([], "2026-10-20"), undefined);
});

test("prices only hours that have an applicable rate", () => {
  const result = priceUsage(
    [
      { date: "2026-10-15", kwh: 5, hours: 24 },
      { date: "2026-10-16", kwh: 4, hours: 20 },
    ],
    rates,
  );
  assert.deepEqual(result, { cost: 50, pricedHours: 20, totalHours: 44 });
});

test("cost is null, not zero, when no rate applies", () => {
  assert.deepEqual(priceUsage([{ date: "2026-10-01", kwh: 3, hours: 24 }], rates), {
    cost: null,
    pricedHours: 0,
    totalHours: 24,
  });
  assert.equal(priceUsage([{ date: "2026-10-20", kwh: 3, hours: 24 }], []).cost, null);
});

test("detects overlapping effective periods but allows replacing the same month", () => {
  const overlapping = { ...november, month: "2026-12", effectiveFrom: "2026-11-20", effectiveTo: "2026-12-20" };
  assert.equal(findOverlappingRate(rates, overlapping), november);
  const adjacent = { ...november, month: "2026-12", effectiveFrom: "2026-11-24", effectiveTo: "2026-12-23" };
  assert.equal(findOverlappingRate(rates, adjacent), undefined);
  const replacement = { ...november, ratePerKwh: 14 };
  assert.equal(findOverlappingRate(rates, replacement), undefined);
});

test("cost tile: all recorded hours priced shows the amount with no subtitle", () => {
  assert.deepEqual(costTile(48, 48, 157.27), { coverage: "full", amount: 157.27, subtitle: null });
});

test("cost tile: partly priced shows the amount and the priced-hours subtitle", () => {
  const days = [
    { date: "2026-10-22", kwh: 6.4034, hours: 12 },
    { date: "2026-10-24", kwh: 7.7251, hours: 24 },
  ];
  const priced = priceUsage(days, [november]);
  const tile = costTile(priced.pricedHours, priced.totalHours, priced.cost ?? 0);
  assert.equal(tile.coverage, "partial");
  assert.equal(tile.amount, 100.43);
  assert.equal(tile.subtitle, "24 of 36 hrs priced");
});

test("cost tile: nothing priced shows no amount and 0 of recorded", () => {
  const priced = priceUsage([{ date: "2026-10-20", kwh: 6.3451, hours: 24 }], []);
  assert.deepEqual(costTile(priced.pricedHours, 169, 0), { coverage: "none", amount: null, subtitle: "0 of 169 hrs priced" });
});

test("built-in CASURECO III rates fill months that have no saved rate", async () => {
  const { DEFAULT_RATES, withDefaultRates } = await import("./defaultRates.ts");
  const merged = withDefaultRates([]);
  assert.equal(merged.length, DEFAULT_RATES.length);
  assert.equal(findRateForDate(merged, "2026-10-16")?.ratePerKwh, 11.1798);
  assert.equal(findRateForDate(merged, "2026-10-31")?.ratePerKwh, 11.1798);
  assert.equal(findRateForDate(merged, "2026-11-01")?.ratePerKwh, 12.4496);
  assert.equal(findRateForDate(merged, "2026-09-15")?.ratePerKwh, 10.7766);
  assert.equal(findRateForDate(merged, "2026-12-15")?.ratePerKwh, 12.4496);
  assert.equal(findRateForDate(merged, "2027-01-01"), undefined);
});

test("a rate saved in the browser wins over the built-in rate", async () => {
  const { withDefaultRates } = await import("./defaultRates.ts");
  const saved = [{ month: "2026-10", advisoryDate: "2026-10-05", effectiveFrom: "2026-10-05", effectiveTo: "2026-11-04", ratePerKwh: 12, source: "bill" }];
  const merged = withDefaultRates(saved);
  assert.equal(findRateForDate(merged, "2026-10-20")?.ratePerKwh, 12);
  assert.equal(merged.filter((rate) => rate.month === "2026-10").length, 1);
});
