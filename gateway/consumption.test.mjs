import { test } from "node:test";
import assert from "node:assert/strict";
import { findMissingHours, sampleEnergy, scheduledHours, summarizeHours } from "./consumption.mjs";
import { priceUsage } from "../src/lib/rates.ts";

// Helpers: hour keys are Philippine time "YYYY-MM-DDTHH".
const hoursOfDay = (date, skip = []) =>
  Array.from({ length: 24 }, (_, h) => `${date}T${String(h).padStart(2, "0")}`).filter((key) => !skip.includes(key.slice(11)));
const rowsFor = (hourKeys) => hourKeys.map((hour) => ({ hour, kwh: 0.25, peak_w: 500, samples: 60, flagged: 0 }));
// 2026-11-07 10:30 Philippine time.
const NOW = Date.parse("2026-11-07T10:30:00+08:00");
const sum = (buckets, key) => buckets.reduce((total, bucket) => total + bucket[key], 0);

test("a range with no gaps has zero missing hours", () => {
  const recorded = [...hoursOfDay("2026-10-16"), ...hoursOfDay("2026-10-17")];
  assert.deepEqual(findMissingHours(recorded, { startDate: "2026-10-16", endDate: "2026-10-17", nowMs: NOW }), []);
  const buckets = summarizeHours("daily", rowsFor(recorded), { startDate: "2026-10-16", endDate: "2026-10-17", nowMs: NOW });
  assert.equal(sum(buckets, "missing_hours"), 0);
  assert.equal(sum(buckets, "hours_recorded"), 48);
});

test("a range with gaps counts every scheduled hour without a reading", () => {
  const recorded = [
    ...hoursOfDay("2026-10-21", ["13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23"]),
    ...hoursOfDay("2026-10-22", ["00", "01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11"]),
  ];
  const missing = findMissingHours(recorded, { startDate: "2026-10-21", endDate: "2026-10-22", nowMs: NOW });
  assert.equal(missing.length, 23);
  const buckets = summarizeHours("daily", rowsFor(recorded), { startDate: "2026-10-21", endDate: "2026-10-22", nowMs: NOW });
  assert.deepEqual(buckets.map((bucket) => bucket.missing_hours), [11, 12]);
  // The same function drives every period, so the totals agree.
  for (const period of ["hourly", "weekly", "monthly"]) {
    const other = summarizeHours(period, rowsFor(recorded), { startDate: "2026-10-21", endDate: "2026-10-22", nowMs: NOW });
    if (period !== "hourly") assert.equal(sum(other, "missing_hours"), 23, period);
  }
});

test("a partial current day counts only hours that have passed", () => {
  // Readings until 07:00; it is now 10:30, so 08:00 and 09:00 are missing, 10:00 is not yet complete.
  const recorded = hoursOfDay("2026-11-07").slice(0, 8);
  const slots = scheduledHours(recorded, { startDate: "2026-11-07", endDate: "2026-11-07", nowMs: NOW });
  assert.equal(slots[slots.length - 1], "2026-11-07T09");
  assert.deepEqual(findMissingHours(recorded, { startDate: "2026-11-07", endDate: "2026-11-07", nowMs: NOW }), [
    "2026-11-07T08",
    "2026-11-07T09",
  ]);
  // A reading already stored in the current hour is shown, never counted as missing.
  const withCurrent = [...hoursOfDay("2026-11-07").slice(0, 10), "2026-11-07T10"];
  assert.deepEqual(findMissingHours(withCurrent, { startDate: "2026-11-07", endDate: "2026-11-07", nowMs: NOW }), []);
  // Future dates are never missing.
  assert.deepEqual(findMissingHours(recorded, { startDate: "2026-11-08", endDate: "2026-11-09", nowMs: NOW }), []);
});

test("missing hours are counted even when no rate applies", () => {
  const recorded = hoursOfDay("2026-10-22", ["00", "01", "02"]);
  const buckets = summarizeHours("daily", rowsFor(recorded), { startDate: "2026-10-22", endDate: "2026-10-22", nowMs: NOW });
  const priced = priceUsage(buckets[0].days, []);
  assert.equal(priced.cost, null);
  assert.equal(priced.pricedHours, 0);
  assert.equal(buckets[0].missing_hours, 3);
  assert.equal(buckets[0].hours_recorded, 21);
});

test("show all is never smaller than a sub-range", () => {
  const recorded = [
    ...hoursOfDay("2026-10-16"),
    ...hoursOfDay("2026-10-17", ["05", "06"]),
    ...hoursOfDay("2026-10-18"),
  ];
  const all = summarizeHours("daily", rowsFor(recorded), { nowMs: Date.parse("2026-10-19T00:30:00+08:00") });
  const sub = summarizeHours("daily", rowsFor(recorded), { startDate: "2026-10-17", endDate: "2026-10-17", nowMs: NOW });
  assert.equal(sum(sub, "missing_hours"), 2);
  assert.ok(sum(all, "missing_hours") >= sum(sub, "missing_hours"));
});

test("an unread period (outage, Wi-Fi drop) adds no energy to the next sample", () => {
  // 3 days unread; the meter counter rose 21.6 kWh meanwhile. Only the sample's own 5 s counts.
  const result = sampleEnergy({
    elapsedSeconds: 3 * 24 * 3600, powerW: 1500, deviceEnergyWh: 121_600, previousDeviceEnergyWh: 100_000, pollIntervalMs: 5000,
  });
  assert.equal(result.intervalSeconds, 5);
  assert.ok(Math.abs(result.intervalEnergyKwh - (1.5 * 5) / 3600) < 1e-12);
});

test("normal samples use the meter counter; a counter reset falls back to power", () => {
  const normal = sampleEnergy({ elapsedSeconds: 5, powerW: 1000, deviceEnergyWh: 1001.4, previousDeviceEnergyWh: 1000, pollIntervalMs: 5000 });
  assert.ok(Math.abs(normal.intervalEnergyKwh - 0.0014) < 1e-12);
  const reset = sampleEnergy({ elapsedSeconds: 5, powerW: 720, deviceEnergyWh: 2, previousDeviceEnergyWh: 5000, pollIntervalMs: 5000 });
  assert.ok(Math.abs(reset.intervalEnergyKwh - (0.72 * 5) / 3600) < 1e-12);
});
