# Shelly Pro 3EM connection

The app uses a local gateway so the Shelly password is never sent to the browser.

## 1. Prepare the device

1. Have the mains wiring and CT orientation verified by a qualified electrician.
2. Connect the Shelly Pro 3EM to the same LAN as the gateway computer.
3. Update its firmware and reserve its IP address in the router.
4. Confirm `http://192.168.1.55/rpc/EM.GetStatus?id=0` returns the Phase A monophase reading.

## 2. Configure this project

Copy `.env.example` to `.env.local`, then edit:

```env
VITE_DATA_MODE=live
VITE_SHELLY_GATEWAY_URL=http://localhost:3001
SHELLY_HOST=192.168.1.55
SHELLY_USERNAME=admin
SHELLY_PASSWORD=your-device-password
GATEWAY_ALLOWED_ORIGIN=http://localhost:8443
```

For multiple app addresses, separate allowed origins with commas (for example,
`http://localhost:8443,http://192.168.1.6:8443`). Restart the gateway after changing this setting.
Do not commit `.env.local` and do not prefix the password with `VITE_`.

## 3. Run the gateway

On a computer connected to the Shelly's LAN:

```sh
pnpm gateway
```

Check:

```text
http://localhost:3001/api/health
http://localhost:3001/api/shelly/status
http://localhost:3001/api/readings/latest
http://localhost:3001/api/readings/power
http://localhost:3001/api/readings/hourly
http://localhost:3001/api/consumption?period=daily
```

Readings are stored in `data/energy-single-phase.sqlite`. The separate database prevents
earlier multi-channel test records from affecting official monophase summaries. It uses write-ahead logging
and survives gateway or computer restarts. The gateway stores raw readings at its polling interval
(5 seconds by default) so live monitoring and energy integration remain responsive.

## 4. Verify the physical device

After the gateway reports connected, run:

```sh
pnpm verify:shelly
```

This checks the gateway, database, Phase A values, and agreement between the
single-phase value and recorded total. A qualified person must still verify the
wiring and compare readings with the Shelly web interface.

## 5. Export the dataset

Use **Export CSV** in the Consumption tab or download:

```text
http://localhost:3001/api/export/readings.csv
```

The **Export CSV** download groups those stored readings into one row per recorded hour. Power is
time-weighted by each sample's interval, interval energy and seconds are summed, and the `samples`
column shows how many raw readings contributed. Hours without readings are omitted rather than
filled with invented data. The CSV includes `measured_at`, `interval_energy_kwh`, `interval_seconds`, and `quality`,
which provide the values and observed coverage used by the forecasting modes.

The supplied defense copy is archived at
`data/shelly-hourly-readings-2026-11-05.csv`. It is preserved unchanged as a source-data backup.
Its gaps mean it is not valid for the strict Chapter 3 protocol unless the original measurements
are recovered. The exploratory modes can process this archived file using their stated eligibility
rules; they do not fill in missing measurements.

The Shelly app export is separately archived, unchanged, at
`data/shelly-app-export-2026-10-16.csv`. Its Phase A section contains 24 hourly Wh values for
October 16 only. This can document the first day/lookback, but it does not provide the later
training, validation, or test hours and is not automatically merged into gateway readings.

The daily Shelly app export is archived unchanged at
`data/shelly-app-daily-export-2026-10-07-to-2026-11-05.csv`. Its Phase A section has daily Wh
totals for the study dates October 16–November 4 (plus November 5), including daily totals in
the Chapter 3 test dates. Daily totals cannot replace one-hour readings or be divided into
invented hourly values; using them would require a separately approved daily forecasting protocol.

The Live Monitor chart plots hourly average power over the last 24 hours. Each point is the average
of recorded power samples in that hour; the current-hour average updates as new readings arrive.
The chart shows 24 hourly points, with gaps left blank when no readings were recorded. Simulation
mode also displays 24 hourly points and updates the current-hour average. Hourly consumption buckets use the gateway computer's local time;
model prediction labels and test-period dates are displayed in Philippine time. The hourly energy endpoint
remains available for hourly summaries. In the Consumption tab, **Reset readings** asks for
confirmation before deleting stored readings. This clears the database-backed summaries and
future CSV exports, but does not delete CSV files that were already downloaded.

## 6. Run the strict Chapter 3 model protocol

