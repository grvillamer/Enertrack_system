import { useEffect, useState } from "react";
import {
  AreaChart, Area,
  BarChart, Bar,
  LineChart, Line,
  ComposedChart,
  XAxis, YAxis,
  CartesianGrid, Tooltip,
  ResponsiveContainer, Legend,
  ReferenceLine, LabelList,
} from "recharts";
import { useShellyLive, type ShellyLiveState } from "./hooks/useShellyLive";
import { useForecastHistory, useForecastOutlook, useModelResults, type ModelResultsState } from "./hooks/useModelResults";
import type { ConsumptionPoint, ForecastHistory, ForecastHistoryDay, ForecastOutlook, ModelResults } from "./types/energy";
import { downloadReadingsCsv, fetchConsumption, isCloud } from "./lib/dataSource";
import { DEFAULT_RATES, withDefaultRates } from "./lib/defaultRates";
import { costTile, findOverlappingRate, findRateForDate, priceUsage, type DayUsage, type RateRecord } from "./lib/rates";

// ─── Palette ──────────────────────────────────────────────────────────────────
const G = "#00e676";        // Shelly green
const G2 = "#00b359";       // darker green
const TEXT_G = "var(--theme-green-text)";
const TEXT_G2 = "var(--theme-green-muted)";
const FILL_G = "var(--theme-green-fill)";
const CYAN = "#00bcd4";
const VIOLET = "#7c3aed";
const AMBER = "#ffa000";
const CARD = "var(--c-111111)";
const BORDER = "var(--c-222222)";
const MONO = "'JetBrains Mono', monospace";
const SANS = "'Outfit', sans-serif";
const PHILIPPINE_TIME_ZONE = "Asia/Manila";
// ─── Helpers ──────────────────────────────────────────────────────────────────
const fmtK = (n: number) => n >= 1000 ? (n / 1000).toFixed(1) + "k" : n.toString();
const fmtPeso = (amount: number) => new Intl.NumberFormat("en-PH", {
  style: "currency",
  currency: "PHP",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
}).format(amount);

