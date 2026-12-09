import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import "./config.mjs";
import {
  allHourlyReadings,
  clearReadings,
  consumptionSummary,
  hourlyCsvColumns,
  databaseStats,
  latestStoredReading,
  recentPowerHistory,
  recentHourlyEnergy,
  recentHourlyPower,
  recentPowerSamples,
  saveReading,
} from "./database.mjs";
import { clearCloudReadings, cloudStatus, pushLive, startCloudSync } from "./cloud-sync.mjs";

const port = Number(process.env.GATEWAY_PORT || 3001);
const pollInterval = Math.max(1000, Number(process.env.SHELLY_POLL_INTERVAL_MS || 5000));
const meterId = Number(process.env.SHELLY_METER_ID || 0);
const allowedOrigins = (process.env.GATEWAY_ALLOWED_ORIGIN || "*")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const username = process.env.SHELLY_USERNAME || "admin";
const password = process.env.SHELLY_PASSWORD || "";
const configuredHost = process.env.SHELLY_HOST || "";
const modelResultsPath = resolve(process.env.MODEL_RESULTS_PATH || "data/model-results.json");
const exploratoryResultsPath = resolve("data/model-results-exploratory-50.json");
const gapAwareResultsPath = resolve("data/model-results-gap-aware-run2.json");
const outlookPath = resolve("data/forecast-outlook.json");
const forecastHistoryPath = resolve("data/forecast-history.json");
const outlookArtifacts = resolve(process.env.FORECAST_ARTIFACTS_DIR || "data/gap-aware-models-run2");
const OUTLOOK_CHECK_MS = 5 * 60 * 1000;
const projectRoot = resolve(".");

let latestReading = null;
let lastError = configuredHost ? "Waiting for the first device reading" : "SHELLY_HOST is not configured";
let deviceInfo = null;
let modelTraining = { status: "idle", error: null, startedAt: null, completedAt: null };
let modelTrainingProcess = null;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function shellyUrl() {
  if (!configuredHost) throw new Error("SHELLY_HOST is not configured");
  const value = /^https?:\/\//i.test(configuredHost) ? configuredHost : `http://${configuredHost}`;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("SHELLY_HOST must use HTTP or HTTPS");
  url.pathname = "/rpc";
  url.search = "";
  return url;
}

async function postRpc(payload) {
  const response = await fetch(shellyUrl(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(4000),
  });
  const body = await response.json().catch(() => null);
  return { response, body };
}

