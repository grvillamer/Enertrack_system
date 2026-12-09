const baseUrl = (process.env.SHELLY_GATEWAY_URL || "http://localhost:3001").replace(/\/$/, "");

async function request(path) {
  const response = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(5000) });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`${path}: ${body?.error || `HTTP ${response.status}`}`);
  return body;
}

function finite(value, name) {
  if (!Number.isFinite(value)) throw new Error(`${name} is missing or not numeric`);
}

try {
  const [health, status, reading] = await Promise.all([
    request("/api/health"),
    request("/api/shelly/status"),
    request("/api/readings/latest"),
  ]);
  if (health.status !== "ok") throw new Error("Gateway health check failed");
  if (!status.connected) throw new Error(`Shelly is not connected: ${status.error || "unknown reason"}`);
  finite(reading.totalPowerW, "totalPowerW");
  const phase = reading.phases?.a;
  finite(phase?.voltageV, "single-phase voltage");
  finite(phase?.currentA, "single-phase current");
  finite(phase?.activePowerW, "single-phase active power");
  const phaseTotal = phase.activePowerW;
  const tolerance = Math.max(50, Math.abs(reading.totalPowerW) * 0.05);
  if (Math.abs(phaseTotal - reading.totalPowerW) > tolerance) {
    throw new Error(`Single-phase power (${phaseTotal} W) does not match recorded total (${reading.totalPowerW} W)`);
  }
  console.log("PASS: gateway, database, live device, and the single-phase reading are valid.");
  console.log(`Latest reading: ${reading.timestamp}; ${reading.totalPowerW.toFixed(2)} W`);
  console.log(`Stored readings: ${health.database.readingCount}; recorded energy: ${(health.database.recordedKwh || 0).toFixed(4)} kWh`);
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