function formatModelTime(value: string) {
  return new Date(value).toLocaleString("en-PH", {
    timeZone: PHILIPPINE_TIME_ZONE,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function predictionLocalLabel(prediction: { label: string; timestamp?: string }, testStart: string) {
  if (prediction.timestamp) {
    return new Date(prediction.timestamp).toLocaleString("en-PH", {
      timeZone: PHILIPPINE_TIME_ZONE,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }

  const match = prediction.label.match(/^(\d{2})-(\d{2}) (\d{2}):(\d{2})$/);
  if (!match) return prediction.label;
  const year = new Date(testStart).getUTCFullYear();
  const legacyUtcTimestamp = Date.UTC(year, Number(match[1]) - 1, Number(match[2]), Number(match[3]), Number(match[4]));
  return predictionLocalLabel({ label: prediction.label, timestamp: new Date(legacyUtcTimestamp).toISOString() }, testStart);
}

// ─── Data generators ──────────────────────────────────────────────────────────
const HOURS = Array.from({ length: 24 }, (_, h) => {
  const label = `${h + 1}`;
  const base = h >= 7 && h <= 18 ? 14 : 4;
  const kwh = +(base + Math.sin((h / 24) * Math.PI * 2) * 4 + Math.random() * 2).toFixed(2);
  return { label, kwh, cost: +(kwh * 10.5).toFixed(0) };
});

const DAYS = Array.from({ length: 30 }, (_, i) => {
  const d = new Date(2025, 8, i + 1);
  const label = d.toLocaleDateString("en-PH", { month: "short", day: "numeric" });
  const isWeekend = d.getDay() === 0 || d.getDay() === 6;
  const kwh = +(isWeekend ? 180 + Math.random() * 40 : 310 + Math.random() * 80).toFixed(1);
  return { label, kwh, cost: +(kwh * 10.5).toFixed(0) };
});

const WEEKS = Array.from({ length: 52 }, (_, i) => ({
  label: `W${i + 1}`,
  kwh: +(1800 + Math.sin(i * 0.3) * 400 + Math.random() * 200).toFixed(0),
  cost: 0,
})).map((w) => ({ ...w, cost: +(+w.kwh * 10.5).toFixed(0) }));

const MONTHS_DATA = [
  "Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"
].map((label, i) => {
  const kwh = [3210,3540,4120,4380,4750,4610,4200,4080,3950,4320,4800,5982][i];
  return { label, kwh, cost: +(kwh * 10.5).toFixed(0) };
});

// ─── Shared UI ────────────────────────────────────────────────────────────────
const Tip = ({ active, payload, label }: any) => {
  if (!active || !payload?.length) return null;
  return (
    <div style={{ background: "var(--c-1a1a1a)", border: `1px solid ${BORDER}`, borderRadius: 8, padding: "8px 12px", fontFamily: MONO, fontSize: 11 }}>
      <p style={{ color: "var(--c-666)", marginBottom: 4 }}>{label}</p>
      {payload.map((p: any, i: number) => (
        <p key={i} style={{ color: p.color, margin: "2px 0" }}>
          {p.name}: <strong>{Number(p.value).toLocaleString()}</strong>
        </p>
      ))}
    </div>
  );
};

function HourlyPowerTick({ x = 0, y = 0, payload }: { x?: number; y?: number; payload?: { value?: number } }) {
  const date = new Date(Number(payload?.value));
  if (!Number.isFinite(date.getTime())) return null;
  const label = date.toLocaleTimeString("en-PH", {
    timeZone: PHILIPPINE_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return (
    <text x={x} y={y + 12} textAnchor="middle" fill="var(--c-444)" fontSize={9} fontFamily={MONO}>
      {label}
    </text>
  );
}

function HourlyPowerTooltip({ active, payload, label }: any) {
  if (!active || !payload?.length) return null;
  const missing = payload[0].value === null || payload[0].value === undefined;
  const time = new Date(Number(label)).toLocaleString("en-PH", {
    timeZone: PHILIPPINE_TIME_ZONE,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return (
    <div style={{ background: "var(--c-1a1a1a)", border: `1px solid ${BORDER}`, borderRadius: 8, padding: "8px 12px", fontFamily: MONO, fontSize: 11 }}>
      <p style={{ color: "var(--c-666)", marginBottom: 4 }}>{time}</p>
      {missing ? (
        <p style={{ color: "var(--c-b06464)", margin: "2px 0" }}>No reading (missing)</p>
      ) : (
        <p style={{ color: G, margin: "2px 0" }}>
          Average Power (W): <strong>{Number(payload[0].value).toLocaleString("en-PH", { minimumFractionDigits: 3, maximumFractionDigits: 3 })}</strong>
        </p>
      )}
    </div>
  );
}

function Pill({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      style={{
        fontFamily: MONO, fontSize: 11, fontWeight: 600,
        padding: "5px 14px", borderRadius: 20, border: "none", cursor: "pointer",
        background: active ? FILL_G : "var(--c-1e1e1e)",
        color: active ? "var(--c-000)" : "var(--c-555)",
        transition: "all .15s",
      }}
    >
      {children}
    </button>
  );
}

function StatRow({ label, value, unit, color = "var(--c-aaa)" }: { label: string; value: string; unit?: string; color?: string }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", padding: "6px 0", borderBottom: `1px solid ${BORDER}` }}>
      <span style={{ color: "var(--c-555)", fontSize: 11, fontFamily: SANS }}>{label}</span>
      <span style={{ color, fontFamily: MONO, fontSize: 13, fontWeight: 600 }}>
        {value}{unit && <span style={{ color: "var(--c-444)", fontSize: 10, marginLeft: 3 }}>{unit}</span>}
      </span>
    </div>
  );
}

function Card({ children, style = {} }: { children: React.ReactNode; style?: React.CSSProperties }) {
  return (
    <div style={{ background: CARD, border: `1px solid ${BORDER}`, borderRadius: 16, padding: 20, ...style }}>
      {children}
    </div>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <p style={{ color: "var(--c-444)", fontSize: 10, fontFamily: MONO, fontWeight: 600, textTransform: "uppercase", letterSpacing: 2, marginBottom: 14 }}>
      {children}
    </p>
  );
}

function ScopeNotice({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ background: `${AMBER}0d`, border: `1px solid ${AMBER}33`, borderRadius: 12, padding: "12px 14px", color: "var(--c-8a7446)", fontFamily: MONO, fontSize: 11, lineHeight: 1.6 }}>
      {children}
    </div>
  );
}

function StudyDataFlow({ shellyConnected }: { shellyConnected: boolean }) {
  const stepStyle: React.CSSProperties = {
    background: "var(--c-ffffff)",
    border: "1px solid var(--c-d9dee3)",
    borderRadius: 10,
    padding: "12px 14px",
  };

  const arrowStyle: React.CSSProperties = {
    color: "var(--c-5f6b76)",
    fontFamily: MONO,
    fontSize: 14,
    textAlign: "center",
    padding: "3px 0",
  };

  return (
    <Card style={{ background: "var(--c-f5f7f8)", border: "1px solid var(--c-d9dee3)" }}>
      <p style={{ color: "var(--c-182026)", fontSize: 12, fontFamily: MONO, fontWeight: 700, textTransform: "uppercase", letterSpacing: 2, marginBottom: 14 }}>
        Study Data Flow
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 16 }}>
        <div style={{ border: "1px solid var(--c-8fbcc4)", background: "var(--c-edf7f8)", borderRadius: 14, padding: 14 }}>
          <p style={{ color: "var(--c-075d6b)", fontFamily: MONO, fontWeight: 700, fontSize: 14, marginBottom: 12 }}>Campus forecasting</p>
          <div style={stepStyle}>
            <p style={{ color: "var(--c-182026)", fontFamily: MONO, fontSize: 12 }}>CASURECO III monthly records</p>
            <p style={{ color: "var(--c-5f6b76)", fontFamily: MONO, fontSize: 11, marginTop: 3 }}>Campus billing records · January 2023–February 2025</p>
          </div>
          <div style={arrowStyle}>↓</div>
          <div style={stepStyle}>
            <p style={{ color: "var(--c-182026)", fontFamily: MONO, fontSize: 12 }}>Create complete monthly index</p>
          </div>
          <div style={arrowStyle}>↓</div>
          <div style={stepStyle}>
            <p style={{ color: "var(--c-182026)", fontFamily: MONO, fontSize: 12 }}>Identify nine missing months and anomalies</p>
          </div>
          <div style={arrowStyle}>↓</div>
          <div style={stepStyle}>
            <p style={{ color: "var(--c-182026)", fontFamily: MONO, fontSize: 12 }}>17 available records: 15 development and 2 testing records</p>
          </div>
          <div style={arrowStyle}>↓</div>
          <div style={stepStyle}>
            <p style={{ color: "var(--c-182026)", fontFamily: MONO, fontSize: 12 }}>Document missing-data treatment: time-based linear interpolation for the nine missing training months</p>
          </div>
          <div style={arrowStyle}>↓</div>
          <div style={stepStyle}>
            <p style={{ color: "var(--c-182026)", fontFamily: MONO, fontSize: 12 }}>Prepare LSTM sequences and XGBoost lag features</p>
          </div>
        </div>

        <div style={{ border: "1px solid var(--c-89b69c)", background: "var(--c-eef8f1)", borderRadius: 14, padding: 14 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 12 }}>
            <p style={{ color: "var(--c-176536)", fontFamily: MONO, fontWeight: 700, fontSize: 14 }}>Building monitoring</p>
            <span style={{ color: shellyConnected ? "var(--c-176536)" : "var(--c-7a4d00)", background: shellyConnected ? "var(--c-dff3e5)" : "var(--c-fff2d4)", border: `1px solid ${shellyConnected ? "var(--c-89b69c)" : "var(--c-d7ad5e)"}`, borderRadius: 20, padding: "3px 8px", fontFamily: MONO, fontWeight: 700, fontSize: 9 }}>
              {shellyConnected ? "CONNECTED" : "NOT CONNECTED"}
            </span>
          </div>
          <div style={stepStyle}>
            <p style={{ color: "var(--c-182026)", fontFamily: MONO, fontSize: 12 }}>Shelly Pro 3EM</p>
            <p style={{ color: "var(--c-5f6b76)", fontFamily: MONO, fontSize: 11, marginTop: 3 }}>Supply and Property Building readings</p>
          </div>
          <div style={arrowStyle}>↓</div>
          <div style={stepStyle}>
            <p style={{ color: "var(--c-182026)", fontFamily: MONO, fontSize: 12 }}>Check timestamps, units, duplicates, and missing intervals</p>
          </div>
          <div style={arrowStyle}>↓</div>
          <div style={stepStyle}>
            <p style={{ color: "var(--c-182026)", fontFamily: MONO, fontSize: 12 }}>Validate single-phase interval readings</p>
          </div>
          <div style={arrowStyle}>↓</div>
          <div style={stepStyle}>
            <p style={{ color: "var(--c-182026)", fontFamily: MONO, fontSize: 12 }}>Produce hourly, daily, weekly, and monthly summaries</p>
          </div>
        </div>
      </div>
    </Card>
  );
}

// ─── Live Monitor ─────────────────────────────────────────────────────────────
function LiveMonitorTab({ shelly }: { shelly: ShellyLiveState }) {
  const phaseConfig = [
    { id: "A", key: "a" as const, color: TEXT_G },
  ];
  const phases = phaseConfig.map((config) => ({ ...config, reading: shelly.reading?.phases[config.key] ?? null }));
  const liveHistory = shelly.history.map((point) => ({
    timestampMs: Date.parse(point.timestamp),
    totalPowerW: point.totalPowerW,
  }));
  const currentHour = new Date();
  currentHour.setUTCMinutes(0, 0, 0);
  const chartEnd = currentHour.getTime() + 60 * 60 * 1000;
  const chartStart = chartEnd - 24 * 60 * 60 * 1000;
  const fourHours = 4 * 60 * 60 * 1000;
  const hourlyPowerTicks = Array.from({ length: 7 }, (_, index) => chartStart + index * fourHours);
  const total = shelly.reading?.totalPowerW ?? 0;
  const totalA = shelly.reading?.totalCurrentA
    ?? phases.reduce((sum, phase) => sum + (phase.reading?.currentA ?? 0), 0);
  const connected = shelly.connectionState === "connected";
  const isSimulation = shelly.mode === "simulation";
  const singlePhase = shelly.reading?.phases.a ?? null;
  const frequency = singlePhase?.frequencyHz ?? null;
  const location = import.meta.env.VITE_INSTALLATION_LOCATION || "Residential installation";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {connected ? (
        <div style={{ background: `${G}0d`, border: `1px solid ${G}33`, borderRadius: 12, padding: "9px 12px", color: TEXT_G2, fontFamily: MONO, fontSize: 10, lineHeight: 1.5 }}>
          Live monitoring active — these values are current measurements received through the local Shelly gateway.
        </div>
      ) : (
        <div style={{ background: `${AMBER}0d`, border: `1px solid ${AMBER}33`, borderRadius: 12, padding: "9px 12px", color: "var(--c-8a7446)", fontFamily: MONO, fontSize: 10, lineHeight: 1.5 }}>
          {isSimulation
            ? "Simulation mode — values are generated interface data, not actual measurements. Set VITE_DATA_MODE=live after configuring the local gateway."
            : `${shelly.connectionState === "stale" ? "Connection stale" : "Device unavailable"} — ${shelly.error || "waiting for the Shelly gateway"}. No simulated readings will replace missing live data.`}
        </div>
      )}

      <div className="live-monitor-layout" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.38fr) minmax(350px, 1fr)", gap: 12, alignItems: "stretch" }}>
        {/* Primary readings */}
        <div style={{ display: "grid", gridTemplateRows: "auto minmax(0, 1fr) auto", gap: 12, minWidth: 0 }}>
          <Card style={{ textAlign: "center", padding: "16px 18px", position: "relative", overflow: "hidden" }}>
            <div style={{ position: "absolute", inset: 0, background: `radial-gradient(ellipse at 50% 0%, ${G}12 0%, transparent 70%)`, pointerEvents: "none" }} />
            <p style={{ color: "var(--c-444)", fontSize: 10, fontFamily: MONO, textTransform: "uppercase", letterSpacing: 2, marginBottom: 5 }}>Total Active Power</p>
            <p style={{ color: TEXT_G, fontSize: 42, fontWeight: 700, fontFamily: MONO, lineHeight: 1 }}>
              {shelly.reading ? (total / 1000).toFixed(2) : "—"}<span style={{ fontSize: 17, color: TEXT_G2, marginLeft: 5 }}>kW</span>
            </p>
            <div style={{ display: "flex", justifyContent: "center", alignItems: "center", gap: 22, marginTop: 8 }}>
              <p style={{ color: "var(--c-555)", fontSize: 10, fontFamily: MONO }}>
                {shelly.reading ? `${totalA.toFixed(1)} A · ${((total / 1000) * 24).toFixed(1)} kWh/day est.` : "Waiting for a valid device reading"}
              </p>
              {[{ label: "Voltage", val: singlePhase?.voltageV === null || !singlePhase ? "—" : `${singlePhase.voltageV.toFixed(1)} V` },
                { label: "Power Factor", val: singlePhase?.powerFactor?.toFixed(2) ?? "—" },
                { label: "Freq", val: frequency === null ? "—" : `${frequency.toFixed(2)} Hz` },
              ].map((s) => (
                <div key={s.label} style={{ textAlign: "center" }}>
                  <p style={{ color: TEXT_G, fontFamily: MONO, fontSize: 12, fontWeight: 700 }}>{s.val}</p>
                  <p style={{ color: "var(--c-444)", fontSize: 9, fontFamily: SANS }}>{s.label}</p>
                </div>
              ))}
            </div>
          </Card>

          <Card style={{ padding: "14px 16px", minHeight: 0 }}>
            <p style={{ color: "var(--c-444)", fontSize: 9, fontFamily: MONO, fontWeight: 600, textTransform: "uppercase", letterSpacing: 2, marginBottom: 6 }}>
              Hourly Average Power (last 24 hours)
            </p>
            <ResponsiveContainer width="100%" height={150}>
              <AreaChart data={liveHistory} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
                <defs>
                  <linearGradient id="lgLive" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={G} stopOpacity={0.3} />
                    <stop offset="95%" stopColor={G} stopOpacity={0} />
                  </linearGradient>
                </defs>
                <XAxis
                  dataKey="timestampMs"
                  type="number"
                  scale="time"
                  domain={[chartStart, chartEnd]}
                  ticks={hourlyPowerTicks}
                  tick={<HourlyPowerTick />}
                  axisLine={false}
                  tickLine={false}
                  tickMargin={8}
                  allowDataOverflow
                />
                <YAxis tick={{ fill: "var(--c-444)", fontSize: 9, fontFamily: MONO }} axisLine={false} tickLine={false} width={40} domain={["auto","auto"]} />
                <Tooltip content={<HourlyPowerTooltip />} filterNull={false} />
                <Area type="monotone" dataKey="totalPowerW" name="Average Power (W)" stroke={G} strokeWidth={2} fill="url(#lgLive)" dot={false} />
              </AreaChart>
            </ResponsiveContainer>
            {!isSimulation && <MissingLegend missingHours={liveHistory.filter((point) => point.totalPowerW === null).length} />}
          </Card>

          <Card style={{ padding: "13px 16px" }}>
            <p style={{ color: "var(--c-444)", fontSize: 9, fontFamily: MONO, fontWeight: 600, textTransform: "uppercase", letterSpacing: 2, marginBottom: 5 }}>
              Device — Shelly Pro 3EM
            </p>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", columnGap: 20 }}>
              <StatRow label="Model" value="Shelly Pro 3EM" color="var(--c-888)" />
              <StatRow label="Max Current" value="120" unit="A" color={TEXT_G} />
              <StatRow label="Mode" value="Monophase" color="var(--c-888)" />
              <StatRow label="Status" value={connected ? "Connected" : shelly.connectionState} color={connected ? TEXT_G : AMBER} />
              <StatRow label="Location" value={location} color="var(--c-888)" />
              <StatRow label="Data" value={isSimulation ? "Simulated preview" : "Live gateway data"} color="var(--c-888)" />
            </div>
          </Card>
        </div>

        {/* Single-phase reading */}
        <div style={{ display: "grid", gridTemplateRows: "1fr", minWidth: 0 }}>
          {phases.map((p) => (
            <Card key={p.id} style={{ padding: "12px 16px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 5 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div style={{ width: 8, height: 8, borderRadius: 4, background: p.color }} />
                  <span style={{ color: "var(--c-888)", fontFamily: SANS, fontSize: 12, fontWeight: 600 }}>Single Phase</span>
                </div>
                <span style={{ color: p.color, fontFamily: MONO, fontSize: 18, fontWeight: 700 }}>
                  {p.reading?.activePowerW === null || !p.reading ? "—" : (p.reading.activePowerW / 1000).toFixed(2)} <span style={{ fontSize: 10, color: "var(--c-444)" }}>kW</span>
                </span>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", columnGap: 18 }}>
                <StatRow label="Current" value={p.reading?.currentA?.toFixed(1) ?? "—"} unit="A" color={p.color} />
                <StatRow label="Voltage" value={p.reading?.voltageV?.toFixed(1) ?? "—"} unit="V" />
                <StatRow label="Power Factor" value={p.reading?.powerFactor?.toFixed(2) ?? "—"} />
                <StatRow label="Frequency" value={p.reading?.frequencyHz?.toFixed(2) ?? "—"} unit="Hz" />
                <div style={{ gridColumn: "1 / -1" }}>
                  <StatRow label="Apparent Power" value={p.reading?.apparentPowerVa?.toFixed(0) ?? "—"} unit="VA" />
                </div>
              </div>
              <div style={{ marginTop: 7 }}>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                  <span style={{ color: "var(--c-444)", fontSize: 9, fontFamily: SANS }}>Load (max 120A)</span>
                  <span style={{ color: "var(--c-444)", fontSize: 9, fontFamily: MONO }}>{p.reading?.currentA === null || !p.reading ? "—" : `${((p.reading.currentA / 120) * 100).toFixed(1)}%`}</span>
                </div>
                <div style={{ background: "var(--c-1e1e1e)", borderRadius: 4, height: 4 }}>
                  <div style={{ height: 4, borderRadius: 4, background: p.color, width: `${Math.min(100, ((p.reading?.currentA ?? 0) / 120) * 100)}%`, transition: "width .4s" }} />
                </div>
              </div>
            </Card>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── Consumption ──────────────────────────────────────────────────────────────
type Period = "Hourly" | "Daily" | "Weekly" | "Monthly";

// Display only. Weekly buckets are "YYYY-Www" (SQLite %W: weeks start Monday, Philippine
// time; days before the first Monday are week 00). Returns "Oct 26" and "Oct 26 – Nov 1".
function weekRangeLabels(bucket: string): { short: string; full: string } | null {
  const match = /^(\d{4})-W(\d{2})$/.exec(bucket);
  if (!match) return null;
  const year = Number(match[1]);
  const week = Number(match[2]);
  const DAY = 24 * 60 * 60 * 1000;
  const jan1 = Date.UTC(year, 0, 1);
  const dec31 = Date.UTC(year, 11, 31);
  const firstMonday = jan1 + ((7 - ((new Date(jan1).getUTCDay() + 6) % 7)) % 7) * DAY;
  const start = week === 0 ? jan1 : firstMonday + (week - 1) * 7 * DAY;
  const end = Math.min(week === 0 ? firstMonday - DAY : start + 6 * DAY, dec31);
  const fmt = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return { short: fmt(start), full: `${fmt(start)} – ${fmt(end)}` };
}

type ConsumptionChartPoint = {
  key: string;
  label: string;
  /** full label for the breakdown table, e.g. "2026-10-20" or "2026-10-20 13:00" */
  dateLabel: string;
  /** full label for tooltips and the Peak at tile, e.g. "Oct 26 – Nov 1" for a week */
  tooltipLabel: string;
  /** rate effective on this bucket's date; only set for single-date (hourly/daily) buckets */
  rate: RateRecord | undefined;
  kwh: number | null;
  cost: number | null;
  pricedHours: number;
  totalHours: number;
  missingHours: number;
};

function MissingLegend({ missingHours }: { missingHours: number }) {
  if (missingHours <= 0) return null;
  return (
    <p style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--c-666)", fontFamily: MONO, fontSize: 9, marginTop: 6 }}>
      <span style={{ display: "inline-block", width: 14, height: 8, border: "1px dashed var(--c-b06464)", borderRadius: 2 }} />
      Gap = no reading (missing) · {missingHours} missing {missingHours === 1 ? "hour" : "hours"}
    </p>
  );
}

function ConsumptionTip({ active, payload, label, metric }: any) {
  if (!active || !payload?.length) return null;
  const point = payload[0].payload as ConsumptionChartPoint;
  const heading = point.tooltipLabel ?? label;
  let body: React.ReactNode;
  if (point.kwh === null) {
    body = <p style={{ color: "var(--c-b06464)", margin: "2px 0" }}>No reading (missing)</p>;
  } else if (metric === "cost") {
    body = point.cost === null
      ? <p style={{ color: "var(--c-b06464)", margin: "2px 0" }}>No applicable rate</p>
      : (
        <>
          <p style={{ color: AMBER, margin: "2px 0" }}>Estimated ₱: <strong>{point.cost.toLocaleString()}</strong></p>
          {point.pricedHours < point.totalHours && (
            <p style={{ color: "var(--c-666)", margin: "2px 0" }}>Priced {point.pricedHours} of {point.totalHours} h</p>
          )}
        </>
      );
  } else {
    body = <p style={{ color: G, margin: "2px 0" }}>kWh: <strong>{point.kwh.toLocaleString()}</strong></p>;
  }
  return (
    <div style={{ background: "var(--c-1a1a1a)", border: `1px solid ${BORDER}`, borderRadius: 8, padding: "8px 12px", fontFamily: MONO, fontSize: 11 }}>
      <p style={{ color: "var(--c-666)", marginBottom: 4 }}>{heading}</p>
      {body}
      {point.kwh !== null && point.missingHours > 0 && (
        <p style={{ color: "var(--c-666)", margin: "2px 0" }}>{point.missingHours} missing h</p>
      )}
    </div>
  );
}

function ConsumptionTab({ shelly, readingsVersion }: {
  shelly: ShellyLiveState;
  readingsVersion: number;
}) {
  const [period, setPeriod] = useState<Period>("Daily");
  const [hourlyDate, setHourlyDate] = useState("");
  const [dailyFrom, setDailyFrom] = useState("");
  const [dailyTo, setDailyTo] = useState("");
  const [rateHistory, setRateHistory] = useState<RateRecord[]>(() => {
    try {
      return withDefaultRates(JSON.parse(localStorage.getItem("energy-rate-history") || "[]"));
    } catch {
      return withDefaultRates([]);
    }
  });
  const [billingMonth, setBillingMonth] = useState("");
  const [advisoryDate, setAdvisoryDate] = useState("");
  const [effectiveFrom, setEffectiveFrom] = useState("");
  const [effectiveTo, setEffectiveTo] = useState("");
  const [rateInput, setRateInput] = useState("");
  const [rateSource, setRateSource] = useState("CASURECO III billing statement");
  const [selectedRateMonth, setSelectedRateMonth] = useState(() => {
    try {
      const savedRates = withDefaultRates(JSON.parse(localStorage.getItem("energy-rate-history") || "[]") as RateRecord[]);
      return savedRates[savedRates.length - 1]?.month || "";
    } catch {
      return DEFAULT_RATES[DEFAULT_RATES.length - 1]?.month || "";
    }
  });
  const [rateMessage, setRateMessage] = useState("");
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [recordedData, setRecordedData] = useState<ConsumptionPoint[]>([]);
  const [consumptionError, setConsumptionError] = useState<string | null>(null);

  const datasets: Record<Period, { label: string; kwh: number; cost: number }[]> = {
    Hourly:  HOURS,
    Daily:   DAYS,
    Weekly:  WEEKS,
    Monthly: MONTHS_DATA,
  };

  useEffect(() => {
    localStorage.setItem("energy-rate-history", JSON.stringify(rateHistory));
  }, [rateHistory]);

  useEffect(() => {
    if (shelly.mode !== "live") return;
    let active = true;
    const periodName = period.toLowerCase();
    async function loadConsumption() {
      try {
        const range = period === "Hourly" && hourlyDate
          ? { date: hourlyDate }
          : period === "Daily" && dailyFrom && dailyTo
            ? { from: dailyFrom, to: dailyTo }
            : {};
        const body = await fetchConsumption(periodName, range);
        if (active) {
          setRecordedData(body);
          setConsumptionError(null);
        }
      } catch (error) {
        if (active) setConsumptionError(error instanceof Error ? error.message : "Unable to load recorded consumption");
      }
    }
    void loadConsumption();
    const timer = window.setInterval(loadConsumption, 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [period, hourlyDate, dailyFrom, dailyTo, readingsVersion, shelly.gatewayUrl, shelly.mode]);

  const selectedRate = rateHistory.find((record) => record.month === selectedRateMonth);
  const selectedRateIndex = selectedRate
    ? rateHistory.findIndex((record) => record.month === selectedRate.month)
    : -1;
  const previousRate = selectedRateIndex > 0 ? rateHistory[selectedRateIndex - 1] : undefined;
  // Display only: the most recently saved record (save time; older records without one
  // fall back to advisory date). Cost never depends on this.
  const latestSavedRate = rateHistory.reduce<RateRecord | undefined>((latest, record) => {
    if (!latest) return record;
    const key = (r: RateRecord) => r.savedAt || r.advisoryDate;
    // On a tie (same save time or advisory date), the later record in the list wins.
    return key(record) >= key(latest) ? record : latest;
  }, undefined);
  const selectedRateChange = selectedRate && previousRate
    ? selectedRate.ratePerKwh - previousRate.ratePerKwh
    : null;
  // Simulated points have no calendar dates, so no rate can be matched to them.
  const singleDateBuckets = period === "Hourly" || period === "Daily";
  // Recorded and missing hours come from the readings (gateway), never from pricing.
  const baseData: { bucket: string; label: string; kwh: number | null; days: DayUsage[]; hoursRecorded: number; missingHours: number }[] = shelly.mode === "live"
    ? recordedData.map((record) => ({
        bucket: record.bucket,
        label: record.label,
        kwh: record.kwh === null ? null : Number(record.kwh),
        days: record.days ?? [],
        hoursRecorded: record.hours_recorded ?? 0,
        missingHours: record.missing_hours ?? 0,
      }))
    : datasets[period].map((record) => ({ bucket: record.label, label: record.label, kwh: record.kwh, days: [], hoursRecorded: 0, missingHours: 0 }));
  const data: ConsumptionChartPoint[] = baseData.map((record) => {
    const priced = priceUsage(record.days, rateHistory);
    // Hourly and daily bucket keys start with the Philippine-time date ("YYYY-MM-DDT…").
    const bucketDate = shelly.mode === "live" && singleDateBuckets ? record.bucket.slice(0, 10) : null;
    const week = shelly.mode === "live" && period === "Weekly" ? weekRangeLabels(record.bucket) : null;
    return {
      key: record.bucket,
      tooltipLabel: week?.full ?? record.label,
      dateLabel: bucketDate ? (period === "Hourly" ? `${bucketDate} ${record.label}` : bucketDate) : record.label,
      rate: bucketDate ? findRateForDate(rateHistory, bucketDate) : undefined,
      label: week?.short ?? record.label,
      kwh: record.kwh,
      cost: record.kwh === null ? null : priced.cost,
      pricedHours: priced.pricedHours,
      totalHours: record.hoursRecorded,
      missingHours: record.missingHours,
    };
  });
  // A gateway started before per-date pricing was added returns buckets without "days".
  const gatewayOutdated = shelly.mode === "live" && recordedData.length > 0 && !Array.isArray(recordedData[0]?.days);
  const showBreakdown = shelly.mode === "live" && singleDateBuckets && data.length > 0 && !gatewayOutdated;
  const viewSuffix = shelly.mode !== "live"
    ? ""
    : period === "Hourly"
      ? ` · ${hourlyDate || "last 24 hours"}`
      : period === "Daily"
        ? ` · ${dailyFrom && dailyTo ? `${dailyFrom <= dailyTo ? dailyFrom : dailyTo} to ${dailyFrom <= dailyTo ? dailyTo : dailyFrom}` : "all days"}`
        : "";
  const recorded = data.filter((d): d is ConsumptionChartPoint & { kwh: number } => d.kwh !== null);
  const totalKwh = recorded.reduce((s, d) => s + d.kwh, 0);
  const totalCost = data.reduce((s, d) => s + (d.cost ?? 0), 0);
  const pricedHours = data.reduce((s, d) => s + d.pricedHours, 0);
  const recordedHours = data.reduce((s, d) => s + d.totalHours, 0);
  const missingHours = data.reduce((s, d) => s + d.missingHours, 0);
  // Same priced/recorded counts as the cost chart message and the breakdown total row.
  const costSummary = costTile(pricedHours, recordedHours, totalCost);
  const avg = recorded.length ? totalKwh / recorded.length : 0;
  const peak = recorded.length ? Math.max(...recorded.map((d) => d.kwh)) : 0;
  const peakLabel = recorded.find((d) => d.kwh === peak)?.tooltipLabel ?? "—";

  const interval = period === "Hourly" ? 0 : period === "Daily" ? 5 : period === "Weekly" ? 8 : 0;

  function saveRate() {
    const parsedRate = Number(rateInput);
    if (
      !billingMonth ||
      !advisoryDate ||
      !effectiveFrom ||
      !effectiveTo ||
      !Number.isFinite(parsedRate) ||
      parsedRate <= 0
    ) {
      setRateMessage("Enter the advisory month, advisory date, effective period, and a valid positive rate.");
      return;
    }

    if (effectiveTo < effectiveFrom) {
      setRateMessage("The effective-through date cannot be earlier than the effective-from date.");
      return;
    }

    const record: RateRecord = {
      month: billingMonth,
      advisoryDate,
      effectiveFrom,
      effectiveTo,
      ratePerKwh: +parsedRate.toFixed(4),
      source: rateSource.trim() || "CASURECO III billing statement",
      savedAt: new Date().toISOString(),
    };

    const overlap = findOverlappingRate(rateHistory, record);
    if (overlap) {
      setRateMessage(`Not saved: this effective period overlaps the ${overlap.month} record (${overlap.effectiveFrom}–${overlap.effectiveTo}). Adjust the dates or delete that record first.`);
      return;
    }

    setRateHistory((current) => (
      [...current.filter((item) => item.month !== billingMonth), record]
        .sort((a, b) => a.month.localeCompare(b.month))
    ));
    setSelectedRateMonth(billingMonth);
    setRateMessage(`Saved the ${billingMonth} rate advisory and its exact effective period. It is used for readings dated ${effectiveFrom} to ${effectiveTo}.`);
  }

  function deleteRate(month: string) {
    const remaining = rateHistory.filter((item) => item.month !== month);
    setRateHistory(remaining);
    if (selectedRateMonth === month) {
      setSelectedRateMonth(remaining[remaining.length - 1]?.month || "");
    }
    setRateMessage(`Deleted the ${month} rate record.`);
  }

  const inputStyle: React.CSSProperties = {
    background: "var(--c-1a1a1a)",
    border: `1px solid ${BORDER}`,
    borderRadius: 8,
    padding: "6px 8px",
    color: "var(--c-aaa)",
    fontFamily: MONO,
    fontSize: 10,
    outline: "none",
    width: "100%",
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {shelly.connectionState === "connected" ? (
        <div style={{ background: `${G}0d`, border: `1px solid ${G}33`, borderRadius: 12, padding: "8px 12px", color: TEXT_G2, fontFamily: MONO, fontSize: 10, lineHeight: 1.4 }}>
          {shelly.isCloud
            ? "Live recording active — summaries are calculated from hourly readings synced by the home gateway to the cloud database."
            : "Live recording active — summaries are calculated from readings stored permanently in the gateway SQLite database."}
        </div>
      ) : (
        <div style={{ background: `${AMBER}0d`, border: `1px solid ${AMBER}33`, borderRadius: 12, padding: "8px 12px", color: "var(--c-8a7446)", fontFamily: MONO, fontSize: 10, lineHeight: 1.4 }}>
          {shelly.mode === "simulation"
            ? "Simulation mode — consumption values are generated and are not live Shelly history."
            : `Recorded-data view — ${consumptionError || "the latest stored summaries remain available while the device reconnects."}`}
        </div>
      )}

      <div className="consumption-layout" style={{ display: "grid", gridTemplateColumns: "minmax(380px, 0.82fr) minmax(0, 1.45fr)", gap: 10, alignItems: "stretch" }}>
        {/* Rate manager */}
        <Card style={{ padding: 14, minWidth: 0 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, marginBottom: 10 }}>
            <div>
              <p style={{ color: "var(--c-444)", fontSize: 9, fontFamily: MONO, fontWeight: 600, textTransform: "uppercase", letterSpacing: 2 }}>Electricity Rate Settings</p>
              <p style={{ color: "var(--c-888)", fontFamily: SANS, fontSize: 12, fontWeight: 600, marginTop: 4 }}>Monthly CASURECO III rate history</p>
            </div>
            {latestSavedRate && (
              <div title={`${latestSavedRate.month} · effective ${latestSavedRate.effectiveFrom} to ${latestSavedRate.effectiveTo}`} style={{ background: `${AMBER}0d`, border: `1px solid ${AMBER}33`, borderRadius: 8, padding: "6px 8px", textAlign: "right", flexShrink: 0 }}>
                <p style={{ color: "var(--c-665a3a)", fontFamily: MONO, fontSize: 8, textTransform: "uppercase", letterSpacing: 1 }}>Latest saved</p>
                <p style={{ color: AMBER, fontFamily: MONO, fontSize: 13, fontWeight: 700 }}>₱{latestSavedRate.ratePerKwh.toFixed(4)}</p>
              </div>
            )}
          </div>

          <p style={{ color: "var(--c-444)", fontFamily: SANS, fontSize: 9, lineHeight: 1.4, marginBottom: 10 }}>
            Record the official advisory date and exact effective billing period; no fixed change date is assumed.
          </p>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px 10px", alignItems: "end" }}>
            {[
              { label: "Advisory month", type: "month", value: billingMonth, set: setBillingMonth },
              { label: "Advisory date", type: "date", value: advisoryDate, set: setAdvisoryDate },
              { label: "Effective from", type: "date", value: effectiveFrom, set: setEffectiveFrom },
              { label: "Effective through", type: "date", value: effectiveTo, set: setEffectiveTo },
            ].map((field) => (
              <label key={field.label} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 8, textTransform: "uppercase", letterSpacing: 1 }}>{field.label}</span>
                <input type={field.type} value={field.value} onChange={(event) => field.set(event.target.value)} style={inputStyle} />
              </label>
            ))}
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 8, textTransform: "uppercase", letterSpacing: 1 }}>Rate (₱/kWh)</span>
              <input type="number" min="0" step="0.0001" placeholder="Enter billed rate" value={rateInput} onChange={(event) => setRateInput(event.target.value)} style={inputStyle} />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 8, textTransform: "uppercase", letterSpacing: 1 }}>Source</span>
              <input type="text" value={rateSource} onChange={(event) => setRateSource(event.target.value)} style={inputStyle} />
            </label>
          </div>

          <button
            type="button"
            onClick={saveRate}
            style={{ width: "100%", background: AMBER, color: "var(--c-111)", border: "none", borderRadius: 8, padding: "7px 12px", marginTop: 10, fontFamily: MONO, fontSize: 10, fontWeight: 700, cursor: "pointer" }}
          >
            Save monthly rate
          </button>

          {rateMessage && (
            <p style={{ color: rateMessage.startsWith("Saved") ? "var(--c-88743e)" : "var(--c-b06464)", fontFamily: MONO, fontSize: 9, lineHeight: 1.35, marginTop: 8 }}>
              {rateMessage}
            </p>
          )}

          <div style={{ marginTop: 10, paddingTop: 9, borderTop: `1px solid ${BORDER}` }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
              <p style={{ color: "var(--c-444)", fontFamily: MONO, fontSize: 8, textTransform: "uppercase", letterSpacing: 1 }}>Saved rate history</p>
              <span style={{ color: "var(--c-333)", fontFamily: MONO, fontSize: 8 }}>{rateHistory.length} records</span>
            </div>
            {rateHistory.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 150, overflowY: "auto" }}>
                {rateHistory.map((record) => (
                  <div key={record.month} style={{ display: "flex", alignItems: "stretch", gap: 6 }}>
                  <button
                    type="button"
                    onClick={() => setSelectedRateMonth(record.month)}
                    title={`${record.source} · Advisory ${record.advisoryDate} · Effective ${record.effectiveFrom} to ${record.effectiveTo}`}
                    style={{
                      background: selectedRateMonth === record.month ? `${AMBER}18` : "var(--c-171717)",
                      border: `1px solid ${selectedRateMonth === record.month ? `${AMBER}55` : BORDER}`,
                      borderRadius: 7,
                      padding: "6px 8px",
                      color: selectedRateMonth === record.month ? AMBER : "var(--c-666)",
                      fontFamily: MONO,
                      fontSize: 9,
                      textAlign: "left",
                      cursor: "pointer",
                      flex: 1,
                      minWidth: 0,
                    }}
                  >
                    {record.month} · ₱{record.ratePerKwh.toFixed(4)}
                    <span style={{ display: "block", color: "var(--c-444)", fontSize: 8, marginTop: 2 }}>Effective {record.effectiveFrom} to {record.effectiveTo}</span>
                  </button>
                  {pendingDelete === record.month ? (
                    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <span style={{ color: "var(--c-b06464)", fontFamily: MONO, fontSize: 9 }}>Delete?</span>
                      <button
                        type="button"
                        onClick={() => { deleteRate(record.month); setPendingDelete(null); }}
                        style={{ background: "var(--c-b06464)", color: "#fff", border: "none", borderRadius: 6, padding: "4px 8px", fontFamily: MONO, fontSize: 9, fontWeight: 700, cursor: "pointer" }}
                      >
                        Yes
                      </button>
                      <button
                        type="button"
                        onClick={() => setPendingDelete(null)}
                        style={{ background: "transparent", color: "var(--c-888)", border: `1px solid ${BORDER}`, borderRadius: 6, padding: "4px 8px", fontFamily: MONO, fontSize: 9, cursor: "pointer" }}
                      >
                        No
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setPendingDelete(record.month)}
                      title={`Delete the ${record.month} rate record`}
                      aria-label={`Delete the ${record.month} rate record`}
                      style={{ background: "transparent", color: "var(--c-b06464)", border: "1px solid var(--c-b06464)", borderRadius: 7, padding: "0 10px", fontFamily: MONO, fontSize: 10, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap" }}
                    >
                      ✕ Delete
                    </button>
                  )}
                  </div>
                ))}
              </div>
            ) : (
              <p style={{ color: "var(--c-333)", fontFamily: MONO, fontSize: 9, padding: "12px 0", textAlign: "center" }}>No monthly rates saved yet.</p>
            )}
          </div>

          {selectedRateChange !== null && (
            <p style={{ color: selectedRateChange > 0 ? "var(--c-c47b5a)" : selectedRateChange < 0 ? TEXT_G2 : "var(--c-777)", fontFamily: MONO, fontSize: 9, marginTop: 8 }}>
              {selectedRateChange > 0 ? "Increase" : selectedRateChange < 0 ? "Decrease" : "No change"}: ₱{Math.abs(selectedRateChange).toFixed(4)}/kWh
              {previousRate && previousRate.ratePerKwh > 0
                ? ` (${selectedRateChange > 0 ? "+" : selectedRateChange < 0 ? "−" : ""}${Math.abs((selectedRateChange / previousRate.ratePerKwh) * 100).toFixed(2)}%)`
                : ""}
            </p>
          )}
        </Card>

        {/* Consumption analytics */}
        <div style={{ display: "grid", gridTemplateRows: "auto auto minmax(0, 1fr)", gap: 10, minWidth: 0 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 7, alignItems: "center" }}>
            {(["Hourly","Daily","Weekly","Monthly"] as Period[]).map((p) => (
              <Pill key={p} active={period === p} onClick={() => setPeriod(p)}>{p}</Pill>
            ))}
            {period === "Hourly" && shelly.mode === "live" && (
              <label style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--c-555)", fontFamily: MONO, fontSize: 9, textTransform: "uppercase", letterSpacing: 1 }}>
                Date
                <input
                  type="date"
                  value={hourlyDate}
                  onChange={(event) => setHourlyDate(event.target.value)}
                  style={{ ...inputStyle, width: "auto", padding: "4px 8px" }}
                />
                {hourlyDate && (
                  <button type="button" onClick={() => setHourlyDate("")} style={{ background: "transparent", border: "none", color: "var(--c-666)", fontFamily: MONO, fontSize: 9, cursor: "pointer", textDecoration: "underline" }}>
                    Last 24 h
                  </button>
                )}
              </label>
            )}
            {period === "Daily" && shelly.mode === "live" && (
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, color: "var(--c-555)", fontFamily: MONO, fontSize: 9, textTransform: "uppercase", letterSpacing: 1 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  From
                  <input type="date" value={dailyFrom} onChange={(event) => setDailyFrom(event.target.value)} style={{ ...inputStyle, width: "auto", padding: "4px 8px" }} />
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  To
                  <input type="date" value={dailyTo} onChange={(event) => setDailyTo(event.target.value)} style={{ ...inputStyle, width: "auto", padding: "4px 8px" }} />
                </label>
                {(dailyFrom || dailyTo) && (
                  <button type="button" onClick={() => { setDailyFrom(""); setDailyTo(""); }} style={{ background: "transparent", border: "none", color: "var(--c-666)", fontFamily: MONO, fontSize: 9, cursor: "pointer", textDecoration: "underline" }}>
                    Show all
                  </button>
                )}
                {(dailyFrom && !dailyTo) || (!dailyFrom && dailyTo) ? (
                  <span style={{ color: "var(--c-8a7446)", textTransform: "none", letterSpacing: 0 }}>Pick both dates</span>
                ) : null}
              </div>
            )}
            {shelly.mode === "live" && (
              <button
                type="button"
                onClick={() => {
                  downloadReadingsCsv().catch((error) => {
                    setConsumptionError(error instanceof Error ? error.message : "Unable to export readings");
                  });
                }}
                style={{ marginLeft: "auto", background: "transparent", color: TEXT_G, border: `1px solid ${G}44`, borderRadius: 20, padding: "5px 12px", fontFamily: MONO, fontSize: 10, cursor: "pointer" }}
              >
                Export CSV
              </button>
            )}
          </div>
          <div className="stat-grid-6" style={{ display: "grid", gridTemplateColumns: "repeat(6, minmax(0, 1fr))", gap: 8 }}>
            {[
              { label: "Total kWh", value: totalKwh.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }), color: TEXT_G },
              {
                label: "Estimated Cost",
                value: rateHistory.length === 0 ? "Set rate" : costSummary.amount === null ? "No rate" : fmtPeso(costSummary.amount),
                color: AMBER,
                // Only live data has recorded hours; simulated points have none to count.
                sub: shelly.mode === "live" && recordedHours > 0 ? costSummary.subtitle : null,
              },
              { label: "Missing hrs", value: String(missingHours), color: missingHours > 0 ? "var(--c-b06464)" : "var(--c-aaa)" },
              { label: `Avg / ${period === "Hourly" ? "hr" : period === "Daily" ? "day" : period === "Weekly" ? "wk" : "mo"}`, value: avg.toFixed(1), color: "var(--c-aaa)" },
              { label: "Peak", value: peak.toFixed(2), color: CYAN },
              { label: "Peak at", value: peakLabel, color: "var(--c-aaa)" },
            ].map((k) => (
              <Card key={k.label} style={{ padding: "10px 11px", minWidth: 0 }}>
                <p style={{ color: "var(--c-444)", fontSize: 8, fontFamily: MONO, textTransform: "uppercase", letterSpacing: 1, marginBottom: 4, whiteSpace: "nowrap" }}>{k.label}</p>
                <p title={k.value} style={{ color: k.color, fontFamily: MONO, fontSize: k.value === "Set rate" || k.value === "No rate" ? 11 : k.value.length > 9 ? 12 : 16, fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{k.value}</p>
                {"sub" in k && k.sub && (
                  <p style={{ color: AMBER, fontFamily: MONO, fontSize: 8, lineHeight: 1.3, marginTop: 3, whiteSpace: "normal", overflowWrap: "anywhere" }}>{k.sub}</p>
                )}
              </Card>
            ))}
          </div>

          <div className="consumption-charts" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, minHeight: 0 }}>
            <Card style={{ padding: "13px 14px", minWidth: 0 }}>
              <p style={{ color: "var(--c-444)", fontSize: 9, fontFamily: MONO, fontWeight: 600, textTransform: "uppercase", letterSpacing: 1.5, marginBottom: 7 }}>Energy Consumption — {period}{viewSuffix}</p>
              {data.length > 0 ? <ResponsiveContainer width="100%" height={260}>
                <BarChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                  <defs>
                    <linearGradient id="lgBar" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={G} stopOpacity={0.9} />
                      <stop offset="100%" stopColor={G2} stopOpacity={0.5} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--c-1a1a1a)" />
                  <XAxis dataKey="label" tick={{ fill: "var(--c-444)", fontSize: 8, fontFamily: MONO }} axisLine={false} tickLine={false} interval={period === "Hourly" ? 2 : interval} />
                  <YAxis tick={{ fill: "var(--c-444)", fontSize: 8, fontFamily: MONO }} axisLine={false} tickLine={false} width={36} />
                  <Tooltip content={<ConsumptionTip metric="kwh" />} filterNull={false} />
                  <Bar dataKey="kwh" name="kWh" fill="url(#lgBar)" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer> : (
                <div style={{ height: 260, display: "grid", placeItems: "center", color: "var(--c-444)", fontFamily: MONO, fontSize: 10 }}>
                  No recorded readings for this period yet.
                </div>
              )}
              <MissingLegend missingHours={missingHours} />
            </Card>

            <Card style={{ padding: "13px 14px", minWidth: 0 }}>
              <p style={{ color: "var(--c-444)", fontSize: 9, fontFamily: MONO, fontWeight: 600, textTransform: "uppercase", letterSpacing: 1.5, marginBottom: 7 }}>Estimated Energy Cost (₱) — {period}{viewSuffix}</p>
              {data.length > 0 ? (
                <>
                  <ResponsiveContainer width="100%" height={230}>
                    <AreaChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                      <defs>
                        <linearGradient id="lgCost" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor={AMBER} stopOpacity={0.3} />
                          <stop offset="95%" stopColor={AMBER} stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="var(--c-1a1a1a)" />
                      <XAxis dataKey="label" tick={{ fill: "var(--c-444)", fontSize: 8, fontFamily: MONO }} axisLine={false} tickLine={false} interval={period === "Hourly" ? 2 : interval} />
                      <YAxis tick={{ fill: "var(--c-444)", fontSize: 8, fontFamily: MONO }} axisLine={false} tickLine={false} width={42} />
                      <Tooltip content={<ConsumptionTip metric="cost" />} filterNull={false} />
                      <Area type="monotone" dataKey="cost" name="Estimated ₱" stroke={AMBER} strokeWidth={2} fill="url(#lgCost)" dot={false} />
                    </AreaChart>
                  </ResponsiveContainer>
                  {gatewayOutdated ? (
                    <p style={{ color: "var(--c-b06464)", fontFamily: MONO, fontSize: 9, lineHeight: 1.35, marginTop: 5 }}>
                      The gateway is running old code and does not send dates, so no rate can be matched. Restart it (Ctrl+C, then npm run gateway) and refresh this page.
                    </p>
                  ) : rateHistory.length === 0 ? (
                    <p style={{ color: "var(--c-888)", fontFamily: MONO, fontSize: 9, lineHeight: 1.35, marginTop: 5 }}>
                      No saved rate yet. Add a monthly CASURECO III rate; estimated cost is kWh × the rate effective on each reading's date.
                    </p>
                  ) : shelly.mode !== "live" ? (
                    <p style={{ color: "var(--c-888)", fontFamily: MONO, fontSize: 9, lineHeight: 1.35, marginTop: 5 }}>
                      Simulated values have no calendar dates, so no rate can be applied.
                    </p>
                  ) : (
                    <p style={{ color: pricedHours < recordedHours ? "var(--c-b06464)" : "var(--c-888)", fontFamily: MONO, fontSize: 9, lineHeight: 1.35, marginTop: 5 }}>
                      Estimate covers {pricedHours} of {recordedHours} recorded hours.
                      {pricedHours === 0
                        ? " No applicable rate for these hours. Save a rate whose effective period includes these dates."
                        : pricedHours < recordedHours
                          ? ` No applicable rate for ${recordedHours - pricedHours} hours; they are not priced.`
                          : ""}
                    </p>
                  )}
                  <p style={{ color: "var(--c-444)", fontFamily: SANS, fontSize: 8, lineHeight: 1.35, marginTop: 3 }}>
                    Each hour uses the saved rate whose effective period (inclusive, Philippine time) contains its date. Excludes other billing adjustments.
                  </p>
                </>
              ) : (
                <div style={{ height: 230, display: "grid", placeItems: "center", color: "var(--c-444)", fontFamily: MONO, fontSize: 10 }}>
                  No recorded readings for this period yet.
                </div>
              )}
            </Card>
          </div>
        </div>
      </div>

      {showBreakdown && (
        <Card style={{ padding: "13px 14px" }}>
          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", gap: 8, marginBottom: 8 }}>
            <p style={{ color: "var(--c-444)", fontSize: 9, fontFamily: MONO, fontWeight: 600, textTransform: "uppercase", letterSpacing: 1.5 }}>
              Cost breakdown — {period}{viewSuffix}
            </p>
            <p style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 9 }}>Cost = kWh × rate effective on that date</p>
          </div>
          <div style={{ overflowX: "auto", maxHeight: 320, overflowY: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontFamily: MONO, fontSize: 10, minWidth: 560 }}>
              <thead>
                <tr>
                  {["Date", "kWh", "Rate used (₱/kWh)", "Rate record", "Estimated cost", "Missing h"].map((heading) => (
                    <th key={heading} style={{ position: "sticky", top: 0, background: "var(--c-111)", textAlign: "left", padding: "6px 10px", color: "var(--c-444)", fontSize: 8, textTransform: "uppercase", letterSpacing: 1, borderBottom: `1px solid ${BORDER}` }}>
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.map((row) => (
                  <tr key={row.key} style={{ borderBottom: `1px solid ${BORDER}` }}>
                    <td style={{ padding: "6px 10px", color: "var(--c-aaa)" }}>{row.dateLabel}</td>
                    <td style={{ padding: "6px 10px", color: row.kwh === null ? "var(--c-b06464)" : "var(--c-aaa)" }}>
                      {row.kwh === null ? "No reading (missing)" : row.kwh.toFixed(4)}
                    </td>
                    <td style={{ padding: "6px 10px", color: row.rate ? AMBER : "var(--c-b06464)" }}>
                      {row.kwh === null ? "—" : row.rate ? `₱${row.rate.ratePerKwh.toFixed(4)}` : "No applicable rate"}
                    </td>
                    <td style={{ padding: "6px 10px", color: "var(--c-666)" }}>
                      {row.rate ? `${row.rate.month} · ${row.rate.effectiveFrom} to ${row.rate.effectiveTo}${row.rate.source ? ` · ${row.rate.source}` : ""}` : "—"}
                    </td>
                    <td style={{ padding: "6px 10px", color: row.cost === null ? "var(--c-666)" : AMBER, fontWeight: 700 }}>
                      {row.cost === null ? "—" : fmtPeso(row.cost)}
                    </td>
                    <td style={{ padding: "6px 10px", color: row.missingHours > 0 ? "var(--c-b06464)" : "var(--c-666)" }}>{row.missingHours}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td style={{ padding: "7px 10px", color: "var(--c-888)", fontWeight: 700 }}>Total</td>
                  <td style={{ padding: "7px 10px", color: "var(--c-888)", fontWeight: 700 }}>{totalKwh.toFixed(4)}</td>
                  <td colSpan={2} style={{ padding: "7px 10px", color: "var(--c-666)" }}>Priced {pricedHours} of {recordedHours} recorded hours</td>
                  <td style={{ padding: "7px 10px", color: AMBER, fontWeight: 700 }}>{pricedHours > 0 ? fmtPeso(totalCost) : "—"}</td>
                  <td style={{ padding: "7px 10px", color: "var(--c-888)", fontWeight: 700 }}>{missingHours}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}

// ─── Forecast ─────────────────────────────────────────────────────────────────
type ForecastModel = "LSTM" | "XGBoost";

// ─── Forecast charts ──────────────────────────────────────────────────────────
// Actual = solid blue line. Forecast = red dashed line (with dots on the outlook).
const ACTUAL_BLUE = "#3b82f6";
const FORECAST_RED = "#f2624f";

const manilaHour = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", timeZone: "Asia/Manila" });
const manilaDay = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "Asia/Manila" }).toUpperCase();
const manilaDateKey = (iso: string) =>
  new Date(iso).toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
const kwh = (value: number) => value.toFixed(value >= 1 ? 2 : 3);

function ChartHeader({ icon, title, subtitle }: { icon: string; title: string; subtitle: string }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <p style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--c-fff)", fontFamily: SANS, fontSize: 17, fontWeight: 700 }}>
        <span aria-hidden="true" style={{ fontSize: 15 }}>{icon}</span>{title}
      </p>
      <p style={{ color: "var(--c-777)", fontFamily: SANS, fontSize: 12, marginTop: 3 }}>{subtitle}</p>
    </div>
  );
}

function SeriesChip({ color, label }: { color: string; label: string }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 7, background: "var(--c-0d0d0d)", border: `1px solid ${BORDER}`, borderRadius: 8, padding: "5px 11px", color: "var(--c-ccc)", fontFamily: SANS, fontSize: 11, fontWeight: 600 }}>
      <span style={{ width: 9, height: 9, borderRadius: 5, background: color }} />{label}
    </span>
  );
}

