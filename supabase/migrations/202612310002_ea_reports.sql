alter table public.broker_connections add column ea_version text, add column protection_ready boolean;
create table public.fxbot_stop_events(
 user_id uuid not null references auth.users(id) on delete cascade,
 account_login text not null, ticket text not null, ea_version text not null,
 attempted_at timestamptz not null, side text not null check(side in ('buy','sell')),
 previous_sl numeric not null, requested_sl numeric not null, observed_sl numeric,
 entry_price numeric not null, mark_price numeric not null, take_profit numeric not null,
 retcode integer not null, terminal_error integer not null,
 result text not null check(result in ('verified','unconfirmed','failed')),
 received_at timestamptz not null default now(),
 primary key(user_id,account_login,attempted_at,ticket)
);
alter table public.fxbot_stop_events enable row level security;
revoke all on public.fxbot_stop_events from public,anon,authenticated;
grant select on public.fxbot_stop_events to authenticated;
grant select,insert on public.fxbot_stop_events to service_role;
create policy own_stop_events on public.fxbot_stop_events for select to authenticated using ((select auth.uid())=user_id);
notify pgrst,'reload schema';