async function shellyRpc(method, params = {}) {
  const request = { id: Date.now(), src: "energy-gateway", method, params };
  const first = await postRpc(request);
  if (first.response.ok && !first.body?.error) return first.body?.result ?? first.body;
  const challenge = first.body?.error?.data?.auth;
  if (!challenge || !password) {
    throw new Error(first.body?.error?.message || `Shelly RPC failed with HTTP ${first.response.status}`);
  }
  const nc = 1;
  const cnonce = randomBytes(8).toString("hex");
  const ha1 = sha256(`${username}:${challenge.realm}:${password}`);
  const ha2 = sha256("dummy_method:dummy_uri");
  const response = sha256(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:auth:${ha2}`);
  const authenticated = await postRpc({
    ...request,
    auth: {
      realm: challenge.realm, username, nonce: challenge.nonce, cnonce, response,
      algorithm: challenge.algorithm || "SHA-256", qop: "auth", nc,
    },
  });
  if (!authenticated.response.ok || authenticated.body?.error) {
    throw new Error(authenticated.body?.error?.message || `Shelly authentication failed (${authenticated.response.status})`);
  }
  return authenticated.body?.result ?? authenticated.body;
}

function numberOrNull(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function phaseFrom(status, key) {
  return {
    voltageV: numberOrNull(status[`${key}_voltage`]),
    currentA: numberOrNull(status[`${key}_current`]),
    activePowerW: numberOrNull(status[`${key}_act_power`]),
    apparentPowerVa: numberOrNull(status[`${key}_aprt_power`]),
    powerFactor: numberOrNull(status[`${key}_pf`]),
    frequencyHz: numberOrNull(status[`${key}_freq`]),
  };
}

function normalizeReading(status) {
  const phases = { a: phaseFrom(status, "a") };
  return {
    timestamp: new Date().toISOString(),
    connected: true,
    source: "shelly",
    totalPowerW: phases.a.activePowerW ?? 0,
    totalCurrentA: phases.a.currentA,
    phases,
  };
}

function energyCounterWh(status) {
  return numberOrNull(status?.a_total_act_energy)
    ?? numberOrNull(status?.total_act_energy);
}

async function pollShelly() {
  try {
    const [status, energy, info] = await Promise.all([
      shellyRpc("EM.GetStatus", { id: meterId }),
      shellyRpc("EMData.GetStatus", { id: meterId }).catch(() => null),
      deviceInfo ? Promise.resolve(null) : shellyRpc("Shelly.GetDeviceInfo"),
    ]);
    if (info) deviceInfo = info;
    latestReading = normalizeReading(status);
    saveReading(latestReading, energyCounterWh(energy), pollInterval);
    lastError = null;
    void pushLive({ reading: latestReading, device: info, error: null });
  } catch (error) {
    lastError = error instanceof Error ? error.message : "Unknown Shelly error";
    void pushLive({ error: lastError });
  }
}

function headers(contentType = "application/json; charset=utf-8", requestOrigin) {
  const corsHeaders = allowedOrigins.includes("*")
    ? { "access-control-allow-origin": "*" }
    : {
        vary: "Origin",
        ...(allowedOrigins.includes(requestOrigin) ? { "access-control-allow-origin": requestOrigin } : {}),
      };
  return {
    "content-type": contentType,
    ...corsHeaders,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "cache-control": "no-store",
  };
}

function sendJson(res, status, value, requestOrigin) {
  res.writeHead(status, headers("application/json; charset=utf-8", requestOrigin));
  res.end(JSON.stringify(value));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024) {
        reject(new Error("Request body is too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("Request body must be valid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function csvValue(value) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function writeHourlyCsv(path) {
  const rows = [...allHourlyReadings()];
  const csv = [
    "measured_at,interval_energy_kwh,quality,interval_seconds",
    ...rows.map((row) => [
      csvValue(row.measured_at),
      csvValue(row.interval_energy_kwh),
      csvValue(row.quality),
      csvValue(row.interval_seconds),
    ].join(",")),
  ].join("\n");
  writeFileSync(path, csv, "utf8");
}

function pythonExecutable() {
  const virtualEnvPython = resolve(
    ".venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
  return process.env.MODEL_PYTHON || (existsSync(virtualEnvPython) ? virtualEnvPython : "python");
}

// Next-24-hour outlook from the saved models (ml/forecast_next.py; no TensorFlow needed).
// Regenerated once per hour so it always starts from the latest complete hour.
let outlookStatus = { status: "idle", error: null, hour: null };
function refreshOutlook() {
  const hour = new Date().toISOString().slice(0, 13);
  if (outlookStatus.status === "running" || outlookStatus.hour === hour) return;
  if (!existsSync(outlookArtifacts)) {
    outlookStatus = { status: "failed", error: `Saved models not found in ${outlookArtifacts}`, hour };
    return;
  }
  const inputDirectory = mkdtempSync(join(tmpdir(), "enertrack-outlook-"));
  const inputPath = join(inputDirectory, "readings.csv");
  try {
    writeHourlyCsv(inputPath);
  } catch (error) {
    rmSync(inputDirectory, { recursive: true, force: true });
    outlookStatus = { status: "failed", error: error instanceof Error ? error.message : String(error), hour };
    return;
  }
  outlookStatus = { status: "running", error: null, hour };
  const child = spawn(
    pythonExecutable(),
    [
      resolve("ml/forecast_next.py"),
      "--input", inputPath,
      "--artifacts", outlookArtifacts,
      "--output", outlookPath,
      // Daily forecasts for past days (issued at each midnight), for the Forecast tab's day browser.
      "--history-output", forecastHistoryPath,
      "--results", gapAwareResultsPath,
    ],
    { cwd: projectRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const appendOutput = (chunk) => {
    output = `${output}${chunk}`.slice(-4000);
  };
  child.stdout.on("data", appendOutput);
  child.stderr.on("data", appendOutput);
  let finished = false;
  const finish = (error) => {
    if (finished) return;
    finished = true;
    rmSync(inputDirectory, { recursive: true, force: true });
    // On failure, clear the hour so the next check retries.
    outlookStatus = error ? { status: "failed", error, hour: null } : { status: "completed", error: null, hour };
    if (error) console.warn(`[outlook] ${error}`);
  };
  child.once("error", (error) => finish(error.message));
  child.once("close", (code) => {
    const lastLines = output.trim().split("\n").slice(-3).join(" ");
    finish(code === 0 ? null : lastLines || `Outlook exited with code ${code}`);
  });
}

function startModelTraining(mode = "strict") {
  if (modelTraining.status === "running") return false;

  const outputPath = mode === "exploratory-50"
    ? exploratoryResultsPath
    : mode === "exploratory-gap-aware"
      ? gapAwareResultsPath
      : modelResultsPath;
  const inputDirectory = mkdtempSync(join(tmpdir(), "enertrack-forecast-"));
  const inputPath = join(inputDirectory, "readings.csv");
  try {
    writeHourlyCsv(inputPath);
  } catch (error) {
    rmSync(inputDirectory, { recursive: true, force: true });
    throw error;
  }

  const child = spawn(
    pythonExecutable(),
    [
      resolve("ml/train_models.py"),
      "--input", inputPath,
      "--output", outputPath,
      "--mode", mode,
    ],
    { cwd: projectRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const appendOutput = (chunk) => {
    output = `${output}${chunk}`.slice(-8000);
  };
  child.stdout.on("data", appendOutput);
  child.stderr.on("data", appendOutput);
  modelTraining = { status: "running", error: null, startedAt: new Date().toISOString(), completedAt: null };
  modelTrainingProcess = child;

  child.once("error", (error) => {
    modelTraining = {
      status: "failed",
      error: `${error.message}${output ? `\n${output}` : ""}`,
      startedAt: modelTraining.startedAt,
      completedAt: new Date().toISOString(),
    };
    modelTrainingProcess = null;
    rmSync(inputDirectory, { recursive: true, force: true });
  });
  child.once("close", (code) => {
    if (modelTrainingProcess !== child) return;
    modelTraining = code === 0
      ? { status: "completed", error: null, startedAt: modelTraining.startedAt, completedAt: new Date().toISOString() }
      : {
          status: "failed",
          error: output.trim() || `Model training exited with code ${code}`,
          startedAt: modelTraining.startedAt,
          completedAt: new Date().toISOString(),
        };
    modelTrainingProcess = null;
    rmSync(inputDirectory, { recursive: true, force: true });
  });
  return true;
}

const server = createServer(async (req, res) => {
  const requestOrigin = req.headers.origin;
  if (req.method === "OPTIONS") return sendJson(res, 204, null, requestOrigin);
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/api/health") {
    return sendJson(res, 200, {
      status: "ok", gatewayTime: new Date().toISOString(), database: databaseStats(), cloud: cloudStatus,
    }, requestOrigin);
  }
  if (req.method === "GET" && url.pathname === "/api/shelly/status") {
    return sendJson(res, 200, {
      connected: Boolean(latestReading) && Date.now() - Date.parse(latestReading.timestamp) < pollInterval * 3,
      lastSeen: latestReading?.timestamp ?? latestStoredReading()?.measured_at ?? null,
      error: lastError,
      device: deviceInfo,
      database: databaseStats(),
    }, requestOrigin);
  }
  if (req.method === "GET" && url.pathname === "/api/readings/latest") {
    return latestReading
      ? sendJson(res, 200, latestReading, requestOrigin)
      : sendJson(res, 503, { error: lastError || "No live device reading is available" }, requestOrigin);
  }
  if (req.method === "GET" && url.pathname === "/api/readings") {
    return sendJson(res, 200, recentPowerHistory(), requestOrigin);
  }
  if (req.method === "GET" && url.pathname === "/api/readings/hourly") {
    return sendJson(res, 200, recentHourlyEnergy(), requestOrigin);
  }
  if (req.method === "GET" && url.pathname === "/api/readings/power") {
    return sendJson(res, 200, recentPowerSamples(), requestOrigin);
  }
  if (req.method === "GET" && url.pathname === "/api/readings/hourly-power") {
    return sendJson(res, 200, recentHourlyPower(), requestOrigin);
  }
  if (req.method === "POST" && url.pathname === "/api/readings/reset") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : "Invalid reset request" }, requestOrigin);
    }
    if (body?.confirmation !== "RESET") {
      return sendJson(res, 400, { error: "Explicit RESET confirmation is required" }, requestOrigin);
    }
    const deletedReadings = clearReadings();
    await clearCloudReadings();
    return sendJson(res, 200, { deletedReadings, database: databaseStats() }, requestOrigin);
  }
  if (req.method === "GET" && url.pathname === "/api/consumption") {
    return sendJson(res, 200, consumptionSummary(url.searchParams.get("period") || "daily", {
      date: url.searchParams.get("date"),
      from: url.searchParams.get("from"),
      to: url.searchParams.get("to"),
    }), requestOrigin);
  }
  if (req.method === "GET" && url.pathname === "/api/export/readings.csv") {
    res.writeHead(200, {
      ...headers("text/csv; charset=utf-8", requestOrigin),
      "content-disposition": `attachment; filename="shelly-hourly-readings-${new Date().toISOString().slice(0, 10)}.csv"`,
    });
    res.write(`${hourlyCsvColumns.join(",")}\n`);
    for (const row of allHourlyReadings()) {
      res.write(`${hourlyCsvColumns.map((column) => csvValue(row[column])).join(",")}\n`);
    }
    return res.end();
  }
  if (req.method === "GET" && url.pathname === "/api/model-results") {
    const mode = url.searchParams.get("mode");
    const resultsPath = mode === "exploratory-50"
      ? exploratoryResultsPath
      : mode === "exploratory-gap-aware"
        ? gapAwareResultsPath
        : mode === "outlook"
          ? outlookPath
          : mode === "forecast-history"
            ? forecastHistoryPath
            : modelResultsPath;
    if (!existsSync(resultsPath)) {
      return sendJson(res, 404, {
        error: mode === "outlook" || mode === "forecast-history"
          ? outlookStatus.error || "The forecast is not ready yet"
          : "Verified model results are not available",
      }, requestOrigin);
    }
    res.writeHead(200, headers("application/json; charset=utf-8", requestOrigin));
    return createReadStream(resultsPath).pipe(res);
  }
  if (url.pathname === "/api/model-results/train") {
    const originAllowed = requestOrigin
      && !allowedOrigins.includes("*")
      && allowedOrigins.includes(requestOrigin);
    if (!originAllowed) return sendJson(res, 403, { error: "A configured app origin is required to train models" }, requestOrigin);
    if (req.method === "GET") return sendJson(res, 200, modelTraining, requestOrigin);
    if (req.method === "POST") {
      if (modelTraining.status === "running") return sendJson(res, 409, modelTraining, requestOrigin);
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendJson(res, 400, {
          error: error instanceof Error ? error.message : "Invalid model training request",
        }, requestOrigin);
      }
      const mode = body?.mode || "strict";
      if (!["strict", "exploratory-50", "exploratory-gap-aware"].includes(mode)) {
        return sendJson(res, 400, { error: "Unsupported model training mode" }, requestOrigin);
      }
      try {
        startModelTraining(mode);
        return sendJson(res, 202, modelTraining, requestOrigin);
      } catch (error) {
        return sendJson(res, 500, {
          error: error instanceof Error ? error.message : "Unable to start model training",
        }, requestOrigin);
      }
    }
  }
  return sendJson(res, 404, { error: "Not found" }, requestOrigin);
});

server.listen(port, () => {
  console.log(`Shelly gateway listening on http://localhost:${port}`);
  void pollShelly();
  setInterval(pollShelly, pollInterval);
  startCloudSync({
    modelFiles: {
      strict: modelResultsPath,
      "exploratory-50": exploratoryResultsPath,
      "exploratory-gap-aware": gapAwareResultsPath,
      outlook: outlookPath,
      "forecast-history": forecastHistoryPath,
    },
  });
  refreshOutlook();
  setInterval(refreshOutlook, OUTLOOK_CHECK_MS);
});

function shutdown() {
  modelTrainingProcess?.kill();
  server.close(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
