// Types for consumption.mjs, which the browser app also imports.
export type HourRow = { hour: string; kwh: number; peak_w: number; samples: number; flagged: number };

export const MANILA_OFFSET_MS: number;
export const PERIOD_LIMITS: Record<"hourly" | "daily" | "weekly" | "monthly", number>;
export function manilaHourKey(epochMs: number): string;
export function scheduledHours(
  recordedHours: string[],
  options?: { startDate?: string | null; endDate?: string | null; nowMs?: number },
): string[];
export function findMissingHours(
  recordedHours: string[],
  options?: { startDate?: string | null; endDate?: string | null; nowMs?: number },
): string[];
export function summarizeHours(
  period: string,
  hourRows: HourRow[],
  options?: { date?: string | null; startDate?: string | null; endDate?: string | null; nowMs?: number },
): Array<{
  bucket: string;
  label: string;
  kwh: number | null;
  peak_kw: number | null;
  samples: number;
  flagged_samples: number;
  hours_recorded: number;
  missing_hours: number;
  days: Array<{ date: string; kwh: number; hours: number }>;
}>;
