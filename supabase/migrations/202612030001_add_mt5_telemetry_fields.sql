-- Add read-only MT5 telemetry fields to the user's FBS connection.
alter table public.broker_connections
  add column if not exists account_login text,
  add column if not exists broker_server text,
  add column if not exists broker_company text,
  add column if not exists account_equity numeric,
  add column if not exists open_positions integer not null default 0,
  add column if not exists terminal_connected boolean not null default false;

create unique index if not exists broker_connections_user_broker_platform_uidx
  on public.broker_connections (user_id, broker, platform);

comment on column public.broker_connections.account_login is 'Broker account login identifier; never a password.';
comment on column public.broker_connections.account_equity is 'Latest broker-reported account equity in account_currency.';
comment on column public.broker_connections.terminal_connected is 'Latest MT5 terminal broker-connection flag.';
