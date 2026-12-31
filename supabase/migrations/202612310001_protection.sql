create view public.fxbot_cooldowns with (security_invoker=true) as
with ranked as (select user_id,closed_at,net_realized_pnl,
 row_number() over(partition by user_id order by closed_at desc,order_id desc) rn
 from public.fxbot_experiment_performance where trade_status='closed'),
streak as (select user_id,coalesce(min(rn) filter(where net_realized_pnl>=0 or net_realized_pnl is null)-1,count(*)) losses,
 max(closed_at) last_close from ranked where rn<=7 group by user_id)
select user_id,losses,last_close+case when losses>=7 then interval '4 hours' when losses>=5 then interval '2 hours'
 when losses>=3 then interval '30 minutes' else interval '0 minutes' end resume_at from streak;

create view public.fxbot_setup_pauses with (security_invoker=true) as
with daily as (select user_id,side,setup,(closed_at at time zone 'UTC')::date dt,
 count(*) n,avg(net_r) score,max(closed_at) latest from public.fxbot_motion
 where setup is not null and net_r is not null and closed_at>=now()-interval '30 days'
 and closed_at<(date_trunc('day',now() at time zone 'UTC') at time zone 'UTC') group by 1,2,3,4)
select user_id,side,setup,sum(n) trades,count(*) days,max(latest)+interval '48 hours' resume_at
 from daily group by 1,2,3 having sum(n)>=20 and count(*)>=5 and avg(score)+2.6*stddev_samp(score)/sqrt(count(*))< -0.05;
revoke all on public.fxbot_cooldowns,public.fxbot_setup_pauses from public,anon;
grant select on public.fxbot_cooldowns,public.fxbot_setup_pauses to authenticated,service_role;
create or replace function public.create_fxbot_experiment_order(
  p_user_id uuid,p_account_login text,p_candle_open timestamptz,p_side text,
  p_stop_points numeric,p_target_points numeric,p_features jsonb
) returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare
  v_selective boolean;
  v_shadow boolean;
  v_existing integer;
  v_same integer;
  v_settings public.bot_settings%rowtype;
  v_broker public.broker_connections%rowtype;
  v_quote public.market_symbol_snapshots%rowtype;
  v_cost public.backtest_cost_profiles%rowtype;
  v_baseline numeric;
  v_allocation numeric;
  v_budget numeric;
  v_entry numeric;
  v_stop_distance numeric;
  v_target_distance numeric;
  v_stop numeric;
  v_target numeric;
  v_per_lot numeric;
  v_allowed_volume numeric;
  v_volume numeric;
  v_signal uuid;
  v_order uuid;
  v_client text;
  v_candle timestamptz;
  v_capacity record;
  v_existing_risk numeric;
  v_margin_budget numeric;
  v_portfolio_budget numeric;
