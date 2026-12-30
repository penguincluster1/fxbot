-- Use verified demo equity directly; leave legacy allocation columns and saved risk settings unchanged.
-- New active entry cohort uses independent v2 feedback.
create or replace function public.create_fxbot_experiment_order(
  p_user_id uuid,p_account_login text,p_candle_open timestamptz,p_side text,
  p_stop_points numeric,p_target_points numeric,p_features jsonb
) returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare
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
  v_allowed_volume:=least(v_budget/v_per_lot,v_margin_budget/v_quote.margin_required,v_quote.volume_max);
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

create or replace function public.claim_fxbot_demo_order(p_user_id uuid,p_account_login text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_order public.trade_orders%rowtype;
  v_quote record;
  v_token uuid;
  v_equity numeric;
  v_allocation numeric;
  v_risk_pct numeric;
  v_daily_limit_pct numeric;
  v_day_start_equity numeric;
  v_entry numeric;
  v_loss_per_lot numeric;
  v_risk_amount numeric;
  v_risk_budget numeric;
  v_margin numeric;
  v_mode text;
  v_auto_enabled boolean;
  v_experimental_enabled boolean;
  v_open_positions integer;
  v_cost record;
  v_extra_per_lot numeric;
  v_capacity record;
  v_existing_risk numeric;
  v_open_cost_per_lot numeric:=0;
  v_margin_budget numeric;
  v_per_trade_budget numeric;
  v_portfolio_budget numeric;
  v_position_limit integer:=1;
  v_protocol smallint:=1;
  v_commission numeric:=0;
  v_slippage numeric:=0;
begin
  if p_user_id is null or coalesce(p_account_login,'') !~ '^[0-9]{4,20}$' then return null; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text,0));
  perform 1 from public.bot_settings where user_id=p_user_id for update;
  -- Pausing or expiring an experimental signal prevents new leases. A claimed
  -- order is never requeued, since its broker outcome may be uncertain.
  with cancelled as (
    update public.trade_orders o set status='cancelled',error_message='Experimental order expired or paused before claim.',updated_at=now()
    from public.trade_signals s,public.bot_settings bs
    where o.user_id=p_user_id and o.order_purpose='experiment' and o.status='queued'
      and s.id=o.signal_id and s.user_id=o.user_id and bs.user_id=o.user_id
      and (s.expires_at<=now() or not bs.experimental_demo_enabled or bs.mode<>'automatic')
    returning o.signal_id
  ) update public.trade_signals set status='cancelled' where user_id=p_user_id and id in (select signal_id from cancelled);
  update public.trade_orders set status='failed',
    error_message='Execution lease expired; broker state requires manual reconciliation.',
    claim_token=null,updated_at=now()
  where user_id=p_user_id and status='claimed' and claim_expires_at<now();

  select bs.mode,bs.auto_trading_enabled,bs.experimental_demo_enabled,bc.open_positions,
    bc.account_equity,bc.account_equity,
    bs.risk_per_trade_pct,bs.daily_loss_limit_pct,
    (select es.equity from public.equity_snapshots es
      where es.user_id=p_user_id and es.captured_at>=date_trunc('day',now())
      order by es.captured_at asc limit 1)
  into v_mode,v_auto_enabled,v_experimental_enabled,v_open_positions,v_allocation,v_equity,v_risk_pct,v_daily_limit_pct,v_day_start_equity
  from public.bot_settings bs join public.broker_connections bc on bc.user_id=bs.user_id
  where bs.user_id=p_user_id and bs.environment='demo'
    and bs.live_trading_enabled=false
    and bc.broker='FBS' and bc.platform='MT5' and bc.environment='demo'
    and bc.broker_server='FBS-Demo' and bc.account_login=p_account_login
    and bc.connection_status='connected' and bc.terminal_connected=true
    and bc.last_heartbeat_at>now()-interval '45 seconds'
    and bc.account_currency='USD'
    and bc.account_equity>0 and bc.open_positions<bs.max_open_positions;
  if not found or v_allocation is null or v_allocation<=0
    or v_day_start_equity is null or v_day_start_equity<=0 then return null; end if;
  if greatest(0,v_day_start_equity-v_equity)>=v_allocation*v_daily_limit_pct/100 then return null; end if;

  select * into v_capacity from public.fxbot_experiment_capacity(p_user_id,p_account_login);
  -- Do not lease a second order while any broker execution is uncertain.
  if exists(select 1 from public.trade_orders o where o.user_id=p_user_id and
    (o.status in ('claimed','submitted') or (o.status='failed' and o.error_message ilike '%reconciliation%')))
    then return null; end if;

  select o.* into v_order
  from public.trade_orders o
  join public.trade_signals s on s.id=o.signal_id and s.user_id=o.user_id
  left join lateral (select ev.* from public.strategy_evaluations ev
    where ev.user_id=o.user_id and ev.symbol=o.symbol and ev.timeframe=s.timeframe and ev.strategy_key=s.strategy_key
    order by ev.created_at desc limit 1) e on o.order_purpose='strategy'
  join public.market_symbol_snapshots ms on ms.user_id=o.user_id and ms.symbol=o.symbol
  where o.user_id=p_user_id and o.status='queued' and o.order_type='market'
    and o.symbol='EURUSD' and s.status='approved'
    and (s.expires_at is null or s.expires_at>now())
    and ms.captured_at>now()-interval '5 seconds' and ms.trade_mode=4
    and ms.spread_points<=20 and ms.tick_size>0 and ms.tick_value>0
    and ms.volume_min>0 and ms.volume_step>0 and ms.volume_max>=ms.volume_min
    and ms.margin_required>0 and o.volume between ms.volume_min and ms.volume_max
    and mod(o.volume-ms.volume_min,ms.volume_step)=0
    and (
      (o.order_purpose='diagnostic' and s.strategy_key='manual_demo_diagnostic' and v_open_positions=0)
      or
      (o.order_purpose='experiment' and s.strategy_key='experimental_trend_confirmation_v1'
        and v_mode='automatic' and v_experimental_enabled=true and v_capacity.reason is null and v_open_positions<v_capacity.position_limit
        and extract(isodow from now() at time zone 'UTC')<=5 and extract(hour from now() at time zone 'UTC')<21
        and s.expires_at>now() and s.risk_pct>0 and s.risk_pct<=v_risk_pct
        and ms.quote_time>now()-interval '15 seconds' and ms.quote_time<=now()+interval '1 second'
        and not exists(select 1 from public.trade_orders x where x.user_id=p_user_id and x.id<>o.id
          and (x.status in ('claimed','submitted') or (x.status='failed' and x.error_message ilike '%reconciliation%'))))
      or
      (o.order_purpose='strategy' and v_mode='automatic' and v_auto_enabled=true and not v_experimental_enabled and v_open_positions=0
        and e.status='complete' and e.sample_trades>=30
        and e.metrics->>'status'='eligible_for_demo_forward_test'
        and e.tested_to>now()-interval '24 hours'
        and coalesce((e.metrics->'out_of_sample'->'metrics'->>'net_profit')::numeric,0)>0
        and coalesce((e.metrics->'out_of_sample'->'metrics'->>'profit_factor')::numeric,0)>1
        and coalesce((e.metrics->'out_of_sample'->'metrics'->>'max_drawdown_pct')::numeric,100)<20
        and s.risk_pct>0 and s.risk_pct<=v_risk_pct)
    )
  order by o.created_at asc for update of o skip locked limit 1;
  if not found then return null; end if;

  select bid,ask,tick_size,tick_value,margin_required,point_size,spread_points,stops_level_points,quote_time into v_quote
  from public.market_symbol_snapshots where user_id=p_user_id and symbol=v_order.symbol
    and captured_at>now()-interval '5 seconds' order by captured_at desc limit 1;
  if not found or v_quote.tick_size<=0 or v_quote.tick_value<=0 or v_quote.margin_required<=0 or v_quote.bid<=0 or v_quote.ask<v_quote.bid then return null; end if;
  v_entry:=case when v_order.side='buy' then v_quote.ask else v_quote.bid end;
  if v_order.side='buy' and not(v_order.stop_loss<v_entry and v_order.take_profit>v_entry) then return null; end if;
  if v_order.side='sell' and not(v_order.take_profit<v_entry and v_order.stop_loss>v_entry) then return null; end if;
  v_loss_per_lot:=abs(v_entry-v_order.stop_loss)/v_quote.tick_size*v_quote.tick_value;
  v_risk_budget:=v_allocation*v_risk_pct/100;
  v_per_trade_budget:=v_risk_budget;
  v_margin_budget:=v_allocation;
  if v_order.order_purpose='experiment' then
    if v_quote.quote_time is null or v_quote.quote_time<=now()-interval '15 seconds' or v_quote.quote_time>now()+interval '1 second'
      or v_quote.point_size<=0 or v_quote.spread_points<0 or v_quote.spread_points>20
      or (case when v_order.side='buy' then v_quote.bid-v_order.stop_loss else v_order.stop_loss-v_quote.ask end)
        < (coalesce(v_quote.stops_level_points,0)+2)*v_quote.point_size then return null; end if;
    select commission_per_lot_round_turn,slippage_points_per_side into v_cost
    from public.backtest_cost_profiles where user_id=p_user_id and symbol='EURUSD' and costs_confirmed and account_currency='USD';
    if not found or v_cost.commission_per_lot_round_turn<0 or v_cost.slippage_points_per_side<0 then return null; end if;
    if v_capacity.reason is not null then return null; end if;
    v_commission:=v_cost.commission_per_lot_round_turn;
    v_slippage:=v_cost.slippage_points_per_side;
    v_position_limit:=v_capacity.position_limit;
    v_protocol:=v_capacity.protocol;
    v_margin_budget:=v_allocation-v_capacity.used_margin;
    v_portfolio_budget:=least(v_allocation*v_risk_pct/100*v_position_limit,
      v_allocation*v_daily_limit_pct/100-greatest(0,v_day_start_equity-v_equity));
    v_open_cost_per_lot:=(v_quote.spread_points+greatest(0,v_cost.slippage_points_per_side-10))*v_quote.point_size/v_quote.tick_size*v_quote.tick_value+v_cost.commission_per_lot_round_turn;
    v_existing_risk:=v_capacity.stop_risk+v_capacity.open_volume*v_open_cost_per_lot;
    v_risk_budget:=least(v_risk_budget,v_portfolio_budget-v_existing_risk);
    v_per_trade_budget:=v_risk_budget;
    if v_risk_budget<=0 or v_margin_budget<=0 then return null; end if;
    -- Include entry deviation beyond the EA's ten points in the total cost,
    -- and reserve it in the budget passed to the local EA.
    v_extra_per_lot:=(v_quote.spread_points+v_cost.slippage_points_per_side+greatest(0,v_cost.slippage_points_per_side-10))*v_quote.point_size/v_quote.tick_size*v_quote.tick_value+v_cost.commission_per_lot_round_turn;
    if (v_loss_per_lot+10*v_quote.point_size/v_quote.tick_size*v_quote.tick_value+v_extra_per_lot)*v_order.volume>v_risk_budget then return null; end if;
    v_risk_budget:=v_risk_budget-v_extra_per_lot*v_order.volume;
    if v_risk_budget<=0 then return null; end if;
  end if;
  v_risk_amount:=v_loss_per_lot*v_order.volume;
  v_margin:=v_quote.margin_required*v_order.volume;
  if v_risk_amount>v_risk_budget or v_margin>v_margin_budget then return null; end if;

  v_token:=gen_random_uuid();
  update public.trade_orders set status='claimed',claim_token=v_token,
    claim_expires_at=now()+interval '20 seconds',claim_account_login=p_account_login,
    execution_attempts=execution_attempts+1,updated_at=now()
  where id=v_order.id;
  return jsonb_build_object('order_id',v_order.id,'client_order_id',v_order.client_order_id,
    'claim_token',v_token,'account_login',p_account_login,'server','FBS-Demo',
    'symbol',v_order.symbol,'side',v_order.side,'order_type',v_order.order_type,
    'volume',v_order.volume,'stop_loss',v_order.stop_loss,'take_profit',v_order.take_profit,
    'reference_price',v_entry,'risk_amount',v_risk_amount,'risk_budget',v_risk_budget,
    'margin_budget',v_margin_budget,'risk_currency','USD',
    'order_purpose',v_order.order_purpose,'execution_protocol',v_protocol,'max_open_positions',v_position_limit,
    'portfolio_risk_budget',v_portfolio_budget,'portfolio_margin_limit',v_allocation,
    'day_start_equity',v_day_start_equity,'daily_loss_limit_usd',v_allocation*v_daily_limit_pct/100,
    'per_trade_total_budget',v_per_trade_budget,
    'open_cost_per_lot',v_open_cost_per_lot,'new_cost_per_lot',case when v_order.order_purpose='experiment' then v_extra_per_lot else 0 end,
    'commission_per_lot',v_commission,
    'slippage_points_per_side',v_slippage,
    'expires_at_epoch',extract(epoch from now()+interval '20 seconds'));
