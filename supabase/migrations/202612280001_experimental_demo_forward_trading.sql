-- Separate, default-off FBS-Demo forward experiment. Existing validated and
-- diagnostic purposes remain distinct. No live trading or broker changes.
alter table public.bot_settings add column if not exists experimental_demo_enabled boolean not null default false;
alter table public.trade_orders drop constraint trade_orders_order_purpose_check;
alter table public.trade_orders add constraint trade_orders_order_purpose_check
  check (order_purpose in ('strategy','diagnostic','experiment'));

create table public.fxbot_experiment_reviews (
  user_id uuid not null references auth.users(id) on delete cascade,
  candle_open timestamptz not null,
  strategy_key text not null check (strategy_key='experimental_trend_confirmation_v1'),
  side text check (side in ('buy','sell')),
  outcome text not null check (outcome in ('no_signal','blocked','queued')),
  reason text not null,
  features jsonb not null default '{}'::jsonb,
  order_id uuid references public.trade_orders(id) on delete set null,
  observed_at timestamptz not null default now(),
  primary key(user_id,candle_open)
);
alter table public.fxbot_experiment_reviews enable row level security;
revoke all on public.fxbot_experiment_reviews from public,anon,authenticated;
grant select on public.fxbot_experiment_reviews to authenticated;
grant select,insert,update on public.fxbot_experiment_reviews to service_role;
create policy "Users read their own experiment reviews" on public.fxbot_experiment_reviews for select to authenticated
  using ((select auth.uid())=user_id);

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
    or v_settings.environment<>'demo' or v_settings.live_trading_enabled or v_settings.starting_balance_currency<>'USD'
    then return jsonb_build_object('queued',false,'reason','experiment_not_armed'); end if;
  if extract(isodow from now() at time zone 'UTC')>5 or extract(hour from now() at time zone 'UTC')>=21
    then return jsonb_build_object('queued',false,'reason','outside_experiment_session'); end if;
  select * into v_broker from public.broker_connections where user_id=p_user_id and broker='FBS' and platform='MT5'
    and environment='demo' and broker_server='FBS-Demo' and account_login=p_account_login and account_currency='USD'
    and connection_status='connected' and terminal_connected=true and last_heartbeat_at>now()-interval '45 seconds'
    and account_equity>0 order by updated_at desc limit 1;
  if not found then return jsonb_build_object('queued',false,'reason','verified_fbs_demo_account_required'); end if;
  if v_broker.open_positions is null or v_broker.open_positions<>0 or v_broker.open_positions>=v_settings.max_open_positions
    then return jsonb_build_object('queued',false,'reason','existing_position_or_position_cap'); end if;
  if exists(select 1 from public.trade_orders where user_id=p_user_id and
    (status in ('queued','claimed','submitted') or (status='failed' and error_message ilike '%reconciliation%')))
    then return jsonb_build_object('queued',false,'reason','unresolved_order_requires_reconciliation'); end if;
  if exists(select 1 from public.fxbot_experiment_reviews where user_id=p_user_id and candle_open=p_candle_open)
    then return jsonb_build_object('queued',false,'reason','candle_already_reviewed'); end if;
  select max(candle_open) into v_candle from public.market_candles where user_id=p_user_id and symbol='EURUSD' and timeframe='M5'
    and candle_open<=now()-interval '5 minutes' and candle_open>now()-interval '7 minutes';
  if v_candle is distinct from p_candle_open then return jsonb_build_object('queued',false,'reason','completed_candle_stale'); end if;

  v_allocation:=least(v_settings.starting_balance_amount,v_broker.account_equity);
  select equity into v_baseline from public.equity_snapshots where user_id=p_user_id and captured_at>=date_trunc('day',now())
    order by captured_at asc limit 1;
  if v_baseline is null or v_baseline<=0 or v_allocation<=0 then
    return jsonb_build_object('queued',false,'reason','daily_equity_baseline_unavailable'); end if;
  v_budget:=least(v_allocation*v_settings.risk_per_trade_pct/100,
    v_allocation*v_settings.daily_loss_limit_pct/100-greatest(0,v_baseline-v_broker.account_equity));
  if v_budget<=0 then return jsonb_build_object('queued',false,'reason','daily_loss_limit_reached'); end if;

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
  v_allowed_volume:=least(v_budget/v_per_lot,v_allocation/v_quote.margin_required,v_quote.volume_max);
  if v_allowed_volume<v_quote.volume_min then return jsonb_build_object('queued',false,'reason','minimum_lot_exceeds_risk_or_margin_budget',
    'risk_budget_usd',round(v_budget,4),'minimum_lot_risk_usd',round(v_per_lot*v_quote.volume_min,4)); end if;
  v_volume:=v_quote.volume_min+floor((v_allowed_volume-v_quote.volume_min)/v_quote.volume_step)*v_quote.volume_step;
  if v_volume<v_quote.volume_min or v_volume>v_quote.volume_max or v_volume*v_per_lot>v_budget
    or v_volume*v_quote.margin_required>v_allocation then return jsonb_build_object('queued',false,'reason','risk_or_margin_budget_exceeded'); end if;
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
  values(p_user_id,p_candle_open,'experimental_trend_confirmation_v1',p_side,'queued','trend_pullback_confirmed',
    p_features||jsonb_build_object('risk_budget_usd',round(v_budget,4),'estimated_risk_usd',round(v_per_lot*v_volume,4),'volume',v_volume),v_order);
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
begin
  if p_user_id is null or coalesce(p_account_login,'') !~ '^[0-9]{4,20}$' then return null; end if;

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
    least(bs.starting_balance_amount,bc.account_equity),bc.account_equity,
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
    and bc.account_currency=bs.starting_balance_currency and bs.starting_balance_currency='USD'
    and bc.account_equity>0 and bc.open_positions<bs.max_open_positions;
  if not found or v_allocation is null or v_allocation<=0
    or v_day_start_equity is null or v_day_start_equity<=0 then return null; end if;
  if greatest(0,v_day_start_equity-v_equity)>=v_allocation*v_daily_limit_pct/100 then return null; end if;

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
      (o.order_purpose='diagnostic' and s.strategy_key='manual_demo_diagnostic')
      or
      (o.order_purpose='experiment' and s.strategy_key='experimental_trend_confirmation_v1'
        and v_mode='automatic' and v_experimental_enabled=true and v_open_positions=0
        and extract(isodow from now() at time zone 'UTC')<=5 and extract(hour from now() at time zone 'UTC')<21
        and s.expires_at>now() and s.risk_pct>0 and s.risk_pct<=v_risk_pct
        and ms.quote_time>now()-interval '15 seconds' and ms.quote_time<=now()+interval '1 second'
        and not exists(select 1 from public.trade_orders x where x.user_id=p_user_id and x.id<>o.id
          and (x.status in ('claimed','submitted') or (x.status='failed' and x.error_message ilike '%reconciliation%'))))
      or
      (o.order_purpose='strategy' and v_mode='automatic' and v_auto_enabled=true and not v_experimental_enabled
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
  if v_order.order_purpose='experiment' then
    if v_quote.quote_time is null or v_quote.quote_time<=now()-interval '15 seconds' or v_quote.quote_time>now()+interval '1 second'
      or v_quote.point_size<=0 or v_quote.spread_points<0 or v_quote.spread_points>20
      or (case when v_order.side='buy' then v_quote.bid-v_order.stop_loss else v_order.stop_loss-v_quote.ask end)
        < (coalesce(v_quote.stops_level_points,0)+2)*v_quote.point_size then return null; end if;
    select commission_per_lot_round_turn,slippage_points_per_side into v_cost
    from public.backtest_cost_profiles where user_id=p_user_id and symbol='EURUSD' and costs_confirmed and account_currency='USD';
    if not found or v_cost.commission_per_lot_round_turn<0 or v_cost.slippage_points_per_side<0 then return null; end if;
    v_risk_budget:=least(v_risk_budget,v_allocation*v_daily_limit_pct/100-greatest(0,v_day_start_equity-v_equity));
    -- The existing EA reserves ten points of execution deviation. Reserve exit
    -- slippage, commission and spread additionally; pass the remaining budget to EA.
    v_extra_per_lot:=(v_quote.spread_points+v_cost.slippage_points_per_side)*v_quote.point_size/v_quote.tick_size*v_quote.tick_value+v_cost.commission_per_lot_round_turn;
    if (v_loss_per_lot+greatest(10,v_cost.slippage_points_per_side)*v_quote.point_size/v_quote.tick_size*v_quote.tick_value+v_extra_per_lot)*v_order.volume>v_risk_budget then return null; end if;
    v_risk_budget:=v_risk_budget-v_extra_per_lot*v_order.volume;
    if v_risk_budget<=0 then return null; end if;
  end if;
  v_risk_amount:=v_loss_per_lot*v_order.volume;
  v_margin:=v_quote.margin_required*v_order.volume;
  if v_risk_amount>v_risk_budget or v_margin>v_allocation then return null; end if;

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
    'margin_budget',v_allocation,'risk_currency','USD',
    'expires_at_epoch',extract(epoch from now()+interval '20 seconds'));
