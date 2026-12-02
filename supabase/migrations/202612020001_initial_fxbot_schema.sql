-- FXBot initial data model. Demo-only defaults; no broker credentials are stored here.
create table public.bot_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  mode text not null default 'approval' check (mode in ('manual', 'approval', 'automatic')),
  environment text not null default 'demo' check (environment = 'demo'),
  starting_balance_ngn numeric(18,2) not null default 10000 check (starting_balance_ngn > 0),
  risk_per_trade_pct numeric(6,3) not null default 0.250 check (risk_per_trade_pct > 0 and risk_per_trade_pct <= 1.000),
  daily_loss_limit_pct numeric(6,3) not null default 2.000 check (daily_loss_limit_pct > 0 and daily_loss_limit_pct <= 5.000),
  max_open_positions integer not null default 2 check (max_open_positions between 1 and 5),
  auto_trading_enabled boolean not null default false,
  live_trading_enabled boolean not null default false check (live_trading_enabled = false),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.broker_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  broker text not null default 'FBS',
  platform text not null default 'MT5',
  environment text not null default 'demo' check (environment = 'demo'),
  account_currency text,
  account_balance numeric(18,2),
  connection_status text not null default 'not_connected'
    check (connection_status in ('not_connected', 'connecting', 'connected', 'error')),
  last_heartbeat_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, broker, platform, environment)
);

create table public.strategy_evaluations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  symbol text not null,
  timeframe text not null,
  strategy_key text not null,
  score numeric(6,3),
  sample_trades integer not null default 0 check (sample_trades >= 0),
  metrics jsonb not null default '{}'::jsonb,
  tested_from timestamptz,
  tested_to timestamptz,
  status text not null default 'pending' check (status in ('pending', 'running', 'complete', 'failed')),
  created_at timestamptz not null default now()
);

create table public.trade_signals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  symbol text not null,
  side text not null check (side in ('buy', 'sell')),
  timeframe text not null,
  strategy_key text not null,
  entry_price numeric(20,10),
  stop_loss numeric(20,10) not null,
  take_profit numeric(20,10) not null,
  risk_pct numeric(6,3) not null check (risk_pct > 0 and risk_pct <= 1.000),
  rationale text,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected', 'expired', 'executed', 'cancelled')),
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.trade_orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  signal_id uuid references public.trade_signals(id) on delete set null,
  client_order_id text not null,
  broker_ticket text,
  symbol text not null,
  side text not null check (side in ('buy', 'sell')),
  volume numeric(18,8) not null check (volume > 0),
  order_type text not null default 'market' check (order_type in ('market', 'limit', 'stop')),
  requested_price numeric(20,10),
  stop_loss numeric(20,10) not null,
  take_profit numeric(20,10) not null,
  status text not null default 'queued'
    check (status in ('queued', 'submitted', 'filled', 'partially_filled', 'rejected', 'cancelled', 'failed')),
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, client_order_id)
);

create table public.trade_positions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  broker_ticket text not null,
  symbol text not null,
  side text not null check (side in ('buy', 'sell')),
  volume numeric(18,8) not null check (volume > 0),
  entry_price numeric(20,10) not null,
  current_price numeric(20,10),
  stop_loss numeric(20,10) not null,
  take_profit numeric(20,10) not null,
  unrealized_pnl numeric(18,2),
  status text not null default 'open' check (status in ('open', 'closed')),
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  unique (user_id, broker_ticket)
);

create table public.equity_snapshots (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  balance numeric(18,2) not null,
  equity numeric(18,2) not null,
  margin_used numeric(18,2),
  free_margin numeric(18,2),
  currency text,
  captured_at timestamptz not null default now()
);

create table public.bot_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  severity text not null default 'info' check (severity in ('info', 'warning', 'error', 'critical')),
  event_type text not null,
  message text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index strategy_evaluations_user_created_idx on public.strategy_evaluations(user_id, created_at desc);
create index trade_signals_user_status_created_idx on public.trade_signals(user_id, status, created_at desc);
create index trade_orders_user_created_idx on public.trade_orders(user_id, created_at desc);
create index trade_positions_user_status_idx on public.trade_positions(user_id, status);
create index equity_snapshots_user_captured_idx on public.equity_snapshots(user_id, captured_at desc);
create index bot_events_user_created_idx on public.bot_events(user_id, created_at desc);

-- Every exposed table is protected. The browser can only change the user's settings;
-- trading records are written by trusted backend services, never directly by the browser.
alter table public.bot_settings enable row level security;
alter table public.broker_connections enable row level security;
alter table public.strategy_evaluations enable row level security;
alter table public.trade_signals enable row level security;
alter table public.trade_orders enable row level security;
alter table public.trade_positions enable row level security;
alter table public.equity_snapshots enable row level security;
alter table public.bot_events enable row level security;

create policy "Users read their own bot settings" on public.bot_settings
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users create their own bot settings" on public.bot_settings
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Users update their own bot settings" on public.bot_settings
  for update to authenticated using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "Users read their own broker connections" on public.broker_connections
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users read their own strategy evaluations" on public.strategy_evaluations
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users read their own trade signals" on public.trade_signals
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users read their own trade orders" on public.trade_orders
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users read their own trade positions" on public.trade_positions
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users read their own equity snapshots" on public.equity_snapshots
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users read their own bot events" on public.bot_events
  for select to authenticated using ((select auth.uid()) = user_id);

revoke all on public.bot_settings, public.broker_connections, public.strategy_evaluations,
  public.trade_signals, public.trade_orders, public.trade_positions,
  public.equity_snapshots, public.bot_events from anon;
grant select, insert, update on public.bot_settings to authenticated;
grant select on public.broker_connections, public.strategy_evaluations, public.trade_signals,
  public.trade_orders, public.trade_positions, public.equity_snapshots, public.bot_events to authenticated;
