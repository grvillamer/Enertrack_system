// Builds consumption buckets from per-hour totals. Hour keys are "YYYY-MM-DDTHH"
// in Philippine time (Asia/Manila, UTC+8, no daylight saving time).

const HOUR_MS = 60 * 60 * 1000;
export const MANILA_OFFSET_MS = 8 * HOUR_MS;
// Most recent buckets returned when no date range is chosen. Daily has no limit,
// so "Show all" covers every stored day and is never smaller than a sub-range.
export const PERIOD_LIMITS = { hourly: 24, daily: Infinity, weekly: 52, monthly: 24 };

export function manilaHourKey(epochMs) {
  return new Date(epochMs + MANILA_OFFSET_MS).toISOString().slice(0, 13);
}

function hourKeyToMs(key) {
  return Date.parse(`${key}:00:00Z`);
}

function nextHourKey(key) {
  return new Date(hourKeyToMs(key) + HOUR_MS).toISOString().slice(0, 13);
}

/**
 * Scheduled hour slots for a range: from 00:00 of the start date (or of the first
 * recorded date when no start is chosen) through the last hour that has fully
 * passed, never past 23:00 of the end date. The current, incomplete hour is
 * included only if it already has a reading, so it is never counted as missing.
 *
 * @param {string[]} recordedHours sorted hour keys that have a stored reading
 * @param {{ startDate?: string | null, endDate?: string | null, nowMs?: number }} [options]
 * @returns {string[]}
 */
export function scheduledHours(recordedHours, { startDate = null, endDate = null, nowMs = Date.now() } = {}) {
  const firstRecorded = recordedHours[0];
  if (!startDate && !firstRecorded) return [];
  const start = `${startDate || firstRecorded.slice(0, 10)}T00`;
  const lastPassed = manilaHourKey(nowMs - HOUR_MS);
  const lastRecorded = recordedHours[recordedHours.length - 1];
  let end = lastRecorded && lastRecorded > lastPassed ? lastRecorded : lastPassed;
  if (endDate && end > `${endDate}T23`) end = `${endDate}T23`;
  const slots = [];
  for (let key = start; key <= end; key = nextHourKey(key)) slots.push(key);
  return slots;
}

/**
 * Missing hours = scheduled hours in the range without a stored reading.
 * Independent of rates or pricing.
 *
 * @param {string[]} recordedHours sorted hour keys that have a stored reading
 * @param {{ startDate?: string | null, endDate?: string | null, nowMs?: number }} [options]
 * @returns {string[]} the missing hour keys
 */
export function findMissingHours(recordedHours, options = {}) {
  const recorded = new Set(recordedHours);
  return scheduledHours(recordedHours, options).filter((hour) => !recorded.has(hour));
}

// Same rule as SQLite strftime('%W'): week of the year, Monday as the first day.
function sqliteWeek(date) {
  const day = new Date(`${date}T00:00:00Z`);
  const dayOfYear = Math.round((day.getTime() - Date.UTC(day.getUTCFullYear(), 0, 1)) / (24 * HOUR_MS));
  const mondayBasedWeekday = (day.getUTCDay() + 6) % 7;
  return String(Math.floor((dayOfYear + 7 - mondayBasedWeekday) / 7)).padStart(2, "0");
}

function bucketFor(period, hourKey) {
  const date = hourKey.slice(0, 10);
  if (period === "hourly") return { bucket: `${hourKey}:00:00`, label: `${hourKey.slice(11, 13)}:00` };
  if (period === "weekly") {
    const week = sqliteWeek(date);
    return { bucket: `${date.slice(0, 4)}-W${week}`, label: `W${week}` };
  }
  if (period === "monthly") return { bucket: `${date.slice(0, 7)}-01T00:00:00`, label: date.slice(0, 7) };
  return { bucket: `${date}T00:00:00`, label: date.slice(5) };
}