end; $$;

revoke all on function public.claim_fxbot_demo_order(uuid,text) from public,anon,authenticated;
grant execute on function public.claim_fxbot_demo_order(uuid,text) to service_role;

-- Reconcile actual broker deals by the reported entry order ticket and account.
-- Do not assign an unrelated manual position or infer definitive broker exit reasons.
create view public.fxbot_experiment_performance with (security_invoker=true) as
select o.user_id,o.id as order_id,o.created_at,o.status as order_status,o.error_message,o.side,o.volume,
  o.requested_price,o.stop_loss,o.take_profit,s.strategy_key,p.position_identifier,
  p.opened_at,p.closed_at,p.trade_status,p.average_entry_price,p.average_exit_price,
  case when p.trade_status='closed' then p.net_realized_pnl end as net_realized_pnl,
  d.gross_profit,d.commission,d.swap,d.fee,
  case when p.average_entry_price is not null then
    (case when o.side='buy' then p.average_entry_price-o.requested_price else o.requested_price-p.average_entry_price end)/0.0001
    end as adverse_entry_slippage_pips,
  case when p.trade_status='closed' then
    case when (o.side='buy' and p.average_exit_price<=o.stop_loss) or (o.side='sell' and p.average_exit_price>=o.stop_loss) then 'at_or_beyond_stop'
      when (o.side='buy' and p.average_exit_price>=o.take_profit) or (o.side='sell' and p.average_exit_price<=o.take_profit) then 'at_or_beyond_target'
      else 'other_or_unverified' end end as estimated_exit_category