function ModelToggle({ value, onChange }: { value: ForecastModel; onChange: (model: ForecastModel) => void }) {
  return (
    <div style={{ display: "flex", gap: 6 }}>
      {(["LSTM", "XGBoost"] as ForecastModel[]).map((model) => (
        <Pill key={model} active={value === model} onClick={() => onChange(model)}>{model}</Pill>
      ))}
    </div>
  );
}

function ForecastChartTip({ active, payload, label, model }: any) {
  if (!active || !payload?.length) return null;
  const seen = new Set<string>();
  const rows = payload.filter((item: any) => {
    if (item.value === null || item.value === undefined || seen.has(item.dataKey)) return false;
    seen.add(item.dataKey);
    return true;
  });
  if (!rows.length) return null;
  return (
    <div style={{ background: "var(--c-1a1a1a)", border: `1px solid ${BORDER}`, borderRadius: 8, padding: "8px 12px", fontFamily: MONO, fontSize: 11 }}>
      <p style={{ color: "var(--c-777)", marginBottom: 4 }}>{manilaDay(label)}, {manilaHour(label)}</p>
      {rows.map((item: any) => (
        <p key={item.dataKey} style={{ color: item.dataKey === "actual" || item.payload?.isNow ? ACTUAL_BLUE : FORECAST_RED, margin: "2px 0" }}>
          {item.dataKey === "actual" ? "Actual" : item.payload?.isNow ? "Latest reading" : `Forecast (${model})`}: <strong>{kwh(Number(item.value))} kWh</strong>
        </p>
      ))}
    </div>
  );
}

