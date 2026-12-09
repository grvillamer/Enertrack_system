// Copies data from the home gateway to Supabase so the hosted website (Vercel)
// can show it from any network. The local SQLite database stays the source of truth;
// Supabase holds the latest live reading, per-hour totals and forecast results.
// Disabled unless SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set in .env.local.
import { existsSync, readFileSync, statSync } from "node:fs";
import "./config.mjs";
import { hourlyAggregatesSince } from "./database.mjs";

const supabaseUrl = (process.env.SUPABASE_URL || "").trim().replace(/\/$/, "");
const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
export const cloudEnabled = Boolean(supabaseUrl && serviceKey);

const HOUR_SYNC_MS = 30_000;
const MODEL_CHECK_MS = 60_000;
const BATCH_SIZE = 500;

export const cloudStatus = {
  enabled: cloudEnabled,
  lastLivePush: null,
  lastHourSync: null,
  hoursSynced: 0,
  error: null,
};

let livePushInFlight = false;
let hourSyncInFlight = false;
// Hours at or after this ISO time are re-sent on the next sync; "" means everything.
let hourCursor = "";
const modelFileTimes = new Map();

function authHeaders() {
  // New-style keys (sb_secret_...) go in `apikey` only; legacy JWT keys also need Bearer.
  return serviceKey.startsWith("sb_")
    ? { apikey: serviceKey }
    : { apikey: serviceKey, authorization: `Bearer ${serviceKey}` };
}

async function rest(path, { method = "POST", body, prefer = "resolution=merge-duplicates,return=minimal" } = {}) {
  let response;
  try {
    response = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
      method,
      headers: { ...authHeaders(), "content-type": "application/json", prefer },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (cause) {
    const reason = cause?.cause?.code || cause?.name || cause?.message || "network error";
    throw new Error(`Cannot reach Supabase (${reason}). Check the internet connection and SUPABASE_URL.`);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Supabase ${method} ${path.split("?")[0]} failed (${response.status}): ${text.slice(0, 300)}`);
  }
}

function recordError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (cloudStatus.error !== message) console.warn(`[cloud] ${message}`);
  cloudStatus.error = message;
}

/** Push the newest live reading (or the latest device error). Skips if a push is still running. */
export async function pushLive({ reading, device, error }) {
  if (!cloudEnabled || livePushInFlight) return;
  livePushInFlight = true;
  try {
    const row = { id: 1, last_error: error ?? null, updated_at: new Date().toISOString() };
    if (reading) row.reading = reading;
    if (device) row.device = device;
    await rest("live_reading?on_conflict=id", { body: [row] });
    cloudStatus.lastLivePush = row.updated_at;
  } catch (cause) {
    recordError(cause);
  } finally {
    livePushInFlight = false;
  }
}

export async function syncHours() {
  if (!cloudEnabled || hourSyncInFlight) return;
  hourSyncInFlight = true;
  // Next cursor: start of the previous UTC hour, so the running hour keeps updating.
  const previousHour = new Date(Date.now() - 60 * 60 * 1000);
  previousHour.setUTCMinutes(0, 0, 0);
  try {
    const rows = hourlyAggregatesSince(hourCursor).map((row) => ({ ...row, updated_at: new Date().toISOString() }));
    for (let index = 0; index < rows.length; index += BATCH_SIZE) {
      await rest("hourly_readings?on_conflict=hour_start", { body: rows.slice(index, index + BATCH_SIZE) });
    }
    if (hourCursor === "" && rows.length) console.log(`[cloud] Uploaded ${rows.length} hourly totals to Supabase`);
    hourCursor = previousHour.toISOString();
    cloudStatus.hoursSynced = rows.length;
    cloudStatus.lastHourSync = new Date().toISOString();
    cloudStatus.error = null;
  } catch (cause) {
    recordError(cause);
  } finally {
    hourSyncInFlight = false;
  }
}

/** After a local reset, remove the cloud copy too. */
export async function clearCloudReadings() {
  if (!cloudEnabled) return;
  try {
    await rest("hourly_readings?hour_start=gte.1970-01-01", { method: "DELETE", prefer: "return=minimal" });
    await rest("live_reading?id=eq.1", { method: "DELETE", prefer: "return=minimal" });
    hourCursor = "";
  } catch (cause) {
    recordError(cause);
  }
}

/** Upload forecast result files whose modification time changed. */
export async function syncModelResults(modelFiles) {
  if (!cloudEnabled) return;
  for (const [mode, path] of Object.entries(modelFiles)) {
    try {
      if (!existsSync(path)) continue;
      const modified = statSync(path).mtimeMs;
      if (modelFileTimes.get(mode) === modified) continue;
      const results = JSON.parse(readFileSync(path, "utf8"));
      await rest("model_results?on_conflict=mode", {
        body: [{ mode, results, updated_at: new Date().toISOString() }],
      });
      modelFileTimes.set(mode, modified);
      console.log(`[cloud] Uploaded ${mode} model results`);
    } catch (cause) {
      recordError(cause);
    }
  }
}

export function startCloudSync({ modelFiles }) {
  if (!cloudEnabled) {
    console.log("[cloud] Supabase sync is off (set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to enable)");
    return;
  }
  console.log(`[cloud] Syncing to ${supabaseUrl}`);
  void syncHours();
  void syncModelResults(modelFiles);
  setInterval(() => void syncHours(), HOUR_SYNC_MS);
  setInterval(() => void syncModelResults(modelFiles), MODEL_CHECK_MS);
}
