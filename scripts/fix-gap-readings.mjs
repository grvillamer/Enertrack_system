// One-time correction for readings stored before gaps stopped being flagged.
// The first sample after an unread period (outage, Wi-Fi drop, gateway off) used to
// carry the meter's whole energy-counter jump for that period. This rewrites those
// samples to count only their own poll interval and marks them valid, so the unread
// period becomes missing hours instead of one huge spike.
//
// A full backup is written to data/ first. Safe to run more than once.
//   node scripts/fix-gap-readings.mjs
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import "../gateway/config.mjs";

const databasePath = resolve(process.env.SHELLY_DATABASE_PATH || "data/energy-single-phase.sqlite");
const pollSeconds = Math.max(1000, Number(process.env.SHELLY_POLL_INTERVAL_MS || 5000)) / 1000;
const database = new DatabaseSync(databasePath, { timeout: 15000 });

const before = database.prepare(
  "SELECT COUNT(*) AS n, COALESCE(SUM(interval_energy_kwh), 0) AS kwh FROM readings WHERE quality != 'valid'",
).get();
if (before.n === 0) {
  console.log("No flagged readings. Nothing to change.");
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
const backupPath = resolve(`data/energy-backup-before-gap-fix-${stamp}.sqlite`);
database.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`);
console.log(`Backup written: ${backupPath}`);

const result = database.prepare(`
  UPDATE readings
  SET interval_energy_kwh = total_power_w / 1000.0 * (? / 3600.0),
      interval_seconds = ?,
      quality = 'valid'
  WHERE quality != 'valid'
`).run(pollSeconds, pollSeconds);
const after = database.prepare(
  "SELECT COALESCE(SUM(interval_energy_kwh), 0) AS kwh FROM readings",
).get();

console.log(`Corrected ${result.changes} readings (they held ${before.kwh.toFixed(3)} kWh of unread-period energy).`);
console.log(`Total recorded energy is now ${after.kwh.toFixed(3)} kWh.`);
