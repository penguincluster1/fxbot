-- Read-only feedback from broker-reconciled closed experiments.
-- Historical baseline trades are displayed but not used as randomized controls.
create view public.fxbot_learning_observations with (security_invoker=true) as
select p.user_id,p.order_id,p.position_identifier,p.side,p.closed_at,
  r.features->>'session' as session,
  case when r.features->>'learning_policy'='exit_feedback_v1'
       and r.features->>'learning_arm'='short_target' then 'short_target' else 'baseline' end as arm,
  case when r.features->>'learning_policy'='exit_feedback_v1'
       and r.features->>'learning_arm' in ('baseline','short_target') then 'adaptive_v1' else 'historical_baseline' end as cohort,
  (r.features->>'learning_policy'='exit_feedback_v1' and r.features->'learning_comparison'='true'::jsonb) is true as comparison_eligible,
  p.net_realized_pnl as net_usd,
  case when jsonb_typeof(r.features->'estimated_risk_usd')='number' then (r.features->>'estimated_risk_usd')::numeric end as estimated_entry_risk_usd,
  case when jsonb_typeof(r.features->'estimated_risk_usd')='number' then
    p.net_realized_pnl/nullif((r.features->>'estimated_risk_usd')::numeric,0) end as net_r
from public.fxbot_experiment_performance p
join public.fxbot_experiment_reviews r on r.user_id=p.user_id and r.order_id=p.order_id
where p.trade_status='closed' and p.closed_at is not null and p.position_identifier is not null
  and p.net_realized_pnl is not null and r.outcome='queued'
  and p.side in ('buy','sell');
revoke all on public.fxbot_learning_observations from public,anon,authenticated;
grant select on public.fxbot_learning_observations to authenticated,service_role;

-- Recent 200 observations per user, scopes overall and by direction. All
-- reconciled trades stay available in the observation view; comparison uses
-- only contemporaneous forward arms with positive recorded sizing risk.
create view public.fxbot_learning_summary with (security_invoker=true) as
with ranked as (
  select o.*,row_number() over(partition by user_id order by closed_at desc,order_id desc) as seq
  from public.fxbot_learning_observations o
), scoped as (
  select r.*,s.scope from ranked r cross join lateral (values ('all'),(r.side)) s(scope)
  where seq<=200
)
select user_id,scope,arm,count(*) as n,count(*) filter(where net_usd>0) as wins,
  sum(net_usd) as net_usd,avg(net_r) filter(where estimated_entry_risk_usd>0) as avg_r,
  count(*) filter(where cohort='adaptive_v1' and comparison_eligible and estimated_entry_risk_usd>0 and net_r is not null) as comparison_n,
  avg(net_r) filter(where cohort='adaptive_v1' and comparison_eligible and estimated_entry_risk_usd>0) as comparison_mean_r,
  stddev_samp(net_r) filter(where cohort='adaptive_v1' and comparison_eligible and estimated_entry_risk_usd>0) as comparison_sd_r
from scoped group by user_id,scope,arm;
revoke all on public.fxbot_learning_summary from public,anon,authenticated;
grant select on public.fxbot_learning_summary to authenticated,service_role;