function MetricTile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div style={{ background: "var(--c-0d0d0d)", border: `1px solid ${BORDER}`, borderRadius: 12, padding: "11px 14px", minWidth: 0 }}>
      <p style={{ color: "var(--c-666)", fontFamily: MONO, fontSize: 9, fontWeight: 700, letterSpacing: 1.2, textTransform: "uppercase" }}>{label}</p>
      <p style={{ color: "var(--c-fff)", fontFamily: SANS, fontSize: "clamp(14px, 4vw, 20px)", fontWeight: 800, marginTop: 4, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{value}</p>
      {note && <p style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 8, marginTop: 2 }}>{note}</p>}
    </div>
  );
}

/** True on phone-width screens (updates when the window is resized or rotated). */
function useNarrowScreen(maxWidth = 600) {
  const query = `(max-width: ${maxWidth}px)`;
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return narrow;
}

type ForecastDayEntry = { date: string; day?: ForecastHistoryDay; skippedReason?: string };

/** Past days that can be browsed, oldest first: forecast days plus days skipped for missing data. */
function forecastDayEntries(history: ForecastHistory | null): ForecastDayEntry[] {
  if (!history) return [];
  const entries: ForecastDayEntry[] = [
    ...history.days.map((day) => ({ date: day.date, day })),
    ...(history.skipped || []).map((item) => ({ date: item.date, skippedReason: item.reason })),
  ];
  return entries.sort((a, b) => a.date.localeCompare(b.date));
}