/**
 * @param {string} period hourly | daily | weekly | monthly
 * @param {Array<{hour: string, kwh: number, peak_w: number, samples: number, flagged: number}>} hourRows sorted by hour
 * @param {{ date?: string | null, startDate?: string | null, endDate?: string | null, nowMs?: number }} [options]
 *   date limits the view to one calendar day; startDate/endDate limit it to an inclusive date range
 */
export function summarizeHours(period, hourRows, { date = null, startDate = null, endDate = null, nowMs = Date.now() } = {}) {
  const resolvedPeriod = PERIOD_LIMITS[period] ? period : "daily";
  const recorded = new Map(hourRows.map((row) => [row.hour, row]));
  const rangeStart = date || startDate;
  const rangeEnd = date || endDate || startDate;
  const recordedHours = hourRows.map((row) => row.hour);
  const slotOptions = { startDate: rangeStart, endDate: rangeEnd, nowMs };
  const missing = new Set(findMissingHours(recordedHours, slotOptions));

  const buckets = new Map();
  for (const hour of scheduledHours(recordedHours, slotOptions)) {
    const { bucket, label } = bucketFor(resolvedPeriod, hour);
    let entry = buckets.get(bucket);
    if (!entry) {
      entry = { bucket, label, kwh: 0, peak_kw: null, samples: 0, flagged_samples: 0, hours_recorded: 0, missing_hours: 0, days: [] };
      buckets.set(bucket, entry);
    }
    if (missing.has(hour)) {
      entry.missing_hours += 1;
      continue;
    }
    const row = recorded.get(hour);
    entry.kwh += row.kwh;
    entry.peak_kw = Math.max(entry.peak_kw ?? 0, row.peak_w / 1000);
    entry.samples += row.samples;
    entry.flagged_samples += row.flagged;
    entry.hours_recorded += 1;
    const day = hour.slice(0, 10);
    const lastDay = entry.days[entry.days.length - 1];
    if (lastDay?.date === day) {
      lastDay.kwh += row.kwh;
      lastDay.hours += 1;
    } else {
      entry.days.push({ date: day, kwh: row.kwh, hours: 1 });
    }
  }

  const result = [...buckets.values()].map((entry) => (
    entry.hours_recorded === 0 ? { ...entry, kwh: null } : entry
  ));
  return rangeStart ? result : result.slice(-PERIOD_LIMITS[resolvedPeriod]);
}

/**
 * Energy for one sample. Time the gateway could not read the meter (power outage,
 * Wi-Fi drop, laptop asleep) gets no energy: it stays empty, so those hours show
 * as missing (0 recorded) instead of dumping the whole outage into one sample.
 * Every stored sample is "valid"; nothing is flagged.
 */
export function sampleEnergy({ elapsedSeconds, powerW, deviceEnergyWh, previousDeviceEnergyWh, pollIntervalMs }) {
  const pollSeconds = pollIntervalMs / 1000;
  const maximumIntegratedGap = Math.max(60, pollSeconds * 3);
  if (elapsedSeconds === null || elapsedSeconds > maximumIntegratedGap) {
    // First sample, or first sample after an unread period: count only its own poll interval.
    return { intervalSeconds: pollSeconds, intervalEnergyKwh: (powerW / 1000) * (pollSeconds / 3600) };
  }
  let intervalEnergyKwh = (powerW / 1000) * (elapsedSeconds / 3600);
  if (deviceEnergyWh !== null && previousDeviceEnergyWh !== null && previousDeviceEnergyWh !== undefined) {
    const counterDeltaKwh = (deviceEnergyWh - previousDeviceEnergyWh) / 1000;
    // A counter reset (meter restarted after a power loss) falls back to the power reading.
    if (counterDeltaKwh >= 0 && counterDeltaKwh < 100) intervalEnergyKwh = counterDeltaKwh;
  }
  return { intervalSeconds: elapsedSeconds, intervalEnergyKwh };
}
