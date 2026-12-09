// Where the dashboard reads its data from.
// - "gateway": the Node gateway on the home laptop (local development, full control).
// - "cloud":   Supabase, filled by that gateway; used by the hosted (Vercel) site so it
//              works from any network. Read-only: reset and training stay on the laptop.
import { manilaHourKey, summarizeHours } from "../../gateway/consumption.mjs";
import type { ConsumptionPoint, LiveEnergyReading, PowerHistoryPoint } from "../types/energy";

const SUPABASE_URL = (import.meta.env.VITE_SUPABASE_URL || "").trim().replace(/\/$/, "");
const SUPABASE_KEY = (import.meta.env.VITE_SUPABASE_ANON_KEY || "").trim();

export const DATA_SOURCE: "gateway" | "cloud" = SUPABASE_URL && SUPABASE_KEY ? "cloud" : "gateway";
export const isCloud = DATA_SOURCE === "cloud";
export const GATEWAY_URL = (import.meta.env.VITE_SHELLY_GATEWAY_URL || "http://localhost:3001").replace(/\/$/, "");

const PAGE_SIZE = 1000;
const HOUR_MS = 60 * 60 * 1000;

type HourlyRow = {
  hour_start: string;
  phase_a_power_w: number | null;
  total_power_w: number | null;
  avg_power_w: number | null;
  peak_power_w: number | null;
  phase_a_voltage_v: number | null;
  phase_a_current_a: number | null;
  phase_a_pf: number | null;
  frequency_hz: number | null;
  device_energy_wh: number | null;
  interval_energy_kwh: number;
  interval_seconds: number;
  samples: number;
  flagged_samples: number;
};

function supabaseHeaders(): Record<string, string> {
  // New publishable keys (sb_publishable_...) go in `apikey` only; legacy anon JWTs also need Bearer.
  return SUPABASE_KEY.startsWith("sb_")
    ? { apikey: SUPABASE_KEY }
    : { apikey: SUPABASE_KEY, authorization: `Bearer ${SUPABASE_KEY}` };
}