const longDate = (date: string) =>
  new Date(`${date}T12:00:00+08:00`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "Asia/Manila" });

function NavArrow({ label, disabled, onClick, children }: { label: string; disabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      style={{
        width: 34, height: 30, borderRadius: 8, border: `1px solid ${BORDER}`,
        background: "var(--c-1e1e1e)", color: disabled ? "var(--c-333)" : "var(--c-ccc)",
        cursor: disabled ? "default" : "pointer", fontFamily: MONO, fontSize: 13, fontWeight: 700,
      }}
    >
      {children}
    </button>
  );
}

/**
 * Forecast tab chart. The default view is the next 24 hours; the arrows step back through
 * past days, each showing the forecast the saved models issued at that day's midnight
 * next to what was actually measured.
 */
function ForecastOutlookCard() {
  const { outlook, error } = useForecastOutlook();
  const history = useForecastHistory();
  const [model, setModel] = useState<ForecastModel>("LSTM");
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const narrow = useNarrowScreen();

  const entries = forecastDayEntries(history);
  const selected = selectedDate ? entries.find((entry) => entry.date === selectedDate) : undefined;
  const position = selected ? entries.indexOf(selected) : entries.length; // entries.length = next 24 h
  const goTo = (next: number) => setSelectedDate(next >= entries.length ? null : entries[Math.max(0, next)].date);
  const today = manilaDateKey(new Date().toISOString());

  const title = selected
    ? `${longDate(selected.date)}${selected.date === today ? " · today so far" : ""}`
    : "Next 24 hours";
  const subtitle = selected
    ? "Forecast issued at 12 AM that day vs. actual consumption (kWh)"
    : "Hourly energy consumption · next 24 hours (kWh)";

  return (
    <Card style={{ padding: "18px 20px", minWidth: 0 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
        <ChartHeader icon="📈" title="Forecast" subtitle={subtitle} />
        <ModelToggle value={model} onChange={setModel} />
      </div>
      {entries.length > 0 && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
          <NavArrow label="Previous day" disabled={position === 0} onClick={() => goTo(position - 1)}>◀</NavArrow>
          <span style={{ minWidth: 0, flex: "1 1 160px", textAlign: "center", color: "var(--c-fff)", fontFamily: MONO, fontSize: 12, fontWeight: 700 }}>
            {title}
          </span>
          <NavArrow label="Next day" disabled={!selected} onClick={() => goTo(position + 1)}>▶</NavArrow>
          {selected && <Pill active={false} onClick={() => setSelectedDate(null)}>Back to next 24 h</Pill>}
        </div>
      )}
      {selected?.day ? (
        <PastForecastView day={selected.day} model={model} lstmSeeds={history?.lstmSeeds ?? 0} />
      ) : selected ? (
        <p style={{ color: "var(--c-666)", fontFamily: MONO, fontSize: 10, lineHeight: 1.6, padding: "40px 0", textAlign: "center" }}>
          No forecast for this day: too many hours were missing before it (meter offline), so the model had no reliable 24-hour input.
        </p>
      ) : outlook ? (
        <OutlookView outlook={outlook} model={model} narrow={narrow} />
      ) : (
        <p style={{ color: "var(--c-666)", fontFamily: MONO, fontSize: 10, lineHeight: 1.6 }}>{error || "Loading the forecast…"}</p>
      )}
    </Card>
  );
}

/** A past day: actual (solid blue) vs. the forecast issued at that midnight (red dashed). */
function PastForecastView({ day, model, lstmSeeds }: { day: ForecastHistoryDay; model: ForecastModel; lstmSeeds: number }) {
  const data = day.points.map((point) => ({
    ts: point.timestamp,
    actual: point.actual,
    forecast: model === "LSTM" ? point.lstm : point.xgboost,
  }));
  const forecastTotal = data.reduce((sum, row) => sum + row.forecast, 0);
  const measured = data.filter((row) => row.actual !== null) as Array<{ ts: string; actual: number; forecast: number }>;
  const actualTotal = measured.reduce((sum, row) => sum + row.actual, 0);
  const mae = measured.length ? measured.reduce((sum, row) => sum + Math.abs(row.actual - row.forecast), 0) / measured.length : null;
  const badge = day.inTrainingPeriod
    ? { color: AMBER, text: "In training period · the model already saw this day, so this is not a fair test" }
    : { color: G, text: "Not used in training · out-of-sample forecast" };

  return (
    <>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
        <SeriesChip color={ACTUAL_BLUE} label="Actual" />
        <SeriesChip color={FORECAST_RED} label={`Forecast (${model})`} />
      </div>
      <ResponsiveContainer width="100%" height={300}>
        <ComposedChart data={data} margin={{ top: 16, right: 18, bottom: 4, left: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--c-1a1a1a)" />
          <XAxis dataKey="ts" tickFormatter={manilaHour} interval="preserveStartEnd" minTickGap={14} tick={{ fill: "var(--c-555)", fontSize: 9, fontFamily: MONO }} axisLine={{ stroke: "var(--c-333)" }} tickLine={{ stroke: "var(--c-333)" }} />
          <YAxis tick={{ fill: "var(--c-555)", fontSize: 9, fontFamily: MONO }} axisLine={false} tickLine={false} width={40} tickFormatter={(value: number) => value.toFixed(2)} />
          <Tooltip content={<ForecastChartTip model={model} />} />
          <Line type="monotone" dataKey="actual" name="Actual" stroke={ACTUAL_BLUE} strokeWidth={2.5} dot={false} connectNulls={false} activeDot={{ r: 4, fill: ACTUAL_BLUE }} />
          <Line type="monotone" dataKey="forecast" name="Forecast" stroke={FORECAST_RED} strokeWidth={2.2} strokeDasharray="6 4" dot={{ r: 2.6, fill: FORECAST_RED, strokeWidth: 0 }} activeDot={{ r: 4, fill: FORECAST_RED }} />
        </ComposedChart>
      </ResponsiveContainer>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8, marginTop: 10 }}>
        <MetricTile label="Forecast total" value={`${forecastTotal.toFixed(2)} kWh`} note="24 hours" />
        <MetricTile label="Actual total" value={measured.length ? `${actualTotal.toFixed(2)} kWh` : "—"} note={`${measured.length}/24 h measured`} />
        <MetricTile label="Day MAE (kWh)" value={mae === null ? "—" : kwh(mae)} note="measured hours only" />
      </div>
      <p style={{ display: "flex", alignItems: "center", gap: 7, color: badge.color, fontFamily: MONO, fontSize: 9, fontWeight: 700, marginTop: 10, lineHeight: 1.5 }}>
        <span style={{ width: 8, height: 8, flex: "0 0 8px", borderRadius: 4, background: badge.color }} />{badge.text}
      </p>
      <p style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 8.5, lineHeight: 1.6, marginTop: 6 }}>
        Recursive 24-hour forecast from the saved gap-aware {model === "LSTM" ? `LSTM (mean of ${lstmSeeds} refits)` : "XGBoost"} model, using only readings before 12 AM.
        {day.filledLookbackHours > 0 && ` ${day.filledLookbackHours} missing hour${day.filledLookbackHours === 1 ? "" : "s"} before midnight ${day.filledLookbackHours === 1 ? "was" : "were"} filled by the model.`}
        {!day.complete && " The day is still in progress, so later hours have no actual yet."}
        {" "}Hours with partial readings show a lower actual.
      </p>
    </>
  );
}

