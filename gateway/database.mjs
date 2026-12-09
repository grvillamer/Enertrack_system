import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import "./config.mjs";
import { sampleEnergy, summarizeHours } from "./consumption.mjs";

const databasePath = resolve(process.env.SHELLY_DATABASE_PATH || "data/energy-single-phase.sqlite");
mkdirSync(dirname(databasePath), { recursive: true });

export const database = new DatabaseSync(databasePath);
database.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS readings (
    id INTEGER PRIMARY KEY,
    measured_at TEXT NOT NULL UNIQUE,
    phase_a_power_w REAL,
    total_power_w REAL NOT NULL,
    phase_a_voltage_v REAL,
    phase_a_current_a REAL,
    phase_a_pf REAL,
    frequency_hz REAL,
    device_energy_wh REAL,
    interval_energy_kwh REAL NOT NULL,
    interval_seconds REAL NOT NULL,
    quality TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_readings_measured_at ON readings(measured_at);
`);

const insertStatement = database.prepare(`
  INSERT OR IGNORE INTO readings (
    measured_at, phase_a_power_w, total_power_w,
    phase_a_voltage_v, phase_a_current_a, phase_a_pf, frequency_hz, device_energy_wh,
    interval_energy_kwh, interval_seconds, quality
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

export function latestStoredReading() {
  return database.prepare("SELECT * FROM readings ORDER BY measured_at DESC LIMIT 1").get() ?? null;
}

export function saveReading(reading, deviceEnergyWh, pollIntervalMs) {
  const previous = latestStoredReading();
  const elapsedSeconds = previous
    ? Math.max(0, (Date.parse(reading.timestamp) - Date.parse(previous.measured_at)) / 1000)
    : null;
  const { intervalSeconds, intervalEnergyKwh } = sampleEnergy({
    elapsedSeconds,
    powerW: reading.totalPowerW,
    deviceEnergyWh,
    previousDeviceEnergyWh: previous?.device_energy_wh,
    pollIntervalMs,
  });
  const quality = "valid";

  const phase = reading.phases;
  insertStatement.run(
    reading.timestamp,
    phase.a.activePowerW, reading.totalPowerW,
    phase.a.voltageV, phase.a.currentA, phase.a.powerFactor, phase.a.frequencyHz,
    deviceEnergyWh, intervalEnergyKwh, intervalSeconds, quality,
  );
}

// Per-hour totals in Philippine time; optional UTC bounds limit the range.
export const HOURLY_TOTALS_SQL = `
  SELECT
    strftime('%Y-%m-%dT%H', measured_at, '+8 hours') AS hour,
    SUM(interval_energy_kwh) AS kwh,
    MAX(total_power_w) AS peak_w,
    COUNT(*) AS samples,
    SUM(CASE WHEN quality != 'valid' THEN 1 ELSE 0 END) AS flagged
  FROM readings
  WHERE measured_at >= ? AND measured_at < ?
  GROUP BY hour
  ORDER BY hour
`;

const isDate = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
const manilaMidnightUtc = (date, addDays = 0) =>
  new Date(Date.parse(`${date}T00:00:00+08:00`) + addDays * 24 * 60 * 60 * 1000).toISOString();

/**
 * @param {string} period
 * @param {{ date?: string | null, from?: string | null, to?: string | null }} [range]
 *   date: one day (hourly view); from/to: inclusive Philippine-time date range (daily view)
 */
export function consumptionSummary(period, { date = null, from = null, to = null } = {}) {
  let startDate = null;
  let endDate = null;
  if (period === "hourly" && isDate(date)) {
    startDate = date;
    endDate = date;
  } else if (period === "daily" && isDate(from) && isDate(to)) {
    [startDate, endDate] = from <= to ? [from, to] : [to, from];
  }
  const [lower, upper] = startDate
    ? [manilaMidnightUtc(startDate), manilaMidnightUtc(endDate, 1)]
    : ["", "￿"];
  const hourRows = database.prepare(HOURLY_TOTALS_SQL).all(lower, upper);
  return summarizeHours(period, hourRows, { startDate, endDate });
}

export function recentPowerHistory() {
  return database.prepare(`
    SELECT
      strftime('%Y-%m-%dT%H:%M:00.000Z', measured_at) AS timestamp,
      AVG(total_power_w) AS totalPowerW
    FROM readings
    WHERE measured_at >= datetime('now', '-60 minutes')
    GROUP BY strftime('%Y-%m-%dT%H:%M', measured_at)
    ORDER BY timestamp
  `).all();
}

export function recentPowerSamples() {
  return database.prepare(`
    SELECT measured_at AS timestamp, total_power_w AS totalPowerW
    FROM readings
    WHERE measured_at >= datetime('now', '-60 minutes')
    ORDER BY measured_at
  `).all();
}

export function recentHourlyPower() {
  const rows = database.prepare(`
    SELECT
      strftime('%Y-%m-%dT%H:00:00.000Z', measured_at) AS timestamp,
      AVG(total_power_w) AS totalPowerW,
      COUNT(*) AS samples
    FROM readings
    WHERE measured_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')
    GROUP BY strftime('%Y-%m-%dT%H:00:00.000Z', measured_at)
    ORDER BY timestamp
  `).all();
  const byHour = new Map(rows.map((row) => [Date.parse(row.timestamp), row]));
  const currentHour = new Date();
  currentHour.setUTCMinutes(0, 0, 0);
  const firstHour = currentHour.getTime() - 23 * 60 * 60 * 1000;

  return Array.from({ length: 24 }, (_, index) => {
    const timestamp = new Date(firstHour + index * 60 * 60 * 1000).toISOString();
    const row = byHour.get(Date.parse(timestamp));
    return {
      timestamp,
      totalPowerW: row ? Number(row.totalPowerW) : null,
      samples: row ? Number(row.samples) : 0,
    };
  });
}

export function recentHourlyEnergy() {
  return database.prepare(`
    SELECT
      strftime('%Y-%m-%dT%H:00:00.000', measured_at, 'localtime') AS timestamp,
      SUM(interval_energy_kwh) AS totalEnergyKwh
    FROM readings
    WHERE measured_at >= datetime('now', '-24 hours')
    GROUP BY strftime('%Y-%m-%dT%H', measured_at, 'localtime')
    ORDER BY timestamp
  `).all();
}

export function clearReadings() {
  return Number(database.prepare("DELETE FROM readings").run().changes);
}

export const hourlyCsvColumns = [
  "measured_at", "phase_a_power_w", "total_power_w",
  "phase_a_voltage_v", "phase_a_current_a", "phase_a_pf", "frequency_hz", "device_energy_wh",
  "interval_energy_kwh", "interval_seconds", "quality", "samples",
];

export function allHourlyReadings() {
  return database.prepare(`
    SELECT
      strftime('%Y-%m-%dT%H:00:00.000Z', measured_at) AS measured_at,
      AVG(phase_a_power_w) AS phase_a_power_w,
      SUM(total_power_w * interval_seconds) / NULLIF(SUM(interval_seconds), 0) AS total_power_w,
      AVG(phase_a_voltage_v) AS phase_a_voltage_v,
      AVG(phase_a_current_a) AS phase_a_current_a,
      AVG(phase_a_pf) AS phase_a_pf,
      AVG(frequency_hz) AS frequency_hz,
      MAX(device_energy_wh) AS device_energy_wh,
      SUM(interval_energy_kwh) AS interval_energy_kwh,
      SUM(interval_seconds) AS interval_seconds,
      CASE WHEN SUM(CASE WHEN quality != 'valid' THEN 1 ELSE 0 END) > 0
        THEN 'contains_flagged_samples' ELSE 'valid' END AS quality,
      COUNT(*) AS samples
    FROM readings
    GROUP BY strftime('%Y-%m-%dT%H', measured_at)
    ORDER BY measured_at
  `).iterate();
}

/** Per-UTC-hour aggregates for the cloud copy, for hours starting at or after `sinceIso`. */
export function hourlyAggregatesSince(sinceIso = "") {
  return database.prepare(`
    SELECT
      strftime('%Y-%m-%dT%H:00:00.000Z', measured_at) AS hour_start,
      AVG(phase_a_power_w) AS phase_a_power_w,
      SUM(total_power_w * interval_seconds) / NULLIF(SUM(interval_seconds), 0) AS total_power_w,
      AVG(total_power_w) AS avg_power_w,
      MAX(total_power_w) AS peak_power_w,
      AVG(phase_a_voltage_v) AS phase_a_voltage_v,
      AVG(phase_a_current_a) AS phase_a_current_a,
      AVG(phase_a_pf) AS phase_a_pf,
      AVG(frequency_hz) AS frequency_hz,
      MAX(device_energy_wh) AS device_energy_wh,
      SUM(interval_energy_kwh) AS interval_energy_kwh,
      SUM(interval_seconds) AS interval_seconds,
      COUNT(*) AS samples,
      SUM(CASE WHEN quality != 'valid' THEN 1 ELSE 0 END) AS flagged_samples
    FROM readings
    WHERE measured_at >= ?
    GROUP BY strftime('%Y-%m-%dT%H', measured_at)
    ORDER BY hour_start
  `).all(sinceIso);
}

export function databaseStats() {
  const stats = database.prepare(`
    SELECT COUNT(*) AS readingCount, MIN(measured_at) AS firstReading, MAX(measured_at) AS lastReading,
      SUM(interval_energy_kwh) AS recordedKwh,
      SUM(CASE WHEN quality != 'valid' THEN 1 ELSE 0 END) AS flaggedReadings
    FROM readings
  `).get();
  return { ...stats, databasePath };
}
