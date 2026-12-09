"""Recompute test metrics and paired-bootstrap MAE differences from the saved results.
Usage: python bootstrap_check.py data/model-results-gap-aware-run2.json
"""
import json, sys, numpy as np
r = json.load(open(sys.argv[1])); p = r["predictions"]
ds = r["dataset"]
print("candidate training:", ds["candidateTrainingRecords"], "| validation:", ds["validationRecords"],
      "| final refit:", ds["finalTrainingRecords"], "| test:", ds["testRecords"])
a = np.array([x["actual"] for x in p])
keys = {"LSTM (mean of 5 fits)": "lstm", "XGBoost": "xgboost", "Persistence": "persistence", "Same hour previous day": "sameHourPreviousDay"}
m = {n: np.array([x[k] for x in p]) for n, k in keys.items()}
print("\nTest metrics from the 61 saved predictions")
for n, v in m.items():
    e = a - v
    print(f"{n:24s} MAE {abs(e).mean():.4f}  RMSE {np.sqrt((e**2).mean()):.4f}  MAPE {100*(abs(e)/a).mean():.2f}")
rng = np.random.default_rng(1)
def boot(x, y, n=10000):
    d = abs(a - x) - abs(a - y)
    b = d[rng.integers(0, len(a), (n, len(a)))].mean(1)
    return d.mean(), np.percentile(b, [2.5, 97.5])
print("\nPaired bootstrap of MAE differences (negative favors first); 10,000 resamples, seed 1")
for f, s in [("LSTM (mean of 5 fits)", "XGBoost"), ("LSTM (mean of 5 fits)", "Persistence"),
             ("LSTM (mean of 5 fits)", "Same hour previous day"), ("XGBoost", "Persistence"),
             ("XGBoost", "Same hour previous day")]:
    d, ci = boot(m[f], m[s]); print(f"{f} - {s}: {d:+.4f}  95% [{ci[0]:+.4f}, {ci[1]:+.4f}]")