/** Next 24 hours: the latest measured hour (hollow blue) followed by the forecast (dashed, dots, values). */
function OutlookView({ outlook, model, narrow }: { outlook: ForecastOutlook; model: ForecastModel; narrow: boolean }) {
  const data = buildOutlookRows(outlook, model);
  const nowKey = outlook.lastActualHour;
  const forecastValues = outlook.forecast.map((point) => model === "LSTM" ? point.lstm : point.xgboost);
  const total = forecastValues.reduce((sum, value) => sum + value, 0);
  const peakIndex = forecastValues.indexOf(Math.max(...forecastValues));
  // Value labels on every other hour plus the peak (skipping the peak's neighbours),
  // so the labels stay readable without overlapping.
  const labelOffsets = new Set<number>([peakIndex]);
  const labelStep = narrow ? 4 : 2;
  forecastValues.forEach((_, offset) => {
    if (offset % labelStep === 0 && Math.abs(offset - peakIndex) > 1) labelOffsets.add(offset);
  });

  return (
    <>
      <ResponsiveContainer width="100%" height={300}>
        <ComposedChart data={data} margin={{ top: 24, right: 18, bottom: 4, left: 0 }}>
          <defs>
            <linearGradient id="lgOutlook" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={FORECAST_RED} stopOpacity={0.2} />
              <stop offset="100%" stopColor={FORECAST_RED} stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} stroke="var(--c-1a1a1a)" />
          <XAxis dataKey="ts" tickFormatter={manilaHour} interval="preserveStartEnd" minTickGap={14} tick={{ fill: "var(--c-555)", fontSize: 9, fontFamily: MONO }} axisLine={{ stroke: "var(--c-333)" }} tickLine={{ stroke: "var(--c-333)" }} />
          <YAxis tick={{ fill: "var(--c-555)", fontSize: 9, fontFamily: MONO }} axisLine={false} tickLine={false} width={40} tickFormatter={(value: number) => value.toFixed(2)} />
          <Tooltip content={<ForecastChartTip model={model} />} />
          <Area
            type="monotone"
            dataKey="forecast"
            name="Forecast"
            stroke={FORECAST_RED}
            strokeWidth={2.5}
            strokeDasharray="6 4"
            fill="url(#lgOutlook)"
            connectNulls={false}
            dot={(props: any) => props.index === 0
              // The starting point is the latest measured hour: a hollow blue circle.
              ? <circle key={props.index} cx={props.cx} cy={props.cy} r={5} fill="var(--c-111)" stroke={ACTUAL_BLUE} strokeWidth={2.5} />
              : <circle key={props.index} cx={props.cx} cy={props.cy} r={3.8} fill={FORECAST_RED} stroke="var(--c-111)" strokeWidth={1} />}
            activeDot={{ r: 5, fill: FORECAST_RED }}
          >
            <LabelList
              dataKey="forecast"
              content={(props: any) => {
                const offset = props.index - 1;
                if (props.value === null || props.value === undefined || (offset >= 0 && !labelOffsets.has(offset))) return null;
                return (
                  <text x={props.x} y={props.y - 10} textAnchor="middle" fill={offset < 0 ? ACTUAL_BLUE : "var(--c-888)"} fontSize={9} fontFamily={MONO} fontWeight={700}>
                    {kwh(Number(props.value))}
                  </text>
                );
              }}
            />
          </Area>
        </ComposedChart>
      </ResponsiveContainer>
      <p style={{ textAlign: "center", color: FORECAST_RED, fontFamily: MONO, fontSize: 10, fontWeight: 800, letterSpacing: 2, marginTop: 2 }}>PREDICTION</p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8, marginTop: 10 }}>
        <MetricTile label="Next 24 h total" value={`${total.toFixed(2)} kWh`} />
        <MetricTile label="Peak hour" value={manilaHour(outlook.forecast[peakIndex].timestamp)} note={`${kwh(forecastValues[peakIndex])} kWh`} />
        <MetricTile label="Starts after" value={manilaHour(nowKey)} note={manilaDay(nowKey)} />
      </div>
      <p style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 8.5, lineHeight: 1.6, marginTop: 10 }}>
        Recursive 24-hour outlook from the saved gap-aware {model === "LSTM" ? `LSTM (mean of ${outlook.lstmSeeds} refits)` : "XGBoost"} model; each predicted hour feeds the next.
        {outlook.filledLookbackHours > 0 && ` ${outlook.filledLookbackHours} missing hour${outlook.filledLookbackHours === 1 ? "" : "s"} in the last 24 h ${outlook.filledLookbackHours === 1 ? "was" : "were"} filled by the model.`}
        {" "}Updated hourly · generated {formatModelTime(outlook.generatedAt)}.
      </p>
    </>
  );
}

/** Forecast-only rows: the latest measured hour as the starting point, then the 24 predicted hours. */
function buildOutlookRows(outlook: ForecastOutlook, model: ForecastModel) {
  const latest = outlook.history[outlook.history.length - 1];
  const rows: Array<{ ts: string; forecast: number | null; isNow?: boolean }> = [];
  if (latest && latest.actual !== null) rows.push({ ts: latest.timestamp, forecast: latest.actual, isNow: true });
  for (const point of outlook.forecast) {
    rows.push({ ts: point.timestamp, forecast: model === "LSTM" ? point.lstm : point.xgboost });
  }
  return rows;
}

/** Test period: actual (solid blue) vs the 1-hour-ahead forecast (red dashed), with error metrics. */
function ForecastAccuracyCard({ result }: { result: ModelResults }) {
  const [model, setModel] = useState<ForecastModel>("LSTM");
  const data = result.predictions.map((prediction) => ({
    ts: prediction.timestamp,
    actual: prediction.actual,
    forecast: model === "LSTM" ? prediction.lstm : prediction.xgboost,
  }));
  const lastIndex = data.length - 1;
  const dayStarts = data.filter((row, index) => index > 0 && manilaDateKey(row.ts) !== manilaDateKey(data[index - 1].ts));
  const metrics = model === "LSTM" ? result.metrics.lstm.mean : result.metrics.xgboost;
  const spread = model === "LSTM" ? result.metrics.lstm.std : null;

  const endLabel = (color: string) => (props: any) => props.index !== lastIndex
    ? <g key={props.index} />
    : (
      <g key={props.index}>
        <circle cx={props.cx} cy={props.cy} r={5} fill={color} stroke="var(--c-111)" strokeWidth={1.5} />
        <text x={props.cx + 9} y={props.cy + 4} fill={color} fontSize={11} fontFamily={MONO} fontWeight={700}>{kwh(Number(props.value))}</text>
      </g>
    );

  return (
    <Card style={{ padding: "18px 20px", minWidth: 0 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
        <ChartHeader icon="🎯" title="Forecast Accuracy" subtitle="Past 1-hour-ahead forecasts vs measured consumption (kWh)" />
        <ModelToggle value={model} onChange={setModel} />
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 6 }}>
        <SeriesChip color={ACTUAL_BLUE} label="Actual" />
        <SeriesChip color={FORECAST_RED} label="Forecast" />
        <span style={{ marginLeft: "auto", border: `1px solid ${BORDER}`, borderRadius: 20, padding: "4px 10px", color: "var(--c-999)", fontFamily: MONO, fontSize: 9, fontWeight: 700 }}>
          {data.length} comparison points
        </span>
      </div>
      <ResponsiveContainer width="100%" height={300}>
        <LineChart data={data} margin={{ top: 22, right: 46, bottom: 4, left: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--c-1a1a1a)" />
          <XAxis dataKey="ts" tickFormatter={manilaHour} interval="preserveStartEnd" minTickGap={14} tick={{ fill: "var(--c-555)", fontSize: 9, fontFamily: MONO }} axisLine={false} tickLine={false} />
          <YAxis tick={{ fill: "var(--c-555)", fontSize: 9, fontFamily: MONO }} axisLine={false} tickLine={false} width={40} tickFormatter={(value: number) => value.toFixed(2)} />
          <Tooltip content={<ForecastChartTip model={model} />} />
          {dayStarts.map((row) => (
            <ReferenceLine key={row.ts} x={row.ts} stroke="var(--c-333)" strokeDasharray="3 3"
              label={{ value: manilaDay(row.ts), position: "insideTopRight", fill: "var(--c-777)", fontSize: 9, fontFamily: MONO, fontWeight: 700 }} />
          ))}
          <Line type="monotone" dataKey="actual" name="Actual" stroke={ACTUAL_BLUE} strokeWidth={2.5} dot={endLabel(ACTUAL_BLUE)} activeDot={{ r: 4, fill: ACTUAL_BLUE }} />
          <Line type="monotone" dataKey="forecast" name="Forecast" stroke={FORECAST_RED} strokeWidth={2.5} strokeDasharray="6 4" dot={endLabel(FORECAST_RED)} activeDot={{ r: 4, fill: FORECAST_RED }} />
        </LineChart>
      </ResponsiveContainer>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8, marginTop: 10 }}>
        <MetricTile label="MAE (kWh)" value={metrics.mae.toFixed(4)} note={spread ? `± ${spread.mae} (5 refits)` : undefined} />
        <MetricTile label="RMSE (kWh)" value={metrics.rmse.toFixed(4)} note={spread ? `± ${spread.rmse} (5 refits)` : undefined} />
        <MetricTile label="MAPE" value={`${metrics.mape.toFixed(2)}%`} note={spread ? `± ${spread.mape} (5 refits) · zero actual excluded` : "zero actual excluded"} />
      </div>
    </Card>
  );
}