end; $$;

revoke all on function public.claim_fxbot_demo_order(uuid,text) from public,anon,authenticated;
grant execute on function public.claim_fxbot_demo_order(uuid,text) to service_role;


create or replace function public.create_fxbot_demo_diagnostic_order(
  p_user_id uuid,
  p_side text,
  p_stop_pips numeric,
  p_target_pips numeric
) returns jsonb
language plpgsql
security definer
set search_path=public,pg_temp
as $$
declare
  v_login text;
  v_allocation numeric;
  v_risk_pct numeric;
  v_daily_pct numeric;
  v_max_positions integer;
  v_live boolean;
  v_equity numeric;
  v_open_positions integer;
  v_baseline numeric;
  v_quote record;
  v_entry numeric;
  v_pip_size numeric;
  v_stop_distance numeric;
  v_target_distance numeric;
  v_stop numeric;
  v_target numeric;
  v_loss_per_lot numeric;
  v_risk_budget numeric;
  v_volume numeric;
  v_risk_amount numeric;
  v_margin numeric;
  v_signal_id uuid;
  v_order_id uuid;
  v_client_id text;
begin
  if p_user_id is null then
    return jsonb_build_object('queued',false,'reason','user_required');
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text,0));

  if p_side is null or p_side not in ('buy','sell') or p_stop_pips is null or p_target_pips is null
    or p_stop_pips < 2 or p_stop_pips > 50
    or p_target_pips < 2 or p_target_pips > 100 then
    return jsonb_build_object('queued',false,'reason','invalid_diagnostic_parameters');
  end if;

  select bc.account_equity,bs.risk_per_trade_pct,
    bs.daily_loss_limit_pct,bs.max_open_positions,bs.live_trading_enabled,
    bc.account_login,bc.account_equity,bc.open_positions
  into v_allocation,v_risk_pct,v_daily_pct,v_max_positions,v_live,
    v_login,v_equity,v_open_positions
  from public.bot_settings bs
  join public.broker_connections bc on bc.user_id=bs.user_id
  where bs.user_id=p_user_id and bs.environment='demo'
    and bs.live_trading_enabled=false
    and bc.broker='FBS' and bc.platform='MT5' and bc.environment='demo'
    and bc.broker_server='FBS-Demo' and bc.account_currency='USD'
    and bc.account_login ~ '^[0-9]{4,20}$'
    and bc.connection_status='connected' and bc.terminal_connected=true
    and bc.last_heartbeat_at>now()-interval '45 seconds'
    and bc.account_equity>0
  order by bc.updated_at desc
  limit 1;

  if not found or v_live is distinct from false
    or v_login is null or v_allocation is null or v_allocation<=0 then
    return jsonb_build_object('queued',false,'reason','verified_fbs_demo_usd_account_required');
  end if;

  if coalesce(v_open_positions,0)>=v_max_positions then
    return jsonb_build_object('queued',false,'reason','max_open_positions_reached');
  end if;
  if exists(select 1 from public.trade_orders
    where user_id=p_user_id and status in ('queued','claimed','submitted')) then
    return jsonb_build_object('queued',false,'reason','unresolved_order_exists');
  end if;

  select es.equity into v_baseline
  from public.equity_snapshots es
  where es.user_id=p_user_id and es.captured_at>=date_trunc('day',now())
  order by es.captured_at asc limit 1;
  if v_baseline is null or v_baseline<=0 then
    return jsonb_build_object('queued',false,'reason','daily_equity_baseline_unavailable');
  end if;
  if greatest(0,v_baseline-v_equity)>=v_allocation*v_daily_pct/100 then
    return jsonb_build_object('queued',false,'reason','daily_loss_limit_reached');
  end if;

  select ms.* into v_quote
  from public.market_symbol_snapshots ms
  where ms.user_id=p_user_id and ms.symbol='EURUSD'
    and ms.captured_at>now()-interval '5 seconds'
  order by ms.captured_at desc limit 1;
  if not found or v_quote.trade_mode<>4 or v_quote.spread_points>20
    or v_quote.tick_size is null or v_quote.tick_size<=0
    or v_quote.tick_value is null or v_quote.tick_value<=0
    or v_quote.volume_min is null or v_quote.volume_min<=0
    or v_quote.volume_step is null or v_quote.volume_step<=0
    or v_quote.volume_max<v_quote.volume_min
    or v_quote.margin_required is null or v_quote.margin_required<=0 then
    return jsonb_build_object('queued',false,'reason','fresh_tradeable_eurusd_quote_required');
  end if;

  v_entry:=case when p_side='buy' then v_quote.ask else v_quote.bid end;
  v_pip_size:=v_quote.point_size*case when v_quote.digits in (3,5) then 10 else 1 end;
  v_stop_distance:=p_stop_pips*v_pip_size;
  v_target_distance:=p_target_pips*v_pip_size;
  if v_stop_distance < (coalesce(v_quote.stops_level_points,0)+2)*v_quote.point_size then
    return jsonb_build_object('queued',false,'reason','stop_distance_below_broker_minimum');
  end if;
  v_stop:=case when p_side='buy' then v_entry-v_stop_distance else v_entry+v_stop_distance end;
  v_target:=case when p_side='buy' then v_entry+v_target_distance else v_entry-v_target_distance end;

  v_risk_budget:=least(v_allocation,v_equity)*v_risk_pct/100;
  v_loss_per_lot:=v_stop_distance/v_quote.tick_size*v_quote.tick_value;
  if v_risk_budget<=0 or v_loss_per_lot<=0 then
    return jsonb_build_object('queued',false,'reason','invalid_risk_calculation');
  end if;
  v_volume:=floor((v_risk_budget/v_loss_per_lot)/v_quote.volume_step+1e-9)*v_quote.volume_step;
  v_volume:=round(least(v_volume,v_quote.volume_max),8);
  if v_volume<v_quote.volume_min then
    return jsonb_build_object('queued',false,'reason','minimum_lot_exceeds_risk_budget',
      'risk_budget_usd',round(v_risk_budget,4),
      'minimum_lot_risk_usd',round(v_loss_per_lot*v_quote.volume_min,4),
      'minimum_volume',v_quote.volume_min);
  end if;
  v_risk_amount:=v_loss_per_lot*v_volume;
  v_margin:=v_quote.margin_required*v_volume;
  if v_risk_amount>v_risk_budget+0.000001 or v_margin>v_allocation then
    return jsonb_build_object('queued',false,'reason','risk_or_margin_budget_exceeded');
  end if;

  v_client_id:='diag-'||gen_random_uuid()::text;
  insert into public.trade_signals(
    user_id,symbol,side,timeframe,strategy_key,entry_price,stop_loss,take_profit,
    risk_pct,rationale,status,expires_at
  ) values (
    p_user_id,'EURUSD',p_side,'M5','manual_demo_diagnostic',v_entry,v_stop,v_target,
    v_risk_pct,
    'Operator-confirmed one-time FBS-Demo execution diagnostic. Not a strategy signal.',
    'approved',now()+interval '5 minutes'
  ) returning id into v_signal_id;

  insert into public.trade_orders(
    user_id,signal_id,client_order_id,symbol,side,volume,order_type,
    requested_price,stop_loss,take_profit,status,order_purpose
  ) values (
    p_user_id,v_signal_id,v_client_id,'EURUSD',p_side,v_volume,'market',
    v_entry,v_stop,v_target,'queued','diagnostic'
  ) returning id into v_order_id;

  return jsonb_build_object(
    'queued',true,'order_id',v_order_id,'client_order_id',v_client_id,
    'order_purpose','diagnostic','symbol','EURUSD','side',p_side,
    'volume',v_volume,'reference_price',v_entry,'stop_loss',v_stop,
    'take_profit',v_target,'risk_usd',round(v_risk_amount,4),
    'risk_budget_usd',round(v_risk_budget,4),'margin_estimate_usd',round(v_margin,4),
    'account_login_last4',right(v_login,4),'server','FBS-Demo'
  );
end;
$$;

revoke all on function public.create_fxbot_demo_diagnostic_order(uuid,text,numeric,numeric) from public,anon,authenticated;
grant execute on function public.create_fxbot_demo_diagnostic_order(uuid,text,numeric,numeric) to service_role;

-- Forward-only entry feedback. No fabricated fills and no change to risk/RPCs.
create or replace view public.fxbot_entry_learning_observations with (security_invoker=true) as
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
  where r.features->>'entry_policy'='entry_feedback_v2'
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

create or replace view public.fxbot_entry_learning_summary with (security_invoker=true) as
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
create or replace view public.fxbot_entry_learning_evidence with (security_invoker=true) as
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
