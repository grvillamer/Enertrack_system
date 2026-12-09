export type DataMode = "live" | "simulation";
export type ConnectionState = "connecting" | "connected" | "stale" | "disconnected" | "simulation";

export type PhaseReading = {
  voltageV: number | null;
  currentA: number | null;
  activePowerW: number | null;
  apparentPowerVa: number | null;
  powerFactor: number | null;
  frequencyHz: number | null;
};

export type LiveEnergyReading = {
  timestamp: string;
  connected: boolean;
  source: "shelly" | "simulation";
  totalPowerW: number;
  totalCurrentA: number | null;
  phases: {
    a: PhaseReading;
  };
};

export type PowerHistoryPoint = {
  timestamp: string;
  totalPowerW: number | null;
  samples?: number;
};

export type ConsumptionPoint = {
  bucket: string;
  label: string;
  /** null when no hour in the bucket has a reading */
  kwh: number | null;
  peak_kw: number | null;
  samples: number;
  flagged_samples: number;
  hours_recorded: number;
  missing_hours: number;
  /** recorded kWh per Philippine-time calendar date, used for rate matching */
  days: Array<{ date: string; kwh: number; hours: number }>;
};

export type ModelMetricSet = {
  mae: number;
  rmse: number;
  mape: number;
};

export type ModelResults = {
  verified: true;
  protocol:
    | "cspc-chapter-3-hourly-v1"
    | "cspc-chapter-3-hourly-partial-50-v1"
    | "cspc-chapter-3-hourly-gap-aware-v1";
  protocolDeviation?: true;
  generatedAt: string;
  granularity: string;
  target: "hourly_energy_kwh";
  units: "kWh";
  dataset: {
    candidateTrainingRecords: number;
    validationRecords: number;
    finalTrainingRecords: number;
    testRecords: number;
    windowStart: string;
    windowEnd: string;
    trainingStart: string;
    trainingEnd: string;
    validationStart: string;
    validationEnd: string;
    testStart: string;
    testEnd: string;
  };
  dataQuality?: {
    minimumCoverageSeconds?: number;
    eligibleHours: number;
    missingHours: number;
    excludedHours: number;
    actualsArePartialCoverage: true;
    qualityFlagIgnored?: true;
    eligibilityRule?: string;
  };
  predictions: Array<{
    label: string;
    timestamp: string;
    actual: number;
    actualCoverageSeconds?: number;
    lstm: number;
    lstmAbsoluteErrorMean: number;
    lstmAbsoluteErrorStd: number;
    xgboost: number;
    persistence: number;
    sameHourPreviousDay: number;
  }>;
  metrics: {
    lstm: {
      mean: ModelMetricSet;
      std: ModelMetricSet;
      nonzeroActualHours: number;
    };
    xgboost: ModelMetricSet;
    persistence: ModelMetricSet;
    sameHourPreviousDay: ModelMetricSet;
  };
  selectedHyperparameters: {
    lookbackHours: number;
    lstm: {
      units: number;
      learningRate: number;
      epochs: number;
    };
    lstmValidationMaeKwh: number;
    xgboost: {
      estimators: number;
      maxDepth: number;
      learningRate: number;
    };
    xgboostValidationMaeKwh: number;
  };
};

/** Next-24-hour outlook from ml/forecast_next.py (recursive, saved gap-aware models). */
export type ForecastOutlook = {
  verified: true;
  kind: "next-24-hour-outlook";
  generatedAt: string;
  units: "kWh";
  method: "recursive";
  lookbackHours: number;
  horizonHours: number;
  lastActualHour: string;
  filledLookbackHours: number;
  modelProtocol: string | null;
  lstmSeeds: number;
  history: Array<{ timestamp: string; actual: number | null }>;
  forecast: Array<{ timestamp: string; lstm: number; lstmSeedStd: number; xgboost: number }>;
};

/** One day of the daily forecast history: the 24-hour forecast issued at that day's midnight. */
export type ForecastHistoryDay = {
  date: string;
  issuedAt: string;
  /** The saved models were fitted on this day's readings, so the forecast is not out-of-sample. */
  inTrainingPeriod: boolean;
  /** False while the day is still in progress (later hours have no actual yet). */
  complete: boolean;
  filledLookbackHours: number;
  points: Array<{ timestamp: string; actual: number | null; lstm: number; xgboost: number }>;
};

/** Daily forecast history from ml/forecast_next.py --history-output. */
export type ForecastHistory = {
  verified: true;
  kind: "daily-forecast-history";
  generatedAt: string;
  finalTrainingEnd: string | null;
  lstmSeeds: number;
  days: ForecastHistoryDay[];
  skipped: Array<{ date: string; reason: string }>;
};