function ForecastTab({ models }: { models: ModelResultsState }) {
  const period = models.data?.granularity || "Hourly";
  const [isTraining, setIsTraining] = useState(false);
  const [trainingMessage, setTrainingMessage] = useState<string | null>(null);
  const [trainingError, setTrainingError] = useState<string | null>(null);
  const validationDetails = trainingError?.replace(/^Input validation failed:\s*/, "");
  const dataValidationBlocked = Boolean(trainingError?.startsWith("Input validation failed:"));

  const forecastResult = models.data;
  const forecastData = forecastResult
    ? forecastResult.predictions.map((prediction) => ({
        ...prediction,
        label: predictionLocalLabel(prediction, forecastResult.dataset.testStart),
      }))
    : [];

  async function runForecast() {
    if (isTraining) return;
    setIsTraining(true);
    setTrainingError(null);
    setTrainingMessage("Preparing a gap-aware exploratory run…");
    try {
      const startResponse = await fetch(`${models.gatewayUrl}/api/model-results/train`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "exploratory-gap-aware" }),
      });
      const startBody = await startResponse.json().catch(() => null);
      if (!startResponse.ok && !(startResponse.status === 409 && startBody?.status === "running")) {
        throw new Error(startBody?.error || `Unable to start training (${startResponse.status})`);
      }

      let job = startBody;
      while (job?.status === "running") {
        setTrainingMessage("Training and evaluating gap-aware chronological windows… This may take a few minutes.");
        await new Promise((resolve) => window.setTimeout(resolve, 2000));
        const statusResponse = await fetch(`${models.gatewayUrl}/api/model-results/train`, { cache: "no-store" });
        const statusBody = await statusResponse.json().catch(() => null);
        if (!statusResponse.ok) {
          throw new Error(statusBody?.error || `Unable to check training status (${statusResponse.status})`);
        }
        job = statusBody;
      }
      if (job?.status !== "completed") {
        throw new Error(job?.error || "Model training did not complete successfully");
      }

      const updatedModels = await models.reload();
      if (!updatedModels) throw new Error("Training finished, but the verified results could not be loaded.");
      setTrainingMessage("Gap-aware exploratory forecast finished and results loaded.");
    } catch (error) {
      setTrainingError(error instanceof Error ? error.message : "Unable to train the forecast");
      setTrainingMessage(null);
    } finally {
      setIsTraining(false);
    }
  }

  if (!models.data) {
    return (
      <div className="forecast-layout" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.35fr) minmax(300px, 0.65fr)", gap: 10 }}>
        <Card style={{ padding: "22px 24px", minHeight: 390, display: "flex", flexDirection: "column", justifyContent: "space-between", position: "relative", overflow: "hidden" }}>
          <div style={{ position: "absolute", inset: 0, background: `radial-gradient(ellipse at 15% 0%, ${G}0d 0%, transparent 58%)`, pointerEvents: "none" }} />
          <div style={{ position: "relative" }}>
            <p style={{ color: TEXT_G2, fontFamily: MONO, fontSize: 9, fontWeight: 700, textTransform: "uppercase", letterSpacing: 2, marginBottom: 12 }}>Forecast workspace</p>
            <p style={{ color: "var(--c-ddd)", fontFamily: SANS, fontSize: 24, fontWeight: 700, lineHeight: 1.15, maxWidth: 520 }}>
              {models.status === "error" ? "Exploratory forecast results are not available." : "Exploratory forecast has not been run yet."}
            </p>
            <p style={{ color: "var(--c-555)", fontFamily: SANS, fontSize: 12, lineHeight: 1.6, maxWidth: 600, marginTop: 12 }}>
              Run a gap-aware exploratory forecast using the original study window. Missing hours and the hour immediately after a gap are excluded; quality flags are ignored. Each example requires 24 usable lag hours and a usable target.
            </p>
          </div>
          <div style={{ position: "relative", display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8 }}>
            {[
              { label: "Gap handling", value: "Missing + next hour excluded" },
              { label: "Quality flags", value: "Ignored" },
              { label: "Horizon", value: "1 hour · observed kWh" },
            ].map((item) => (
              <div key={item.label} style={{ background: "var(--c-0d0d0d)", border: `1px solid ${BORDER}`, borderRadius: 10, padding: "11px 12px" }}>
                <p style={{ color: "var(--c-3f3f3f)", fontFamily: MONO, fontSize: 8, textTransform: "uppercase", letterSpacing: 1 }}>{item.label}</p>
                <p style={{ color: "var(--c-999)", fontFamily: MONO, fontSize: 13, fontWeight: 700, marginTop: 4 }}>{item.value}</p>
              </div>
            ))}
          </div>
        </Card>

        <Card style={{ padding: "20px 18px", minHeight: 390 }}>
          <p style={{ color: "var(--c-444)", fontFamily: MONO, fontSize: 9, fontWeight: 600, textTransform: "uppercase", letterSpacing: 2, marginBottom: 16 }}>Exploratory protocol</p>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {[
              { name: "LSTM · 5 refits", file: "24-hour input · validation MAE", color: CYAN },
              { name: "XGBoost tuning", file: "24 lags + hour-of-day", color: VIOLET },
              { name: "Two baselines", file: "Persistence · previous-day", color: G },
            ].map((item, index) => (
              <div key={item.name} style={{ background: "var(--c-0d0d0d)", border: `1px solid ${BORDER}`, borderRadius: 10, padding: "11px 12px", display: "flex", alignItems: "center", gap: 10 }}>
                <div style={{ width: 22, height: 22, borderRadius: 7, background: `${item.color}12`, border: `1px solid ${item.color}33`, color: item.color, display: "flex", alignItems: "center", justifyContent: "center", fontFamily: MONO, fontSize: 9, fontWeight: 700 }}>
                  {String(index + 1).padStart(2, "0")}
                </div>
                <div style={{ minWidth: 0 }}>
                  <p style={{ color: "var(--c-888)", fontFamily: SANS, fontSize: 11, fontWeight: 600 }}>{item.name}</p>
                  <p style={{ color: "var(--c-3f3f3f)", fontFamily: MONO, fontSize: 8, marginTop: 2 }}>{item.file}</p>
                </div>
              </div>
            ))}
          </div>
          <div style={{ background: "var(--c-0d0d0d)", border: `1px solid ${BORDER}`, borderRadius: 10, padding: "11px 12px", marginTop: 12 }}>
            <p style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 9, lineHeight: 1.5 }}>
              {models.error || "Gap-aware exploratory results use observed hourly energy."}
            </p>
          </div>
          <button
            onClick={runForecast}
            disabled={isTraining || isCloud}
            title={isCloud ? "Training runs on the home laptop (open the app at localhost:8443)" : undefined}
            className="forecast-run-button forecast-run-button--empty"
          >
            {isCloud ? "Training: home laptop only" : isTraining ? "Training…" : "Run Exploratory Forecast"}
          </button>
          {trainingMessage && <p role="status" style={{ color: TEXT_G2, fontFamily: MONO, fontSize: 9, lineHeight: 1.5, marginTop: 8 }}>{trainingMessage}</p>}
          {trainingError && (
            <div role="alert" style={{ color: AMBER, background: `${AMBER}0d`, border: `1px solid ${AMBER}33`, borderRadius: 10, padding: "12px", marginTop: 10 }}>
              <p style={{ fontFamily: SANS, fontSize: 12, fontWeight: 700, marginBottom: 6 }}>
                {dataValidationBlocked ? "Forecast stopped: eligible windows are insufficient" : "Forecast could not be completed"}
              </p>
              <p style={{ fontFamily: MONO, fontSize: 10, lineHeight: 1.6 }}>
                {validationDetails}
              </p>
              {dataValidationBlocked && (
                <p style={{ fontFamily: SANS, fontSize: 11, lineHeight: 1.6, marginTop: 8 }}>
                  The gap-aware method needs at least one complete 24-hour input and target in each chronological split. Missing hours and the hour immediately after a gap are excluded.
                </p>
              )}
            </div>
          )}
        </Card>
      </div>
    );
  }

  const result = models.data;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>

      {/* Controls */}
      <Card style={{ padding: "13px 16px" }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 20, alignItems: "center", justifyContent: "space-between" }}>
          <div>
            <p style={{ color: "var(--c-444)", fontSize: 9, fontFamily: MONO, fontWeight: 600, textTransform: "uppercase", letterSpacing: 2, marginBottom: 4 }}>Exploratory · One-hour-ahead forecast</p>
            <p style={{ color: "var(--c-777)", fontFamily: SANS, fontSize: 11 }}>Predictions for eligible chronological test targets · observed kWh</p>
          </div>
          <div>
            <p style={{ color: "var(--c-444)", fontSize: 8, fontFamily: MONO, textTransform: "uppercase", letterSpacing: 1, marginBottom: 5 }}>Granularity</p>
            <div style={{ display: "flex", gap: 6 }}>
              <Pill active onClick={() => undefined}>{models.data.granularity} · {models.data.units} · 1-hour ahead</Pill>
            </div>
          </div>
          <div>
            <p style={{ color: "var(--c-444)", fontSize: 8, fontFamily: MONO, textTransform: "uppercase", letterSpacing: 1, marginBottom: 5 }}>Dataset Split</p>
            <p style={{ color: "var(--c-aaa)", fontFamily: MONO, fontSize: 10 }}>
              {models.data.dataset.candidateTrainingRecords} train · {models.data.dataset.validationRecords} validation · {models.data.dataset.finalTrainingRecords} final refit · {models.data.dataset.testRecords} test
            </p>
            <p style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 9, marginTop: 4 }}>
              Eligible target range: {formatModelTime(models.data.dataset.testStart)} – {formatModelTime(models.data.dataset.testEnd)} (Philippine time)
            </p>
          </div>
          <button
            onClick={runForecast}
            disabled={isTraining || isCloud}
            title={isCloud ? "Training runs on the home laptop (open the app at localhost:8443)" : undefined}
            className="forecast-run-button"
          >
            {isCloud ? "Training: home laptop only" : isTraining ? "Training…" : "Run Exploratory Forecast"}
          </button>
          {trainingMessage && <p role="status" style={{ color: TEXT_G2, fontFamily: MONO, fontSize: 9, lineHeight: 1.5 }}>{trainingMessage}</p>}
          {trainingError && <p role="alert" style={{ color: AMBER, fontFamily: MONO, fontSize: 9, lineHeight: 1.5 }}>{trainingError}</p>}
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <div style={{ width: 7, height: 7, borderRadius: 4, background: G }} />
            <span style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 9 }}>Ready · {forecastData.length} test hours</span>
          </div>
        </div>
      </Card>

      {/* Forecast (next 24 hours) and Forecast Accuracy (test period) */}
      <div className="forecast-layout" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 10 }}>
        <ForecastOutlookCard />
        {forecastData.length > 0 && <ForecastAccuracyCard result={result} />}
      </div>
    </div>
  );
}

