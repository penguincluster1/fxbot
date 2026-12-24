drop function if exists public.create_fxbot_demo_diagnostic_order(text,numeric,numeric);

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

  select bs.starting_balance_amount,bs.risk_per_trade_pct,
    bs.daily_loss_limit_pct,bs.max_open_positions,bs.live_trading_enabled,
    bc.account_login,bc.account_equity,bc.open_positions
  into v_allocation,v_risk_pct,v_daily_pct,v_max_positions,v_live,
    v_login,v_equity,v_open_positions
  from public.bot_settings bs
  join public.broker_connections bc on bc.user_id=bs.user_id
  where bs.user_id=p_user_id and bs.environment='demo'
    and bs.starting_balance_currency='USD' and bs.live_trading_enabled=false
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
