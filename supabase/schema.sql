-- Run once in Supabase: Dashboard > SQL Editor > New query > paste > Run.
-- The website reads these tables with the public (anon) key: read-only.
-- Only the home gateway writes, using the secret service_role key (bypasses RLS).

-- Latest live reading pushed by the gateway every poll (a single row).
create table if not exists public.live_reading (
  id smallint primary key default 1 check (id = 1),
  reading jsonb,
  device jsonb,
  last_error text,
  updated_at timestamptz not null default now()
);

-- One row per UTC hour, aggregated from the gateway's local SQLite readings.
create table if not exists public.hourly_readings (
  hour_start timestamptz primary key,
  phase_a_power_w double precision,
  total_power_w double precision,
  avg_power_w double precision,
  peak_power_w double precision,
  phase_a_voltage_v double precision,
  phase_a_current_a double precision,
  phase_a_pf double precision,
  frequency_hz double precision,
  device_energy_wh double precision,
  interval_energy_kwh double precision not null,
  interval_seconds double precision not null,
  samples integer not null,
  flagged_samples integer not null default 0,
  updated_at timestamptz not null default now()
);

-- Forecast results files (data/model-results*.json), keyed by training mode.
create table if not exists public.model_results (
  mode text primary key,
  results jsonb not null,
  updated_at timestamptz not null default now()
);

-- Explicit Data API access (needed when "Grant API access to new tables
-- automatically" was left unchecked when the project was created).
grant usage on schema public to anon, authenticated, service_role;
grant select on public.live_reading, public.hourly_readings, public.model_results to anon, authenticated;
grant select, insert, update, delete on public.live_reading, public.hourly_readings, public.model_results to service_role;

alter table public.live_reading enable row level security;
alter table public.hourly_readings enable row level security;
alter table public.model_results enable row level security;

drop policy if exists "Public read" on public.live_reading;
drop policy if exists "Public read" on public.hourly_readings;
drop policy if exists "Public read" on public.model_results;
create policy "Public read" on public.live_reading for select to anon, authenticated using (true);
create policy "Public read" on public.hourly_readings for select to anon, authenticated using (true);
create policy "Public read" on public.model_results for select to anon, authenticated using (true);
