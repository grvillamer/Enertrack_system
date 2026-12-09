import { useEffect, useMemo, useState } from "react";
import type { ConnectionState, DataMode, LiveEnergyReading, PowerHistoryPoint } from "../types/energy";
import { fetchHourlyPower, fetchLatestReading, GATEWAY_URL, isCloud } from "../lib/dataSource";

const DATA_MODE: DataMode = import.meta.env.VITE_DATA_MODE === "live" ? "live" : "simulation";
const POLL_MS = 5000;
// The cloud copy passes through the gateway's push and then this page's poll, so allow more delay.
const STALE_AFTER_MS = isCloud ? 30_000 : POLL_MS * 3;

function simulatedReading(): LiveEnergyReading {
  const phase = (base: number) => {
    const activePowerW = Math.max(0, base + (Math.random() - 0.5) * 180);
    const voltageV = 230 + (Math.random() - 0.5) * 1.2;
    const powerFactor = 0.96 + Math.random() * 0.025;
    return {
      voltageV,
      currentA: activePowerW / voltageV / powerFactor,
      activePowerW,
      apparentPowerVa: activePowerW / powerFactor,
      powerFactor,
      frequencyHz: 60 + (Math.random() - 0.5) * 0.06,
    };
  };
  const phases = { a: phase(1200) };
  return {
    timestamp: new Date().toISOString(),
    connected: false,
    source: "simulation",
    totalPowerW: phases.a.activePowerW,
    totalCurrentA: phases.a.currentA,
    phases,
  };
}

function initialSimulationHistory(): PowerHistoryPoint[] {
  const currentHour = new Date();
  currentHour.setUTCMinutes(0, 0, 0);
  return Array.from({ length: 24 }, (_, index) => ({
    timestamp: new Date(currentHour.getTime() - (23 - index) * 60 * 60 * 1000).toISOString(),
    totalPowerW: 1200 + (Math.random() - 0.5) * 180,
    samples: 1,
  }));
}

function appendSimulationReading(
  history: PowerHistoryPoint[],
  reading: LiveEnergyReading,
): PowerHistoryPoint[] {
  const currentHour = new Date(reading.timestamp);
  currentHour.setUTCMinutes(0, 0, 0);
  const hourTimestamp = currentHour.toISOString();
  const latest = history[history.length - 1];
  const latestHour = latest ? Date.parse(latest.timestamp) : Number.NaN;
  const currentHourMs = currentHour.getTime();
  let nextHistory = history;

  if (latestHour < currentHourMs) {
    const missingHours = Math.floor((currentHourMs - latestHour) / 3_600_000);
    nextHistory = [
      ...history,
      ...Array.from({ length: missingHours }, (_, index) => ({
        timestamp: new Date(latestHour + (index + 1) * 3_600_000).toISOString(),
        totalPowerW: null,
        samples: 0,
      })),
    ].slice(-24);
    nextHistory = [
      ...nextHistory.slice(0, -1),
      { timestamp: hourTimestamp, totalPowerW: reading.totalPowerW, samples: 1 },
    ];
    return nextHistory;
  }

  if (!latest || latest.timestamp !== hourTimestamp) {
    return [...history.slice(-23), { timestamp: hourTimestamp, totalPowerW: reading.totalPowerW, samples: 1 }];
  }

  const samples = latest.samples ?? 1;
  return [
    ...history.slice(0, -1),
    {
      timestamp: hourTimestamp,
      totalPowerW: latest.totalPowerW === null
        ? reading.totalPowerW
        : (latest.totalPowerW * samples + reading.totalPowerW) / (samples + 1),
      samples: samples + 1,
    },
  ];
}

export function useShellyLive() {
  const [reading, setReading] = useState<LiveEnergyReading | null>(() =>
    DATA_MODE === "simulation" ? simulatedReading() : null
  );
  const [history, setHistory] = useState<PowerHistoryPoint[]>(() =>
    DATA_MODE === "simulation" ? initialSimulationHistory() : []
  );
  const [connectionState, setConnectionState] = useState<ConnectionState>(
    DATA_MODE === "simulation" ? "simulation" : "connecting"
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (DATA_MODE === "simulation") {
      const timer = window.setInterval(() => {
        const next = simulatedReading();
        setReading(next);
        setHistory((current) => appendSimulationReading(current, next));
      }, 1500);
      return () => window.clearInterval(timer);
    }

    let active = true;
    let hasReading = false;
    async function refresh() {
      try {
        const [nextReading, nextHistory] = await Promise.all([
          fetchLatestReading(),
          fetchHourlyPower(),
        ]);
        if (!active) return;
        hasReading = true;
        setReading(nextReading);
        setHistory(nextHistory);
        const age = Date.now() - Date.parse(nextReading.timestamp);
        setConnectionState(age > STALE_AFTER_MS ? "stale" : "connected");
        setError(null);
      } catch (cause) {
        if (!active) return;
        setConnectionState(hasReading ? "stale" : "disconnected");
        setError(cause instanceof Error ? cause.message : "Unable to contact the Shelly gateway");
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  return useMemo(() => ({
    mode: DATA_MODE,
    reading,
    history,
    connectionState,
    error,
    gatewayUrl: GATEWAY_URL,
    isCloud,
  }), [reading, history, connectionState, error]);
}

export type ShellyLiveState = ReturnType<typeof useShellyLive>;
