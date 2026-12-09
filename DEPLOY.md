# Deploying EnerTrack (Vercel + Supabase)

The website goes on Vercel (free) and reads its data from Supabase (free). The
gateway on the home laptop keeps recording from the Shelly and copies the data to
Supabase. The site then opens on any Wi-Fi or mobile data.

```
Shelly ──► gateway (home laptop) ──push──► Supabase ◄──read── website on Vercel
```

- The laptop must stay on and running `npm run gateway` for **new** readings.
  If it is off, the site still shows everything recorded so far; the live
  status shows "stale".
- The hosted site is read-only. **Reset readings** and **Run Exploratory
  Forecast** only work on the laptop at `http://localhost:8443`. New forecast
  results upload to Supabase automatically within a minute.

## 1. Create the Supabase database (once)

1. Sign up at https://supabase.com and create a **New project** (any name,
   region **Southeast Asia (Singapore)**, any database password).
2. Open **SQL Editor > New query**, paste all of `supabase/schema.sql`, click **Run**.
3. Open **Project Settings > API Keys** (or **Data API**) and note:
   - **Project URL**, e.g. `https://abcd1234.supabase.co`
   - **Publishable key** (`sb_publishable_...`), or the legacy **anon** key: public, read-only
   - **Secret key** (`sb_secret_...`), or the legacy **service_role** key: private; it can write

## 2. Connect the gateway (laptop)

1. In `.env.local`, fill in:
   ```
   SUPABASE_URL=https://abcd1234.supabase.co
   SUPABASE_SERVICE_ROLE_KEY=sb_secret_...
   ```
   Never put the secret key in a `VITE_` variable or in Vercel.
2. Restart the gateway: press `Ctrl+C` in its terminal, then run `npm run gateway`.
   You should see `[cloud] Uploaded N hourly totals to Supabase`.
3. To check the sync, open http://localhost:3001/api/health and look at `cloud`:
   `lastLivePush` should update every few seconds and `error` should be `null`.

## 3. Deploy the website to Vercel

Using the Vercel CLI from this folder (no GitHub needed):

```powershell
npx vercel login
npx vercel link          # create a new project when asked; accept the detected Vite settings
npx vercel env add VITE_SUPABASE_URL production        # paste the Project URL
npx vercel env add VITE_SUPABASE_ANON_KEY production   # paste the publishable/anon key
npx vercel env add VITE_DATA_MODE production           # type: live
npx vercel --prod
```

The last command prints the permanent link, e.g. `https://enertrack.vercel.app`.
`.vercelignore` keeps `.env.local`, the SQLite database, PDFs and `ml/` from being uploaded.

To publish later code changes, run `npx vercel --prod` again. If you change a
Vercel environment variable, redeploy too, because the values are built into the site.

## Keeping it working

- Keep the laptop plugged in and stop it from sleeping (Settings > System >
  Power > Screen and sleep > "Never" when plugged in), and keep `npm run gateway` running.
- Supabase pauses free projects after 7 days without activity. The gateway's
  pushes count as activity, so it stays awake while the gateway runs.
- Supabase holds only one row per hour plus the latest reading, far below the
  free 500 MB limit. The full 5-second readings stay in `data/energy-single-phase.sqlite`.
