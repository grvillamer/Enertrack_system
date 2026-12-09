// Read-only summary of the stored Shelly readings, for thesis evidence.
// Usage: node scripts/readings-summary.mjs [database path]
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";

const databasePath = resolve(process.argv[2] || process.env.SHELLY_DATABASE_PATH || "data/energy-single-phase.sqlite");
const db = new DatabaseSync(databasePath, { readOnly: true });

const totals = db.prepare(`
  SELECT
    COUNT(*) AS stored_rows,
    MIN(measured_at) AS first_reading_utc,
    MAX(measured_at) AS last_reading_utc,
    COUNT(DISTINCT strftime('%Y-%m-%dT%H', measured_at)) AS hours_with_readings
  FROM readings
`).get();

const intervals = db.prepare(`
  SELECT
    SUM(CASE WHEN interval_seconds <= 6 THEN 1 ELSE 0 END) AS rows_at_5s_poll,
    SUM(CASE WHEN interval_seconds > 6 THEN 1 ELSE 0 END) AS rows_after_longer_gap,
    SUM(CASE WHEN quality = 'valid' THEN 1 ELSE 0 END) AS valid_rows,
    SUM(CASE WHEN quality != 'valid' THEN 1 ELSE 0 END) AS flagged_rows
  FROM readings
`).get();

const median = db.prepare(`
  SELECT interval_seconds AS median_interval_seconds
  FROM readings
  ORDER BY interval_seconds
  LIMIT 1 OFFSET (SELECT COUNT(*) / 2 FROM readings)
`).get();

console.log(`Database: ${databasePath}`);
console.log(`Checked at: ${new Date().toISOString()}`);
const summary = { ...totals, ...intervals, ...median };
const width = Math.max(...Object.keys(summary).map((key) => key.length));
for (const [key, value] of Object.entries(summary)) {
  console.log(`${key.padEnd(width)} : ${typeof value === "number" ? value.toLocaleString("en-US") : value}`);
}
