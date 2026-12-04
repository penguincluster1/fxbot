-- Store completed MT5 candles for future strategy research and backtesting.
create table if not exists public.market_candles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  symbol text not null,
  timeframe text not null check (timeframe in ('M5')),
  candle_open timestamptz not null,
  open numeric(20,10) not null check (open > 0),
  high numeric(20,10) not null check (high > 0),
  low numeric(20,10) not null check (low > 0),
  close numeric(20,10) not null check (close > 0),
  tick_volume bigint not null check (tick_volume >= 0),
  spread_points integer not null check (spread_points >= 0),
  captured_at timestamptz not null default now(),
  unique (user_id, symbol, timeframe, candle_open),
  check (high >= greatest(open, close, low)),
  check (low <= least(open, close, high))
);

create index if not exists market_candles_user_symbol_time_idx
  on public.market_candles(user_id, symbol, timeframe, candle_open desc);

alter table public.market_candles enable row level security;
create policy "Users read their own market candles"
  on public.market_candles for select to authenticated
  using ((select auth.uid()) = user_id);

revoke all on public.market_candles from anon;
grant select on public.market_candles to authenticated;
grant all on public.market_candles to service_role;

comment on table public.market_candles is
  'Read-only closed M5 candles collected from the FBS demo MT5 terminal for strategy research.';