// ─── Model Comparison ─────────────────────────────────────────────────────────
function ModelComparisonTab({ models }: { models: ModelResultsState }) {
  if (!models.data) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
        <p style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 9, lineHeight: 1.5 }}>
          {models.error || "The gap-aware comparison needs a saved run. Each example requires 24 usable lag hours and a usable target."}
        </p>
      </div>
    );
  }

  const result = models.data;
  const metrics = result.metrics;
  const barData = [
    { metric: "MAE", LSTM: metrics.lstm.mean.mae, XGBoost: metrics.xgboost.mae, Persistence: metrics.persistence.mae, PreviousDay: metrics.sameHourPreviousDay.mae },
    { metric: "RMSE", LSTM: metrics.lstm.mean.rmse, XGBoost: metrics.xgboost.rmse, Persistence: metrics.persistence.rmse, PreviousDay: metrics.sameHourPreviousDay.rmse },
    { metric: "MAPE", LSTM: metrics.lstm.mean.mape, XGBoost: metrics.xgboost.mape, Persistence: metrics.persistence.mape, PreviousDay: metrics.sameHourPreviousDay.mape },
  ];
  const algorithmWinner = metrics.lstm.mean.mae <= metrics.xgboost.mae ? "lstm" : "xgboost";
  const winningMae = algorithmWinner === "lstm" ? metrics.lstm.mean.mae : metrics.xgboost.mae;
  const beatsBaselines = winningMae < metrics.persistence.mae && winningMae < metrics.sameHourPreviousDay.mae;
  // Wording only: which metrics the lowest-MAE model ranks first on among all four methods.
  const winnerName = algorithmWinner === "xgboost" ? "XGBoost" : "LSTM";
  const winnerSet = algorithmWinner === "lstm" ? metrics.lstm.mean : metrics.xgboost;
  const otherSets = [metrics.lstm.mean, metrics.xgboost, metrics.persistence, metrics.sameHourPreviousDay].filter((set) => set !== winnerSet);
  const firstOn = (["mae", "rmse", "mape"] as const)
    .filter((key) => otherSets.every((set) => winnerSet[key] <= set[key]))
    .map((key) => key.toUpperCase());
  const firstOnText = firstOn.length === 3 ? "MAE, RMSE and MAPE" : firstOn.join(" and ");
  const datasetCounts = `${result.dataset.testRecords} common eligible targets (${result.dataset.candidateTrainingRecords} candidate training, ${result.dataset.validationRecords} validation, ${result.dataset.finalTrainingRecords} final refit)`;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>

      {/* Controls */}
      <Card>
        <SectionTitle>Exploratory · Eligible test-target comparison</SectionTitle>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-end" }}>
          <div>
            <p style={{ color: "var(--c-444)", fontSize: 10, fontFamily: MONO, textTransform: "uppercase", letterSpacing: 1.5, marginBottom: 8 }}>Protocol</p>
            <div style={{ display: "flex", gap: 6 }}>
              <span style={{ display: "inline-block", background: FILL_G, color: "var(--c-000)", borderRadius: 20, padding: "5px 14px", fontFamily: MONO, fontSize: 11, fontWeight: 600 }}>
                Missing-hour-aware · 24-hour lookback
              </span>
            </div>
          </div>
          <div>
            <p style={{ color: "var(--c-444)", fontSize: 10, fontFamily: MONO, textTransform: "uppercase", letterSpacing: 1.5, marginBottom: 8 }}>Eligible target range (Philippine time)</p>
            <p style={{ color: "var(--c-aaa)", fontFamily: MONO, fontSize: 10 }}>
              {formatModelTime(result.dataset.testStart)} – {formatModelTime(result.dataset.testEnd)}
            </p>
            <p style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 9, marginTop: 4 }}>
              {result.dataset.candidateTrainingRecords} train · {result.dataset.validationRecords} validation · {result.dataset.finalTrainingRecords} final refit · {result.dataset.testRecords} test
            </p>
          </div>
        </div>
      </Card>

      <>
          {/* Model cards */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 14 }}>
            {(["lstm","xgboost"] as const).map((m) => {
              const isWinner = beatsBaselines && algorithmWinner === m;
              const color = m === "lstm" ? CYAN : VIOLET;
              const mt = m === "lstm" ? metrics.lstm.mean : metrics.xgboost;
              const sd = m === "lstm" ? metrics.lstm.std : null;
              return (
                <Card key={m} style={{ border: isWinner ? `1px solid ${G}44` : `1px solid ${BORDER}`, position: "relative", overflow: "hidden" }}>
                  {isWinner && (
                    <div style={{ position: "absolute", top: 0, left: 0, right: 0, height: 2, background: `linear-gradient(90deg, transparent, ${G}, transparent)` }} />
                  )}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
                    <span style={{ color, fontFamily: MONO, fontSize: 16, fontWeight: 700, textTransform: "uppercase" }}>{m}</span>
                    {isWinner && (
                      <span style={{ background: `${G}22`, color: TEXT_G, border: `1px solid ${G}44`, borderRadius: 20, fontSize: 10, fontFamily: MONO, fontWeight: 700, padding: "3px 10px" }}>
                        ★ LOWEST TEST MAE
                      </span>
                    )}
                  </div>
                  <p style={{ color: "var(--c-444)", fontSize: 11, fontFamily: SANS, marginBottom: 16, lineHeight: 1.6 }}>
                    {m === "lstm"
                      ? `One LSTM layer · ${result.selectedHyperparameters.lstm.units} units · 24-hour input · five final seeds (42–46)`
                      : `XGBoost · ${result.selectedHyperparameters.xgboost.estimators} trees · depth ${result.selectedHyperparameters.xgboost.maxDepth} · 24 lags + hour-of-day`}
                  </p>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
                    {[
                      { k: "MAE",  v: `${mt.mae}${sd ? ` ± ${sd.mae}` : ""}`,  u: "kWh" },
                      { k: "RMSE", v: `${mt.rmse}${sd ? ` ± ${sd.rmse}` : ""}`, u: "kWh" },
                      { k: "MAPE", v: `${mt.mape}${sd ? ` ± ${sd.mape}` : ""}`, u: "% · zero actual excluded" },
                    ].map((metric) => (
                      <div key={metric.k} style={{ background: "var(--c-0d0d0d)", borderRadius: 10, padding: "12px 8px", textAlign: "center" }}>
                        <p style={{ color: "var(--c-444)", fontFamily: MONO, fontSize: 9, textTransform: "uppercase", letterSpacing: 1.5, marginBottom: 6 }}>{metric.k}</p>
                        <p style={{ color: isWinner ? TEXT_G : "var(--c-666)", fontFamily: MONO, fontSize: 18, fontWeight: 700, marginBottom: 2 }}>{metric.v}</p>
                        <p style={{ color: "var(--c-333)", fontSize: 9, fontFamily: MONO }}>{metric.u}</p>
                      </div>
                    ))}
                  </div>
                </Card>
              );
            })}
          </div>

          {/* MAE is the primary ranking metric in the study protocol. */}
          <Card>
            <SectionTitle>Primary ranking · Test MAE (kWh)</SectionTitle>
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={[barData[0]]} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--c-1a1a1a)" />
                <XAxis dataKey="metric" tick={{ fill: "var(--c-555)", fontSize: 11, fontFamily: MONO }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fill: "var(--c-444)", fontSize: 10, fontFamily: MONO }} axisLine={false} tickLine={false} width={44} />
                <Tooltip content={<Tip />} />
                <Legend wrapperStyle={{ fontSize: 11, fontFamily: MONO, color: "var(--c-555)" }} />
                <Bar dataKey="LSTM"    fill={CYAN}   radius={[4, 4, 0, 0]} />
                <Bar dataKey="XGBoost" fill={VIOLET} radius={[4, 4, 0, 0]} />
                <Bar dataKey="Persistence" fill="var(--c-777)" radius={[4, 4, 0, 0]} />
                <Bar dataKey="PreviousDay" name="Same-hour previous day" fill={AMBER} radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
            <p style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 9, marginTop: 6 }}>
              RMSE and MAPE are complementary metrics below; they are not combined with MAE to choose a winner.
            </p>
          </Card>

          <Card>
            <SectionTitle>All test metrics · {result.dataset.testRecords} common eligible targets</SectionTitle>
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11, minWidth: 620 }}>
                <thead>
                  <tr>
                    {["Model", "MAE (kWh)", "RMSE (kWh)", "MAPE (%)"].map((heading) => (
                      <th key={heading} style={{ textAlign: "left", padding: "8px 12px", color: "var(--c-444)", fontFamily: MONO, fontSize: 9, textTransform: "uppercase", letterSpacing: 1.2, borderBottom: `1px solid ${BORDER}` }}>
                        {heading}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {[
                    { name: "LSTM · mean ± SD (5 seeds)", color: CYAN, set: metrics.lstm.mean, sd: metrics.lstm.std },
                    { name: "XGBoost", color: VIOLET, set: metrics.xgboost, sd: null },
                    { name: "Persistence baseline", color: "var(--c-777)", set: metrics.persistence, sd: null },
                    { name: "Same-hour previous-day baseline", color: AMBER, set: metrics.sameHourPreviousDay, sd: null },
                  ].map((row) => (
                    <tr key={row.name} style={{ borderBottom: `1px solid ${BORDER}` }}>
                      <td style={{ padding: "10px 12px", color: row.color, fontFamily: MONO }}>{row.name}</td>
                      <td style={{ padding: "10px 12px", color: "var(--c-aaa)", fontFamily: MONO }}>
                        {row.set.mae}{row.sd ? ` ± ${row.sd.mae}` : ""}
                      </td>
                      <td style={{ padding: "10px 12px", color: "var(--c-aaa)", fontFamily: MONO }}>
                        {row.set.rmse}{row.sd ? ` ± ${row.sd.rmse}` : ""}
                      </td>
                      <td style={{ padding: "10px 12px", color: "var(--c-aaa)", fontFamily: MONO }}>
                        {row.set.mape}{row.sd ? ` ± ${row.sd.mape}` : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p style={{ color: "var(--c-555)", fontFamily: MONO, fontSize: 9, marginTop: 8 }}>
              LSTM MAPE excludes zero-actual targets ({metrics.lstm.nonzeroActualHours} nonzero targets); SD is across five final refits.
            </p>
          </Card>

          {/* Verdict */}
          <Card style={{ border: `1px solid ${G}33`, position: "relative", overflow: "hidden" }}>
            <div style={{ position: "absolute", inset: 0, background: `radial-gradient(ellipse at 0% 50%, ${G}08 0%, transparent 60%)`, pointerEvents: "none" }} />
            <div style={{ display: "flex", gap: 16, alignItems: "flex-start" }}>
              <div style={{ width: 44, height: 44, borderRadius: 12, background: `${G}22`, border: `1px solid ${G}44`, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, fontSize: 20 }}>
                ★
              </div>
              <div>
                <p style={{ color: TEXT_G, fontFamily: MONO, fontWeight: 700, fontSize: 14, marginBottom: 6 }}>
                  {beatsBaselines ? `${winnerName} has the lowest test MAE` : "No model has a lower test MAE than both baselines"}
                </p>
                <p style={{ color: "var(--c-555)", fontFamily: SANS, fontSize: 12, lineHeight: 1.7 }}>
                  {!beatsBaselines
                    ? `The lower-MAE model does not have a lower test MAE than both baseline methods, so the protocol does not identify it as useful. Results are on the ${datasetCounts}.`
                    : algorithmWinner === "lstm"
                      ? `LSTM ranks first on ${firstOnText} on the ${datasetCounts}. Paired bootstrap intervals for LSTM against XGBoost and against persistence include zero, so those differences are not conclusive. Only the advantage over same-hour-previous-day is clear.`
                      : `${winnerName} ranks first on ${firstOnText} on the ${datasetCounts}. The differences between models have not been tested for significance, so they are not conclusive.`}
                </p>
              </div>
            </div>
          </Card>

          {/* Architecture comparison table */}
          <Card>
            <SectionTitle>Selected settings and baselines</SectionTitle>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr>
                  {["Parameter","LSTM","XGBoost"].map((h) => (
                    <th key={h} style={{ textAlign: "left", padding: "8px 12px", color: "var(--c-444)", fontFamily: MONO, fontSize: 10, textTransform: "uppercase", letterSpacing: 1.5, borderBottom: `1px solid ${BORDER}` }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[
                  ["Input", "Previous 24 hours", "24 lags + cyclical hour"],
                  ["Final model", `1 layer · ${result.selectedHyperparameters.lstm.units} units`, `${result.selectedHyperparameters.xgboost.estimators} trees · depth ${result.selectedHyperparameters.xgboost.maxDepth}`],
                  ["Learning rate", `${result.selectedHyperparameters.lstm.learningRate}`, `${result.selectedHyperparameters.xgboost.learningRate}`],
                  ["Epochs / tuning", `${result.selectedHyperparameters.lstm.epochs} epochs`, "Validation MAE"],
                  ["Final fitting", "Chronological train + validation · five seeds", "Chronological train + validation · seed 42"],
                  ["Baselines", "Persistence = prior hour", "Previous-day = same hour yesterday"],
                  ["MAPE", `Zero actuals excluded (${metrics.lstm.nonzeroActualHours}/${result.dataset.testRecords} nonzero targets)`, "Zero actuals excluded"],
                ].map(([param, lstm, xgb]) => (
                  <tr key={param} style={{ borderBottom: `1px solid ${BORDER}` }}>
                    <td style={{ padding: "10px 12px", color: "var(--c-555)", fontFamily: SANS }}>{param}</td>
                    <td style={{ padding: "10px 12px", color: CYAN,   fontFamily: MONO, fontSize: 11 }}>{lstm}</td>
                    <td style={{ padding: "10px 12px", color: VIOLET, fontFamily: MONO, fontSize: 11 }}>{xgb}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
      </>
    </div>
  );
}

// ─── Root ──────────────────────────────────────────────────────────────────────
type Tab = "Live Monitor" | "Consumption" | "Forecast" | "Model Comparison";

const TAB_ICONS: Record<Tab, string> = {
  "Live Monitor":      "⚡",
  "Consumption":       "📊",
  "Forecast":          "📈",
  "Model Comparison":  "⚖",
};

export default function App() {
  const [tab, setTab] = useState<Tab>("Live Monitor");
  const [theme, setTheme] = useState<"dark" | "light">(() =>
    window.localStorage.getItem("enertrack-theme") === "light" ? "light" : "dark"
  );
  const [readingsVersion, setReadingsVersion] = useState(0);
  const [isResetting, setIsResetting] = useState(false);
  const [resetMessage, setResetMessage] = useState<string | null>(null);
  const shelly = useShellyLive();
  const models = useModelResults(shelly.gatewayUrl);
  const shellyConnected = shelly.connectionState === "connected";
  const installationLocation = import.meta.env.VITE_INSTALLATION_LOCATION || "Residential installation";

  useEffect(() => {
    window.localStorage.setItem("enertrack-theme", theme);
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  async function resetReadings() {
    if (isResetting || !window.confirm(
      "Permanently delete all readings stored by this app? The live gateway will continue recording new readings. CSV files already downloaded to your computer will not be deleted."
    )) return;

    setIsResetting(true);
    setResetMessage(null);
    try {
      const response = await fetch(`${shelly.gatewayUrl}/api/readings/reset`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmation: "RESET" }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error || `Unable to reset readings (${response.status})`);
      setReadingsVersion((version) => version + 1);
      setResetMessage(`${body.deletedReadings} recorded readings cleared.`);
    } catch (error) {
      setResetMessage(error instanceof Error ? error.message : "Unable to reset recorded readings");
    } finally {
      setIsResetting(false);
    }
  }

  return (
    <div data-theme={theme} style={{ minHeight: "100%", background: "var(--c-0a0a0a)", fontFamily: SANS, color: "var(--c-ccc)" }}>

      {/* Header */}
      <header style={{
        background: "var(--c-0d0d0d)", borderBottom: `1px solid ${BORDER}`,
        padding: "14px 24px", display: "flex", alignItems: "center", justifyContent: "space-between",
        position: "sticky", top: 0, zIndex: 50,
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div style={{ width: 34, height: 34, borderRadius: 10, background: `${G}22`, border: `1px solid ${G}44`, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 16 }}>
            ⚡
          </div>
          <div>
            <p style={{ color: "var(--c-fff)", fontWeight: 700, fontSize: 14, fontFamily: SANS }}>EnerTrack</p>
            <p style={{ color: "var(--c-444)", fontSize: 11, fontFamily: MONO }}>Shelly Pro 3EM · Monophase · {installationLocation}</p>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <button
            type="button"
            onClick={() => setTheme((current) => current === "dark" ? "light" : "dark")}
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
            title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
            style={{
              background: "var(--c-1e1e1e)",
              color: "var(--c-ccc)",
              border: `1px solid ${BORDER}`,
              borderRadius: 8,
              padding: "7px 10px",
              cursor: "pointer",
              fontFamily: SANS,
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            {theme === "dark" ? "☀ Light mode" : "☾ Dark mode"}
          </button>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ width: 8, height: 8, borderRadius: 4, background: shellyConnected ? G : AMBER, boxShadow: shellyConnected ? `0 0 6px ${G}` : "none" }} />
            <span style={{ color: shellyConnected ? TEXT_G2 : "var(--c-665a3a)", fontFamily: MONO, fontSize: 11 }}>
              {shellyConnected ? "Shelly online" : shelly.connectionState === "simulation" ? "Simulation mode" : `Shelly ${shelly.connectionState}`}
            </span>
          </div>
        </div>
      </header>

      {/* Tab bar */}
      <nav style={{ background: "var(--c-0d0d0d)", borderBottom: `1px solid ${BORDER}`, padding: "0 24px", display: "flex", alignItems: "center", gap: 0, position: "sticky", top: 62, zIndex: 40, overflowX: "auto" }}>
        {(["Live Monitor","Consumption","Forecast","Model Comparison"] as Tab[]).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            style={{
              background: "none", border: "none", cursor: "pointer",
              padding: "14px 18px", fontFamily: SANS, fontSize: 13, fontWeight: 600,
              color: tab === t ? TEXT_G : "var(--c-444)",
              borderBottom: tab === t ? `2px solid ${G}` : "2px solid transparent",
              display: "flex", alignItems: "center", gap: 7,
              transition: "all .15s", whiteSpace: "nowrap",
            }}
          >
            <span style={{ fontSize: 14 }}>{TAB_ICONS[t]}</span>
            {t}
          </button>
        ))}
        {shelly.mode === "live" && !shelly.isCloud && (
          <div style={{ marginLeft: "auto", paddingLeft: 18, display: "flex", alignItems: "center", gap: 10 }}>
            {resetMessage && (
              <span role="status" style={{ color: resetMessage.includes("cleared") ? TEXT_G2 : "var(--c-b06464)", fontFamily: MONO, fontSize: 8, whiteSpace: "nowrap" }}>
                {resetMessage}
              </span>
            )}
            <button
              type="button"
              onClick={() => void resetReadings()}
              disabled={isResetting}
              style={{
                background: "transparent",
                color: "var(--c-b06464)",
                border: "1px solid var(--c-b06464)",
                borderRadius: 20,
                padding: "5px 12px",
                fontFamily: MONO,
                fontSize: 10,
                cursor: isResetting ? "wait" : "pointer",
                opacity: isResetting ? 0.6 : 1,
                whiteSpace: "nowrap",
              }}
            >
              {isResetting ? "Resetting…" : "Reset readings"}
            </button>
          </div>
        )}
      </nav>

      {/* Content */}
      <main style={{
        maxWidth: tab === "Live Monitor" || tab === "Consumption" || tab === "Forecast" ? 1240 : 1100,
        margin: "0 auto",
        padding: tab === "Live Monitor" || tab === "Consumption" || tab === "Forecast" ? "12px 16px" : "24px 16px",
      }}>
        {tab === "Live Monitor" && <LiveMonitorTab shelly={shelly} />}
        {tab === "Consumption" && <ConsumptionTab shelly={shelly} readingsVersion={readingsVersion} />}
        <div style={{ display: tab === "Forecast" ? "block" : "none" }}>
          <ForecastTab models={models} />
        </div>
        <div style={{ display: tab === "Model Comparison" ? "block" : "none" }}>
          <ModelComparisonTab models={models} />
        </div>

        <footer style={{
          marginTop: tab === "Live Monitor" || tab === "Consumption" || tab === "Forecast" ? 8 : 48,
          paddingTop: tab === "Live Monitor" || tab === "Consumption" || tab === "Forecast" ? 6 : 24,
          borderTop: `1px solid ${BORDER}`,
          textAlign: "center",
        }}>
          <p style={{ color: "var(--c-2a2a2a)", fontFamily: MONO, fontSize: 11 }}>
            CSPC · College of Computer Studies · BS Computer Science · October 2026
          </p>
          <p style={{ color: "var(--c-2a2a2a)", fontFamily: MONO, fontSize: 11, marginTop: 4 }}>
            Romance · Sarcauga · Namia · Villamer · Adviser: Tiffanylyn Pandes, MSc.
          </p>
          <p style={{ color: "var(--c-2a2a2a)", fontFamily: MONO, fontSize: 10, marginTop: 4 }}>
            React · TypeScript · Vite · Recharts
          </p>
        </footer>
      </main>
    </div>
  );
}