/** GET every row matching `query`, following pages past the server's row cap. */
async function supabaseRows<T>(table: string, query: string): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/${table}?${query}&limit=${PAGE_SIZE}&offset=${offset}`,
      { headers: supabaseHeaders(), cache: "no-store" },
    );
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(body?.message || `Cloud database request failed (${response.status})`);
    rows.push(...(body as T[]));
    if ((body as T[]).length < PAGE_SIZE) return rows;
  }
}

async function gatewayJson<T>(path: string): Promise<T> {
  const response = await fetch(`${GATEWAY_URL}${path}`, { cache: "no-store" });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error || `Gateway request failed (${response.status})`);
  return body as T;
}

// Whole seconds keep the value free of extra dots in PostgREST filters.
const isoSeconds = (epochMs: number) => new Date(epochMs).toISOString().replace(/\.\d{3}Z$/, "Z");

export async function fetchLatestReading(): Promise<LiveEnergyReading> {
  if (!isCloud) return gatewayJson<LiveEnergyReading>("/api/readings/latest");
  const [row] = await supabaseRows<{ reading: LiveEnergyReading | null; last_error: string | null }>(
    "live_reading", "select=reading,last_error&id=eq.1",
  );
  if (!row?.reading) throw new Error(row?.last_error || "The home gateway has not sent a live reading yet");
  return row.reading;
}

/** Average power per UTC hour for the last 24 hours (24 slots; null where nothing was read). */
export async function fetchHourlyPower(): Promise<PowerHistoryPoint[]> {
  if (!isCloud) return gatewayJson<PowerHistoryPoint[]>("/api/readings/hourly-power");
  const currentHour = new Date();
  currentHour.setUTCMinutes(0, 0, 0);
  const firstHour = currentHour.getTime() - 23 * HOUR_MS;
  const rows = await supabaseRows<Pick<HourlyRow, "hour_start" | "avg_power_w" | "samples">>(
    "hourly_readings",
    `select=hour_start,avg_power_w,samples&hour_start=gte.${encodeURIComponent(isoSeconds(firstHour))}&order=hour_start`,
  );
  const byHour = new Map(rows.map((row) => [Date.parse(row.hour_start), row]));
  return Array.from({ length: 24 }, (_, index) => {
    const epoch = firstHour + index * HOUR_MS;
    const row = byHour.get(epoch);
    return {
      timestamp: new Date(epoch).toISOString(),
      totalPowerW: row?.avg_power_w ?? null,
      samples: row?.samples ?? 0,
    };
  });
}

const isDate = (value: string | null | undefined): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
const manilaMidnight = (date: string, addDays = 0) => Date.parse(`${date}T00:00:00+08:00`) + addDays * 24 * HOUR_MS;

/** Same result as the gateway's /api/consumption, built from the cloud hourly totals. */
export async function fetchConsumption(
  period: string,
  { date = null, from = null, to = null }: { date?: string | null; from?: string | null; to?: string | null } = {},
): Promise<ConsumptionPoint[]> {
  if (!isCloud) {
    const params = new URLSearchParams({ period });
    if (date) params.set("date", date);
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    return gatewayJson<ConsumptionPoint[]>(`/api/consumption?${params}`);
  }
  let startDate: string | null = null;
  let endDate: string | null = null;
  if (period === "hourly" && isDate(date)) {
    startDate = date;
    endDate = date;
  } else if (period === "daily" && isDate(from) && isDate(to)) {
    [startDate, endDate] = from <= to ? [from, to] : [to, from];
  }
  const range = startDate && endDate
    ? `&and=${encodeURIComponent(`(hour_start.gte.${isoSeconds(manilaMidnight(startDate))},hour_start.lt.${isoSeconds(manilaMidnight(endDate, 1))})`)}`
    : "";
  const rows = await supabaseRows<Pick<HourlyRow, "hour_start" | "interval_energy_kwh" | "peak_power_w" | "samples" | "flagged_samples">>(
    "hourly_readings",
    `select=hour_start,interval_energy_kwh,peak_power_w,samples,flagged_samples${range}&order=hour_start`,
  );
  // Manila is a fixed UTC+8, so each UTC hour maps to exactly one Philippine-time hour.
  const hourRows = rows.map((row) => ({
    hour: manilaHourKey(Date.parse(row.hour_start)),
    kwh: row.interval_energy_kwh,
    peak_w: row.peak_power_w ?? 0,
    samples: row.samples,
    flagged: row.flagged_samples,
  }));
  return summarizeHours(period, hourRows, { startDate, endDate }) as ConsumptionPoint[];
}

/** Forecast results for a training mode; `null` when none are saved yet. */
export async function fetchModelResults(mode: string): Promise<unknown | null> {
  if (!isCloud) {
    const response = await fetch(`${GATEWAY_URL}/api/model-results?mode=${encodeURIComponent(mode)}`, { cache: "no-store" });
    const body = await response.json().catch(() => null);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(body?.error || `Unable to load model results (${response.status})`);
    return body;
  }
  const [row] = await supabaseRows<{ results: unknown }>(
    "model_results", `select=results&mode=eq.${encodeURIComponent(mode)}`,
  );
  return row?.results ?? null;
}

const CSV_COLUMNS = [
  "measured_at", "phase_a_power_w", "total_power_w",
  "phase_a_voltage_v", "phase_a_current_a", "phase_a_pf", "frequency_hz", "device_energy_wh",
  "interval_energy_kwh", "interval_seconds", "quality", "samples",
] as const;

function csvValue(value: unknown) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Download the hourly readings CSV (same columns as the gateway export). */
export async function downloadReadingsCsv() {
  const fileName = `shelly-hourly-readings-${new Date().toISOString().slice(0, 10)}.csv`;
  if (!isCloud) {
    const link = document.createElement("a");
    link.href = `${GATEWAY_URL}/api/export/readings.csv`;
    link.download = fileName;
    link.click();
    return;
  }
  const rows = await supabaseRows<HourlyRow>("hourly_readings", "select=*&order=hour_start");
  const lines = rows.map((row) => {
    const record: Record<(typeof CSV_COLUMNS)[number], unknown> = {
      ...row,
      measured_at: new Date(Date.parse(row.hour_start)).toISOString(),
      quality: row.flagged_samples > 0 ? "contains_flagged_samples" : "valid",
    };
    return CSV_COLUMNS.map((column) => csvValue(record[column])).join(",");
  });
  const blob = new Blob([`${CSV_COLUMNS.join(",")}\n${lines.join("\n")}\n`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
