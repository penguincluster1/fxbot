create table if not exists public.trade_execution_observations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  broker text not null default 'FBS' check (broker = 'FBS'),
  platform text not null default 'MT5' check (platform = 'MT5'),
  broker_server text not null default 'FBS-Demo' check (broker_server = 'FBS-Demo'),
  account_login text not null,
  deal_ticket numeric(20,0) not null,
  order_ticket numeric(20,0),
  symbol text not null check (symbol ~ '^[A-Z0-9._-]{3,32}$'),
  deal_type text not null check (deal_type in ('buy','sell')),
  entry_type text not null check (entry_type in ('in','out','inout','out_by','unknown')),
  volume numeric not null check (volume > 0),
  price numeric not null check (price > 0),
  profit numeric not null default 0,
  commission numeric not null default 0,
  swap numeric not null default 0,
  fee numeric not null default 0,
  account_currency text not null check (account_currency ~ '^[A-Z]{3}$'),
  deal_time timestamptz not null,
  observed_at timestamptz not null default now(),
  unique (user_id, deal_ticket)
);
alter table public.trade_execution_observations enable row level security;
revoke all on public.trade_execution_observations from anon;
grant select on public.trade_execution_observations to authenticated;
grant all on public.trade_execution_observations to service_role;
drop policy if exists "Users read own demo execution observations" on public.trade_execution_observations;
create policy "Users read own demo execution observations"
on public.trade_execution_observations for select to authenticated
using ((select auth.uid()) = user_id);
create index if not exists trade_execution_observations_user_symbol_time_idx
on public.trade_execution_observations(user_id, symbol, deal_time desc);
