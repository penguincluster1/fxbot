-- Read-only initial-stop feedback. Existing settings, order sizing, risk checks and EA unchanged.
create view public.fxbot_stop_learning_observations with (security_invoker=true) as
with observations as (
  select r.user_id,r.candle_open,r.side,r.features->>'entry_arm' as entry_arm,
    r.features->>'stop_arm' as arm,r.order_id,p.closed_at,
    (r.features->'stop_comparison'='true'::jsonb
      and r.features->'entry_comparison'='false'::jsonb
      and r.features->'learning_comparison'='false'::jsonb
      and r.features->>'learning_phase'='stop_control') is true as comparison_eligible,
    case when r.outcome='blocked' and r.order_id is null and r.reason<>'queue_unavailable' then 'blocked'
      when p.trade_status='closed' and p.position_identifier is not null and p.net_realized_pnl is not null then 'closed'
      when p.order_status in ('cancelled','rejected') and p.position_identifier is null then 'no_fill'
      else 'unresolved' end as observation_status,
    p.net_realized_pnl as actual_net_usd,
    (p.trade_status='closed' and p.estimated_exit_category='at_or_beyond_stop') is true as estimated_stop_hit,
    abs(p.requested_price-p.stop_loss)/0.0001 as actual_stop_pips,
    case when jsonb_typeof(r.features->'estimated_risk_usd')='number'
      then (r.features->>'estimated_risk_usd')::numeric end as estimated_risk_usd,
    case when jsonb_typeof(r.features->'stop_requested_points')='number'
      then (r.features->>'stop_requested_points')::numeric end as requested_points
  from public.fxbot_experiment_reviews r
  left join public.fxbot_experiment_performance p on p.user_id=r.user_id and p.order_id=r.order_id and p.side=r.side
  where r.features->>'stop_policy'='stop_feedback_v1'
    and r.side in ('buy','sell') and r.features->>'stop_arm' in ('tight','baseline','wide')
)
select user_id,candle_open,side,entry_arm,arm,order_id,closed_at,comparison_eligible,observation_status,
  requested_points,actual_stop_pips,estimated_stop_hit,
  case when observation_status='closed' then actual_net_usd
    when observation_status in ('blocked','no_fill') then 0::numeric end as net_usd,
  case when observation_status='closed' and estimated_risk_usd>0 then actual_net_usd/estimated_risk_usd
    when observation_status in ('blocked','no_fill') then 0::numeric end as net_r
from observations;
revoke all on public.fxbot_stop_learning_observations from public,anon,authenticated;
grant select on public.fxbot_stop_learning_observations to authenticated,service_role;

create view public.fxbot_stop_learning_summary with (security_invoker=true) as
with recent as (
  select * from public.fxbot_stop_learning_observations where candle_open>=now()-interval '90 days'
), running as (
  select user_id,side,arm,closed_at,order_id,
    sum(net_r) over(partition by user_id,side,arm order by closed_at,order_id rows unbounded preceding) as cumulative_r
  from recent where observation_status='closed' and net_r is not null
), peaks as (
  select *,greatest(0,max(cumulative_r) over(partition by user_id,side,arm order by closed_at,order_id rows unbounded preceding)) as peak_r
  from running
), dd as (
  select user_id,side,arm,max(peak_r-cumulative_r) as realized_drawdown_r from peaks group by user_id,side,arm
)
select r.user_id,r.side,r.arm,count(*) as opportunities,
  count(*) filter(where observation_status='closed') as closed_trades,
  count(*) filter(where observation_status in ('blocked','no_fill')) as blocked_or_no_fill,
  count(*) filter(where net_r is null) as unresolved,
  count(*) filter(where estimated_stop_hit) as estimated_stop_hits,
  sum(net_usd) as net_usd,avg(net_r) as mean_r_per_settled_opportunity,
  avg(actual_stop_pips) as avg_actual_stop_pips,dd.realized_drawdown_r,
  count(*) filter(where comparison_eligible and observation_status='closed' and net_r is not null) as comparison_closed
from recent r left join dd on dd.user_id=r.user_id and dd.side=r.side and dd.arm=r.arm
group by r.user_id,r.side,r.arm,dd.realized_drawdown_r;
revoke all on public.fxbot_stop_learning_summary from public,anon,authenticated;
grant select on public.fxbot_stop_learning_summary to authenticated,service_role;

-- Pair the baseline with each challenger within the same entry arm and complete
-- UTC day. Unresolved comparison opportunities exclude that stratum. Equal-day
-- weighting limits intraday correlation; daily paired-path drawdown is compared.
create view public.fxbot_stop_learning_evidence with (security_invoker=true) as
with paired as (
  select o.user_id,o.side,o.entry_arm,(o.candle_open at time zone 'UTC')::date as trading_day,c.challenger,
    count(*) filter(where o.arm='baseline' and observation_status='closed') as baseline_closed,
    count(*) filter(where o.arm=c.challenger and observation_status='closed') as challenger_closed,
    avg(net_r) filter(where o.arm='baseline') as baseline_mean,
    avg(net_r) filter(where o.arm=c.challenger) as challenger_mean
  from public.fxbot_stop_learning_observations o cross join (values ('tight'),('wide')) c(challenger)
  where o.comparison_eligible and o.entry_arm in ('breakout','reclaim')
    and o.arm in ('baseline',c.challenger) and o.candle_open>=now()-interval '90 days'
    and o.candle_open<(date_trunc('day',now() at time zone 'UTC') at time zone 'UTC')
  group by o.user_id,o.side,o.entry_arm,(o.candle_open at time zone 'UTC')::date,c.challenger
  having count(*) filter(where net_r is null)=0
    and count(*) filter(where o.arm='baseline')>0 and count(*) filter(where o.arm=c.challenger)>0
), daily as (
  select user_id,side,challenger,trading_day,sum(baseline_closed) as baseline_closed,
    sum(challenger_closed) as challenger_closed,avg(baseline_mean) as baseline_mean,avg(challenger_mean) as challenger_mean
  from paired group by user_id,side,challenger,trading_day
), running as (
  select *,sum(baseline_mean) over(partition by user_id,side,challenger order by trading_day rows unbounded preceding) as cumulative_baseline,
    sum(challenger_mean) over(partition by user_id,side,challenger order by trading_day rows unbounded preceding) as cumulative_challenger
  from daily
), peaks as (
  select *,greatest(0,max(cumulative_baseline) over(partition by user_id,side,challenger order by trading_day rows unbounded preceding)) as peak_baseline,
    greatest(0,max(cumulative_challenger) over(partition by user_id,side,challenger order by trading_day rows unbounded preceding)) as peak_challenger
  from running
)
select user_id,side,challenger,count(*) as paired_days,sum(baseline_closed) as baseline_closed,
  sum(challenger_closed) as challenger_closed,avg(baseline_mean) as baseline_mean_r,
  avg(challenger_mean) as challenger_mean_r,avg(challenger_mean-baseline_mean) as mean_delta_r,
  stddev_samp(challenger_mean-baseline_mean) as sd_delta_r,
  max(peak_baseline-cumulative_baseline) as baseline_max_dd_r,
  max(peak_challenger-cumulative_challenger) as challenger_max_dd_r
from peaks group by user_id,side,challenger;
revoke all on public.fxbot_stop_learning_evidence from public,anon,authenticated;
grant select on public.fxbot_stop_learning_evidence to authenticated,service_role;
