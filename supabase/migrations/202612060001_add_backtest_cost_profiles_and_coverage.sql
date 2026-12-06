create table if not exists public.backtest_cost_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  symbol text not null check (symbol ~ '^[A-Z0-9._-]{3,32}$'),
  account_currency text not null check (account_currency ~ '^[A-Z]{3}$'),
  point_size numeric not null check (point_size > 0),
  tick_size numeric not null check (tick_size > 0),
  tick_value_account_currency numeric not null check (tick_value_account_currency > 0),
  volume_min numeric not null check (volume_min > 0),
  volume_max numeric not null check (volume_max >= volume_min),
  volume_step numeric not null check (volume_step > 0),
  commission_per_lot_round_turn numeric not null check (commission_per_lot_round_turn >= 0),
  slippage_points_per_side numeric not null check (slippage_points_per_side >= 0),
  swap_long_per_lot_per_24h numeric not null,
  swap_short_per_lot_per_24h numeric not null,
  costs_confirmed boolean not null default false,
  updated_at timestamptz not null default now(),
  unique (user_id, symbol)
);

alter table public.backtest_cost_profiles enable row level security;
revoke all on public.backtest_cost_profiles from anon;
grant select, insert, update, delete on public.backtest_cost_profiles to authenticated;
grant all on public.backtest_cost_profiles to service_role;

drop policy if exists "Users manage own backtest cost profiles" on public.backtest_cost_profiles;
create policy "Users manage own backtest cost profiles"
on public.backtest_cost_profiles for all to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

create or replace view public.market_candle_coverage
with (security_invoker = true)
as
select user_id, symbol, timeframe, count(*)::bigint as candle_count,
       min(candle_open) as oldest_candle, max(candle_open) as newest_candle
from public.market_candles
group by user_id, symbol, timeframe;

grant select on public.market_candle_coverage to authenticated;
