alter table public.trade_execution_observations
  add column if not exists position_identifier numeric(20,0);

create index if not exists trade_execution_observations_position_idx
  on public.trade_execution_observations
  (user_id, account_login, position_identifier, deal_time)
  where position_identifier is not null;

create or replace view public.fxbot_trade_performance
with (security_invoker = true)
as
with grouped as (
  select user_id, broker, platform, broker_server, account_login,
    account_currency, position_identifier, symbol,
    (array_agg(deal_type order by deal_time, deal_ticket)
      filter (where entry_type = 'in'))[1] as side,
    min(deal_time) filter (where entry_type = 'in') as opened_at,
    max(deal_time) filter (where entry_type in ('out','out_by')) as closed_at,
    coalesce(sum(volume) filter (where entry_type = 'in'), 0)::numeric as entry_volume,
    coalesce(sum(volume) filter (where entry_type in ('out','out_by')), 0)::numeric as exit_volume,
    case when coalesce(sum(volume) filter (where entry_type = 'in'),0) > 0
      then (sum(price * volume) filter (where entry_type = 'in')) / (sum(volume) filter (where entry_type = 'in'))
      else null end as average_entry_price,
    case when coalesce(sum(volume) filter (where entry_type in ('out','out_by')),0) > 0
      then (sum(price * volume) filter (where entry_type in ('out','out_by'))) / (sum(volume) filter (where entry_type in ('out','out_by')))
      else null end as average_exit_price,
    coalesce(sum(profit + commission + swap + fee),0)::numeric as net_realized_pnl,
    count(*)::integer as deal_count,
    bool_or(entry_type = 'inout') as has_reversal
  from public.trade_execution_observations
  where position_identifier is not null
  group by user_id, broker, platform, broker_server, account_login, account_currency, position_identifier, symbol
)
select user_id, broker, platform, broker_server, account_login, account_currency,
  position_identifier, symbol, side, opened_at, closed_at, entry_volume, exit_volume,
  average_entry_price, average_exit_price, net_realized_pnl, deal_count,
  case when has_reversal then 'review_required'
    when entry_volume > 0 and exit_volume >= entry_volume - 0.00000001 then 'closed'
    else 'open' end as trade_status
from grouped;

revoke all on public.fxbot_trade_performance from anon;
grant select on public.fxbot_trade_performance to authenticated;
