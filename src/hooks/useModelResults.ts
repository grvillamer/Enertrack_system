import { useCallback, useEffect, useState } from "react";
import type { ForecastHistory, ForecastOutlook, ModelResults } from "../types/energy";
import { fetchModelResults } from "../lib/dataSource";

export function useModelResults(gatewayUrl: string) {
  const [data, setData] = useState<ModelResults | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "missing" | "error">("loading");
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<ModelResults | null> => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const body = await fetchModelResults("exploratory-gap-aware") as any;
      if (body === null) {
        setData(null);
        setStatus("missing");
        setError(null);
        return null;
      }
      if (body?.verified !== true || !Array.isArray(body?.predictions)) {
        throw new Error(body?.error || "The model results file is invalid");
      }
      if (body.protocol !== "cspc-chapter-3-hourly-gap-aware-v1") {
        setData(null);
        setStatus("missing");
        setError("No gap-aware exploratory forecast is saved yet. Run the gap-aware forecast from the available hourly readings.");
        return null;
      }
      if (
        body.units !== "kWh"
        || !Array.isArray(body.predictions)
        || !body.metrics?.lstm?.mean
        || !body.metrics?.lstm?.std
        || !body.metrics?.xgboost
        || !body.metrics?.persistence
        || !body.metrics?.sameHourPreviousDay
        || !body.dataset?.candidateTrainingRecords
        || !body.dataset?.validationRecords
        || !body.dataset?.finalTrainingRecords
        || !body.dataset?.testRecords
        || body.predictions.length !== body.dataset.testRecords
        || body.protocolDeviation !== true
        || body.dataQuality?.qualityFlagIgnored !== true
        || body.dataQuality?.actualsArePartialCoverage !== true
        || !body.predictions.every((prediction: { actualCoverageSeconds?: number }) =>
          typeof prediction.actualCoverageSeconds === "number"
          && Number.isFinite(prediction.actualCoverageSeconds)
          && prediction.actualCoverageSeconds >= 0
          && prediction.actualCoverageSeconds <= 3600)
      ) {
        throw new Error("The gap-aware forecast results file is incomplete or missing its protocol metadata");
      }
      setData(body);
      setStatus("ready");
      setError(null);
      return body as ModelResults;
    } catch (cause) {
      setStatus("error");
      setError(cause instanceof Error ? cause.message : "Unable to load model results");
      return null;
    }
  }, [gatewayUrl]);

  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => void reload(), 60_000);
    return () => window.clearInterval(timer);
  }, [reload]);

  return { data, status, error, reload, gatewayUrl };
}

export type ModelResultsState = ReturnType<typeof useModelResults>;

/** The next-24-hour outlook, refreshed every 5 minutes (the gateway regenerates it hourly). */
export function useForecastOutlook() {
  const [outlook, setOutlook] = useState<ForecastOutlook | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const body = await fetchModelResults("outlook") as ForecastOutlook | null;
        if (!active) return;
        if (body && body.kind === "next-24-hour-outlook" && Array.isArray(body.forecast) && Array.isArray(body.history)) {
          setOutlook(body);
          setError(null);
        } else {
          setOutlook(null);
          setError(body ? "The forecast outlook file is invalid" : "The next-24-hour forecast is not ready yet. Keep the gateway running; it updates every hour.");
        }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : "Unable to load the forecast outlook");
      }
    }
    void load();
    const timer = window.setInterval(() => void load(), 5 * 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  return { outlook, error };
}

/** Daily forecast history (one midnight-issued forecast per past day); null until available. */
export function useForecastHistory() {
  const [history, setHistory] = useState<ForecastHistory | null>(null);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const body = await fetchModelResults("forecast-history") as ForecastHistory | null;
        if (!active) return;
        setHistory(body && body.kind === "daily-forecast-history" && Array.isArray(body.days) ? body : null);
      } catch {
        // Keep the last loaded history; the Forecast tab still works without it.
      }
    }
    void load();
    const timer = window.setInterval(() => void load(), 10 * 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  return history;
}
