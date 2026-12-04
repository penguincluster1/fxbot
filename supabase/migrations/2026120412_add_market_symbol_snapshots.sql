-- Store the latest read-only MT5 quote and contract specification per user/symbol.
create table if not exists public.market_symbol_snapshots (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  symbol text not null,
  bid numeric(20,10) not null check (bid > 0),
  ask numeric(20,10) not null check (ask > 0 and ask >= bid),
  quote_time timestamptz not null,
  point_size numeric(20,12) not null check (point_size > 0),
  digits integer not null check (digits between 0 and 10),
  spread_points numeric(20,6) not null check (spread_points >= 0),
  tick_size numeric(20,12),
  tick_value numeric(20,8),
  contract_size numeric(20,8),
  volume_min numeric(20,8),
  volume_max numeric(20,8),
  volume_step numeric(20,8),
  stops_level_points integer,
  trade_mode integer,
  margin_required numeric(20,8),
  specifications jsonb not null default '{}'::jsonb,
  captured_at timestamptz not null default now(),
  unique (user_id, symbol)
);

create index if not exists market_symbol_snapshots_user_captured_idx
  on public.market_symbol_snapshots(user_id, captured_at desc);

alter table public.market_symbol_snapshots enable row level security;
create policy "Users read their own market snapshots"
  on public.market_symbol_snapshots for select to authenticated
  using ((select auth.uid()) = user_id);

revoke all on public.market_symbol_snapshots from anon;
grant select on public.market_symbol_snapshots to authenticated;
grant all on public.market_symbol_snapshots to service_role;

comment on table public.market_symbol_snapshots is
  'Latest MT5 read-only quote and broker contract metadata; no order execution.';
