-- Forward-only entry feedback. No fabricated fills and no change to risk/RPCs.
create view public.fxbot_entry_learning_observations with (security_invoker=true) as
with observations as (
  select r.user_id,r.candle_open,r.features->>'entry_side' as side,
    r.features->>'entry_arm' as arm,r.order_id,
    (r.features->'entry_comparison'='true'::jsonb) is true as comparison_eligible,
    case when r.outcome='no_signal' and r.reason='entry_variant_wait' then 'wait'
      when r.outcome='blocked' and r.order_id is null and r.reason<>'queue_unavailable' then 'blocked'
      when p.trade_status='closed' and p.position_identifier is not null and p.net_realized_pnl is not null then 'closed'
      when p.order_status in ('cancelled','rejected') and p.position_identifier is null then 'no_fill'
      else 'unresolved' end as observation_status,
    p.net_realized_pnl as actual_net_usd,
    case when jsonb_typeof(r.features->'estimated_risk_usd')='number'
      then (r.features->>'estimated_risk_usd')::numeric end as estimated_risk_usd
  from public.fxbot_experiment_reviews r
  left join public.fxbot_experiment_performance p on p.user_id=r.user_id and p.order_id=r.order_id and p.side=r.features->>'entry_side'
  where r.features->>'entry_policy'='entry_feedback_v1'
    and r.features->'entry_opportunity'='true'::jsonb
    and r.features->>'entry_side' in ('buy','sell')
    and r.features->>'entry_arm' in ('breakout','reclaim')
)
select user_id,candle_open,side,arm,order_id,comparison_eligible,observation_status,
  case when observation_status='closed' then actual_net_usd
    when observation_status in ('wait','blocked','no_fill') then 0::numeric end as net_usd,
  case when observation_status='closed' and estimated_risk_usd>0 then actual_net_usd/estimated_risk_usd
    when observation_status in ('wait','blocked','no_fill') then 0::numeric end as net_r
from observations;
revoke all on public.fxbot_entry_learning_observations from public,anon,authenticated;
grant select on public.fxbot_entry_learning_observations to authenticated,service_role;

create view public.fxbot_entry_learning_summary with (security_invoker=true) as
select user_id,side,arm,count(*) as opportunities,
  count(*) filter(where observation_status='closed') as closed_trades,
  count(*) filter(where observation_status='wait') as waits,
  count(*) filter(where observation_status in ('blocked','no_fill')) as blocked_or_no_fill,
  count(*) filter(where net_r is null) as unresolved,
  sum(net_usd) as net_usd,avg(net_r) as mean_r_per_settled_opportunity,
  count(*) filter(where comparison_eligible and observation_status='closed' and net_r is not null) as comparison_closed
from public.fxbot_entry_learning_observations
where candle_open>=now()-interval '90 days'
group by user_id,side,arm;
revoke all on public.fxbot_entry_learning_summary from public,anon,authenticated;
grant select on public.fxbot_entry_learning_summary to authenticated,service_role;

-- Compare arms on paired complete UTC days with no unresolved comparison
-- opportunities. All intentionally skipped/no-fill opportunities score zero
-- (no money was earned); blocked/no-fill are displayed separately.
-- This is an intent-to-use comparison of the deployed risk-gated policies.
create view public.fxbot_entry_learning_evidence with (security_invoker=true) as
with paired as (
  select user_id,side,(candle_open at time zone 'UTC')::date as trading_day,
    count(*) filter(where arm='breakout' and observation_status='closed') as baseline_closed,
    count(*) filter(where arm='reclaim' and observation_status='closed') as reclaim_closed,
    avg(net_r) filter(where arm='breakout') as baseline_mean,
    avg(net_r) filter(where arm='reclaim') as reclaim_mean
  from public.fxbot_entry_learning_observations
  where comparison_eligible and candle_open>=now()-interval '90 days'
    and candle_open<(date_trunc('day',now() at time zone 'UTC') at time zone 'UTC')
  group by user_id,side,(candle_open at time zone 'UTC')::date
  having count(*) filter(where net_r is null)=0
    and count(*) filter(where arm='breakout')>0 and count(*) filter(where arm='reclaim')>0
)
select user_id,side,count(*) as paired_days,sum(baseline_closed) as baseline_closed,
  sum(reclaim_closed) as reclaim_closed,avg(baseline_mean) as baseline_mean_r,
  avg(reclaim_mean) as reclaim_mean_r,avg(reclaim_mean-baseline_mean) as mean_delta_r,
  stddev_samp(reclaim_mean-baseline_mean) as sd_delta_r
from paired group by user_id,side;
revoke all on public.fxbot_entry_learning_evidence from public,anon,authenticated;
grant select on public.fxbot_entry_learning_evidence to authenticated,service_role;