from public.trade_orders o join public.trade_signals s on s.id=o.signal_id and s.user_id=o.user_id
left join lateral (
 select min(x.position_identifier) as position_identifier from public.trade_execution_observations x
 where x.user_id=o.user_id and x.account_login=o.claim_account_login and x.broker_server='FBS-Demo'
   and x.symbol=o.symbol and x.order_ticket::text=o.broker_ticket and x.entry_type='in' and x.position_identifier is not null
 group by x.user_id having count(distinct x.position_identifier)=1
) pos_match on true
left join public.fxbot_trade_performance p on p.user_id=o.user_id and p.account_login=o.claim_account_login
  and p.broker='FBS' and p.platform='MT5' and p.broker_server='FBS-Demo' and p.symbol=o.symbol and p.position_identifier=pos_match.position_identifier and p.account_currency='USD'
left join lateral (
 select sum(x.profit) gross_profit,sum(x.commission) commission,sum(x.swap) swap,sum(x.fee) fee
 from public.trade_execution_observations x where x.user_id=o.user_id and x.account_login=o.claim_account_login
   and x.broker_server='FBS-Demo' and x.position_identifier=p.position_identifier and x.symbol=o.symbol
) d on true
where o.order_purpose='experiment';
revoke all on public.fxbot_experiment_performance from public,anon,authenticated;
grant select on public.fxbot_experiment_performance to authenticated,service_role;