Install the model dependencies once using Python 3.11 or 3.12 in a virtual environment. In
Windows PowerShell:

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r ml\requirements.txt
```

The gateway automatically uses `.venv` when present; otherwise it runs `python` from its PATH.
Set `MODEL_PYTHON` in the gateway environment if Python is installed at a different location.
The strict command-line protocol remains available:

```sh
python ml/train_models.py --input shelly-readings-YYYY-MM-DD.csv --mode strict
```

It requires the fixed Chapter 3 study window: **480 consecutive hourly energy readings**
from 2026-10-16 00:00 through 2026-11-05 00:00 Philippine time. The target is interval energy
in kWh, predicted one hour ahead from the preceding 24 hours. Days 2–14 provide 312 candidate
training targets, Days 15–17 provide 72 validation targets, and Days 18–20 provide 72 final test
targets. Final model fitting uses Days 2–17; the final test set is evaluated once against LSTM,
XGBoost, persistence, and same-hour-previous-day baselines. Test MAE is the primary ranking
metric; RMSE and MAPE are complementary. LSTM metrics are reported as mean ± sample standard
deviation across five seeds.

Training stops with a diagnostic if any required hour is missing, flagged, duplicated, invalid,
or has negative energy. Missing/flagged readings are not filled or treated as zero. The gateway
will retain the previous results file on a failed run, but the app intentionally rejects saved
results that do not carry the Chapter 3 protocol marker.

The command-line alternative is:

```sh
python ml/train_models.py --input shelly-readings-YYYY-MM-DD.csv
```

The input CSV must contain `measured_at`, `interval_energy_kwh`, and `quality` columns. Resolve
data gaps at the source or document a valid correction before rerunning; do not fabricate
measurements to satisfy the fixed study window.

## 7. Run the separate exploratory forecast

When complete valid hourly readings are unavailable, the Forecast tab offers **Run Exploratory
Forecast**. This mode is a clearly identified deviation from the strict Chapter 3 protocol. An
hour qualifies only if it has at least 1,800 recorded seconds (30 minutes) and nonnegative
measured kWh. Each model window requires 24 consecutive eligible input hours and an eligible
target hour. The fixed chronological train, validation, and test date ranges are retained; windows
that include missing or short-coverage hours are excluded. There is no gap filling, zero
substitution, or extrapolation of partial-hour energy to 60 minutes.

The reported actuals and metrics are compared against the energy recorded during each partial
hour. They can undercount full-hour consumption and must not be presented as complete-hour
consumption or as strict Chapter 3 results. Get adviser approval and disclose this protocol
deviation before using the results in the thesis. A new exploratory run writes only to
`data/model-results-exploratory-50.json`; it does not replace the strict or legacy
`data/model-results.json`.

The gateway exports the stored hourly readings, including `interval_seconds`, for this run. A
command-line run can also be started explicitly:

```sh
python ml/train_models.py --input shelly-readings-YYYY-MM-DD.csv --mode exploratory-50 --output data/model-results-exploratory-50.json
```

The input CSV must include `measured_at`, `interval_energy_kwh`, and `interval_seconds`. Results
are saved only if at least one valid lookback-and-target window exists in each chronological
split. For the archived 2026-11-05 hourly export, the coverage rule yields 57 training, 72
validation, and 61 test targets. In that snapshot, 376 of the 480 hours met the coverage rule.
A new run may produce different counts as readings change.

The `exploratory-50` rule is specifically based on coverage, not only on whether a timestamp
exists: a row needs at least 1,800 recorded seconds and finite, nonnegative energy. Its quality
flag is ignored. Every example also requires all 24 lag rows and its target row to pass that
coverage rule.

For an alternate missing-hour-aware run, use `exploratory-gap-aware`. It reindexes the fixed 480
hourly slots, ignores the quality flag, and excludes missing slots, invalid or negative energy,
and any present slot immediately following a missing slot. It then uses an example only when all
24 lags and its target are usable. The script prints the usable training, validation, and test
example counts before fitting. With the archived hourly export, the expected counts are 252, 72,
and 61. This rule does not impose a minimum `interval_seconds` threshold; partial-hour energy
may therefore still undercount consumption. It uses the same model configurations and
hyperparameters as the existing exploratory mode, and saves separately to
`data/model-results-gap-aware.json` by default.

```sh
python ml/train_models.py --input shelly-readings-YYYY-MM-DD.csv --mode exploratory-gap-aware
```

Training and testing can also be run as separate terminal steps. `train.py` tunes and fits
the models on the training/validation partitions, prints the training-partition metrics table,
and saves model artifacts without calculating test metrics. Training metrics are in-sample
because those targets were used when fitting the final models; they are not held-out performance.
`test.py` loads those saved artifacts, evaluates the held-out test partition without retraining,
prints the test metrics table, and writes the prediction JSON. Both commands must use the same
hourly CSV; the test script verifies this with a file hash.

```powershell
python ml\train.py --input data\shelly-hourly-readings-2026-11-05.csv
python ml\test.py --input data\shelly-hourly-readings-2026-11-05.csv
```

By default, the trained models are saved in `data/gap-aware-models/`, and test results are
written to `data/model-results-gap-aware.json`. Choose a new `--artifacts` directory for another
training run rather than overwriting an existing model bundle. The separate scripts use the
same exploratory gap-aware protocol and retain its partial-hour-consumption caveat.

## 8. Automatic startup

On Linux or Raspberry Pi OS, after `.env.local` and live verification are complete:

```sh
pnpm install:service
```

This installs and starts `shelly-energy-gateway.service` with automatic restart.
Inspect it with:

```sh
systemctl status shelly-energy-gateway.service
journalctl -u shelly-energy-gateway.service -f
```

The Vite app is already managed by Figma Make and must not be started a second time.

## Remote or HTTPS previews

A hosted HTTPS preview normally cannot reach a private `192.168.x.x` device, and it
may block an HTTP gateway as mixed content. For deployment, run the app and gateway
on the same LAN, or expose only the gateway through a private VPN/HTTPS reverse
proxy. Never port-forward the Shelly itself to the public internet.