begin
  if p_user_id is null or coalesce(p_account_login,'') !~ '^[0-9]{4,20}$'
    or p_candle_open is null or p_side is null or p_side not in ('buy','sell')
    or p_stop_points is null or p_target_points is null
    or p_stop_points<1 or p_stop_points>200 or p_target_points<1 or p_target_points>300
    or p_features is null or jsonb_typeof(p_features)<>'object' then
    return jsonb_build_object('queued',false,'reason','invalid_experiment_candidate'); end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text,0));
  select * into v_settings from public.bot_settings where user_id=p_user_id for update;
  if not found or v_settings.mode<>'automatic' or not v_settings.experimental_demo_enabled
    or v_settings.environment<>'demo' or v_settings.live_trading_enabled
    then return jsonb_build_object('queued',false,'reason','experiment_not_armed'); end if;
  if extract(isodow from now() at time zone 'UTC')>5 or extract(hour from now() at time zone 'UTC')>=21
    then return jsonb_build_object('queued',false,'reason','outside_experiment_session'); end if;
  select * into v_broker from public.broker_connections where user_id=p_user_id and broker='FBS' and platform='MT5'
    and environment='demo' and broker_server='FBS-Demo' and account_login=p_account_login and account_currency='USD'
    and connection_status='connected' and terminal_connected=true and last_heartbeat_at>now()-interval '45 seconds'
    and account_equity>0 order by updated_at desc limit 1;
  if not found then return jsonb_build_object('queued',false,'reason','verified_fbs_demo_account_required'); end if;
  select * into v_capacity from public.fxbot_experiment_capacity(p_user_id,p_account_login);
  if not found or v_capacity.reason is not null
    then return jsonb_build_object('queued',false,'reason',coalesce(v_capacity.reason,'portfolio_capacity_unavailable')); end if;
  if exists(select 1 from public.trade_orders where user_id=p_user_id and
    (status in ('queued','claimed','submitted') or (status='failed' and error_message ilike '%reconciliation%')))
    then return jsonb_build_object('queued',false,'reason','unresolved_order_requires_reconciliation'); end if;
  if exists(select 1 from public.fxbot_experiment_reviews where user_id=p_user_id and candle_open=p_candle_open)
    then return jsonb_build_object('queued',false,'reason','candle_already_reviewed'); end if;
  select max(candle_open) into v_candle from public.market_candles where user_id=p_user_id and symbol='EURUSD' and timeframe='M5'
    and candle_open<=now()-interval '5 minutes' and candle_open>now()-interval '7 minutes';
  if v_candle is distinct from p_candle_open then return jsonb_build_object('queued',false,'reason','completed_candle_stale'); end if;

  v_allocation:=v_broker.account_equity;
  select equity into v_baseline from public.equity_snapshots where user_id=p_user_id and captured_at>=date_trunc('day',now())
    order by captured_at asc limit 1;
  if v_baseline is null or v_baseline<=0 or v_allocation<=0 then
    return jsonb_build_object('queued',false,'reason','daily_equity_baseline_unavailable'); end if;
  v_portfolio_budget:=least(v_allocation*v_settings.risk_per_trade_pct/100*v_capacity.position_limit,
    v_allocation*v_settings.daily_loss_limit_pct/100-greatest(0,v_baseline-v_broker.account_equity));
  if v_portfolio_budget<=0 then return jsonb_build_object('queued',false,'reason','daily_loss_limit_reached'); end if;
  v_margin_budget:=v_allocation-v_capacity.used_margin;
  if v_margin_budget<=0 then return jsonb_build_object('queued',false,'reason','portfolio_margin_budget_exhausted'); end if;

  select * into v_quote from public.market_symbol_snapshots where user_id=p_user_id and symbol='EURUSD'
    and captured_at>now()-interval '5 seconds' and captured_at<=now()+interval '1 second'
    and quote_time>now()-interval '15 seconds' and quote_time<=now()+interval '1 second'
    and trade_mode=4 and bid>0 and ask>=bid and spread_points between 0 and 20
    and point_size>0 and tick_size>0 and tick_value>0 and volume_min>0 and volume_step>0 and volume_max>=volume_min
    and margin_required>0 order by captured_at desc limit 1;
  if not found then return jsonb_build_object('queued',false,'reason','awaiting_fresh_quote'); end if;
  select * into v_cost from public.backtest_cost_profiles where user_id=p_user_id and symbol='EURUSD' and costs_confirmed=true
    and account_currency='USD' and commission_per_lot_round_turn>=0 and slippage_points_per_side>=0;
  if not found then return jsonb_build_object('queued',false,'reason','confirmed_cost_profile_required'); end if;
  -- The exposure snapshot already includes ten points of adverse stop execution;
  -- reserve spread, additional configured exit slippage and commission as well.
  v_existing_risk:=v_capacity.stop_risk+v_capacity.open_volume*
    ((v_quote.spread_points+greatest(0,v_cost.slippage_points_per_side-10))*v_quote.point_size/v_quote.tick_size*v_quote.tick_value+v_cost.commission_per_lot_round_turn);
  v_budget:=least(v_allocation*v_settings.risk_per_trade_pct/100,v_portfolio_budget-v_existing_risk);
  if v_budget<=0 then return jsonb_build_object('queued',false,'reason','portfolio_risk_budget_exhausted'); end if;
  if exists(select from public.fxbot_cooldowns where user_id=p_user_id and resume_at>now() and losses>=3)
    then return jsonb_build_object('queued',false,'reason','loss_streak_cooldown'); end if;
  if exists(select from public.fxbot_setup_pauses where user_id=p_user_id and side=p_side and setup=p_features->>'entry_setup' and resume_at>now())
    then return jsonb_build_object('queued',false,'reason','setup_temporarily_suspended'); end if;
  if p_features->>'context_version' is distinct from '1' or p_features->>'quality_block' is not null then
    return jsonb_build_object('queued',false,'reason',coalesce(p_features->>'quality_block','missing_entry_context')); end if;
  -- Only stricter confirmation can be introduced by shadow evidence.
  select exists(select from public.fxbot_shadow_summary where user_id=p_user_id and side=p_side
    and variant='confirm' and supported) into v_shadow;
  select selective into v_selective from public.fxbot_session_stats where user_id=p_user_id and side=p_side and session_name=p_features->>'session';
  v_selective:=coalesce(v_selective,false) or v_shadow;
  p_features:=p_features||jsonb_build_object('shadow_confirmation_filter',v_shadow);
  if coalesce((p_features->>'atr_points')::numeric,0)<=0 or
     v_quote.spread_points > (p_features->>'atr_points')::numeric * (case when v_selective then 0.30 else 0.40 end)
     or coalesce((p_features->>'entry_body_ratio')::numeric,0)<(case when v_selective then 0.65 else 0.50 end)
     then return jsonb_build_object('queued',false,'reason',case when v_shadow then 'shadow_confirmation_filter' when v_selective then 'session_quality_filter' else 'spread_or_body_quality_filter' end); end if;
  if v_broker.open_positions>0 then
    select count(*),count(*) filter(where side=p_side) into v_existing,v_same from public.fxbot_experiment_performance
      where user_id=p_user_id and trade_status='open';
    if v_existing<>v_broker.open_positions then return jsonb_build_object('queued',false,'reason','awaiting_verified_portfolio_exposure'); end if;
    if v_same>0 and exists(select 1 from public.fxbot_experiment_performance p where p.user_id=p_user_id and p.trade_status='open' and p.side=p_side
        and (p.average_entry_price is null or p.opened_at>now()-interval '10 minutes'
        or case when p_side='buy' then v_quote.bid<=p.average_entry_price else v_quote.ask>=p.average_entry_price end))
      then return jsonb_build_object('queued',false,'reason','correlated_entry_wait'); end if;
  end if;
  p_features:=p_features||jsonb_build_object('selective_session',coalesce(v_selective,false),'sizing_buffer_pct',5);
  v_entry:=case when p_side='buy' then v_quote.ask else v_quote.bid end;
  v_stop_distance:=ceil(greatest(p_stop_points,coalesce(v_quote.stops_level_points,0)+v_quote.spread_points+2)*v_quote.point_size/v_quote.tick_size)*v_quote.tick_size;
  v_target_distance:=ceil(greatest(p_target_points,coalesce(v_quote.stops_level_points,0)+v_quote.spread_points+2)*v_quote.point_size/v_quote.tick_size)*v_quote.tick_size;
  v_stop:=case when p_side='buy' then v_entry-v_stop_distance else v_entry+v_stop_distance end;
  v_target:=case when p_side='buy' then v_entry+v_target_distance else v_entry-v_target_distance end;
  v_stop:=case when p_side='buy' then floor(v_stop/v_quote.tick_size)*v_quote.tick_size else ceil(v_stop/v_quote.tick_size)*v_quote.tick_size end;
  v_target:=case when p_side='buy' then ceil(v_target/v_quote.tick_size)*v_quote.tick_size else floor(v_target/v_quote.tick_size)*v_quote.tick_size end;
  if v_stop<=0 or v_target<=0 then return jsonb_build_object('queued',false,'reason','invalid_stop_geometry'); end if;
  v_per_lot:=(abs(v_stop-v_entry)+(v_quote.spread_points+greatest(10,v_cost.slippage_points_per_side)+v_cost.slippage_points_per_side)*v_quote.point_size)
    /v_quote.tick_size*v_quote.tick_value+v_cost.commission_per_lot_round_turn;
  if v_per_lot<=0 then return jsonb_build_object('queued',false,'reason','invalid_risk_calculation'); end if;
  v_allowed_volume:=least(0.95*v_budget/v_per_lot,0.95*v_margin_budget/v_quote.margin_required,v_quote.volume_max);
  if v_allowed_volume<v_quote.volume_min then return jsonb_build_object('queued',false,'reason','minimum_lot_exceeds_risk_or_margin_budget',
    'risk_budget_usd',round(v_budget,4),'minimum_lot_risk_usd',round(v_per_lot*v_quote.volume_min,4)); end if;
  v_volume:=v_quote.volume_min+floor((v_allowed_volume-v_quote.volume_min)/v_quote.volume_step)*v_quote.volume_step;
  if v_volume<v_quote.volume_min or v_volume>v_quote.volume_max or v_volume*v_per_lot>v_budget
    or v_volume*v_quote.margin_required>v_margin_budget then return jsonb_build_object('queued',false,'reason','risk_or_margin_budget_exceeded'); end if;
  v_client:='exp-v1-'||extract(epoch from p_candle_open)::bigint::text;
  if exists(select 1 from public.trade_orders where user_id=p_user_id and client_order_id=v_client)
    then return jsonb_build_object('queued',false,'reason','candle_already_reviewed'); end if;

  insert into public.trade_signals(user_id,symbol,side,timeframe,strategy_key,entry_price,stop_loss,take_profit,risk_pct,rationale,status,expires_at)
  values(p_user_id,'EURUSD',p_side,'M5','experimental_trend_confirmation_v1',v_entry,v_stop,v_target,
    v_settings.risk_per_trade_pct,'Unvalidated FBS-Demo forward experiment. Trend, pullback, entry confirmation and volatility checks; no profitability claim.',
    'approved',now()+interval '45 seconds') returning id into v_signal;
  insert into public.trade_orders(user_id,signal_id,client_order_id,symbol,side,volume,order_type,requested_price,stop_loss,take_profit,status,order_purpose)
  values(p_user_id,v_signal,v_client,'EURUSD',p_side,v_volume,'market',v_entry,v_stop,v_target,'queued','experiment') returning id into v_order;
  insert into public.fxbot_experiment_reviews(user_id,candle_open,strategy_key,side,outcome,reason,features,order_id)
  values(p_user_id,p_candle_open,'experimental_trend_confirmation_v1',p_side,'queued',case when p_features->>'entry_setup'='trend_continuation' then 'trend_continuation_confirmed' when p_features->>'entry_setup'='pullback_reclaim' then 'trend_reclaim_confirmed' else 'trend_pullback_confirmed' end,
    p_features||jsonb_build_object('risk_budget_usd',round(v_budget,4),'estimated_risk_usd',round(v_per_lot*v_volume,4),'volume',v_volume,'position_limit',v_capacity.position_limit,'existing_estimated_risk_usd',round(v_existing_risk,4)),v_order);
  return jsonb_build_object('queued',true,'strategy','experimental_trend_confirmation_v1','order_id',v_order,'side',p_side,'volume',v_volume,'risk_usd',round(v_per_lot*v_volume,4));
end;
$$;
revoke all on function public.create_fxbot_experiment_order(uuid,text,timestamptz,text,numeric,numeric,jsonb) from public,anon,authenticated;
grant execute on function public.create_fxbot_experiment_order(uuid,text,timestamptz,text,numeric,numeric,jsonb) to service_role;

