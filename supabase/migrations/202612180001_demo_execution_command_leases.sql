-- Demo-only MT5 execution command leasing. Orders are never claimable unless
-- automatic mode is explicitly enabled and every broker/risk precondition passes.
alter table public.trade_orders
  add column if not exists claim_token uuid,
  add column if not exists claim_expires_at timestamptz,
  add column if not exists claim_account_login text,
  add column if not exists execution_attempts integer not null default 0,
  add column if not exists execution_result jsonb not null default '{}'::jsonb;

alter table public.trade_orders drop constraint if exists trade_orders_status_check;
alter table public.trade_orders add constraint trade_orders_status_check
  check (status in ('queued','claimed','submitted','filled','partially_filled','rejected','cancelled','failed'));

create index if not exists trade_orders_demo_claim_idx
  on public.trade_orders(user_id,status,created_at)
  where status in ('queued','claimed');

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
begin
  if p_user_id is null or p_account_login !~ '^[0-9]{4,20}$' then return null; end if;

  -- Never requeue an expired lease automatically: broker acceptance may be uncertain.
  update public.trade_orders set status='failed',
    error_message='Execution lease expired; broker state requires manual reconciliation.',
    claim_token=null,updated_at=now()
  where user_id=p_user_id and status='claimed' and claim_expires_at<now();

  select least(bs.starting_balance_amount,bc.account_equity),bc.account_equity,
    bs.risk_per_trade_pct,bs.daily_loss_limit_pct,
    (select es.equity from public.equity_snapshots es
      where es.user_id=p_user_id and es.captured_at>=date_trunc('day',now())
      order by es.captured_at asc limit 1)
  into v_allocation,v_equity,v_risk_pct,v_daily_limit_pct,v_day_start_equity
  from public.bot_settings bs join public.broker_connections bc on bc.user_id=bs.user_id
  where bs.user_id=p_user_id and bs.mode='automatic' and bs.environment='demo'
    and bs.auto_trading_enabled=true and bs.live_trading_enabled=false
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
  join public.strategy_evaluations e on e.user_id=o.user_id and e.symbol=o.symbol
    and e.timeframe=s.timeframe and e.strategy_key=s.strategy_key
  join public.market_symbol_snapshots ms on ms.user_id=o.user_id and ms.symbol=o.symbol
  where o.user_id=p_user_id and o.status='queued' and o.order_type='market'
    and o.symbol='EURUSD' and s.status='approved'
    and (s.expires_at is null or s.expires_at>now())
    and e.status='complete' and e.sample_trades>=30
    and e.metrics->>'status'='eligible_for_demo_forward_test'
    and e.tested_to>now()-interval '24 hours'
    and coalesce((e.metrics->'out_of_sample'->'metrics'->>'net_profit')::numeric,0)>0
    and coalesce((e.metrics->'out_of_sample'->'metrics'->>'profit_factor')::numeric,0)>1
    and coalesce((e.metrics->'out_of_sample'->'metrics'->>'max_drawdown_pct')::numeric,100)<20
    and s.risk_pct>0 and s.risk_pct<=v_risk_pct
    and ms.captured_at>now()-interval '5 seconds' and ms.trade_mode=4
    and ms.spread_points<=20 and ms.tick_size>0 and ms.tick_value>0
    and ms.volume_min>0 and ms.volume_step>0 and ms.volume_max>=ms.volume_min
    and ms.margin_required>0 and o.volume between ms.volume_min and ms.volume_max
    and mod(o.volume-ms.volume_min,ms.volume_step)=0
  order by o.created_at asc for update of o skip locked limit 1;
  if not found then return null; end if;

  select bid,ask,tick_size,tick_value,margin_required into v_quote
  from public.market_symbol_snapshots where user_id=p_user_id and symbol=v_order.symbol
    and captured_at>now()-interval '5 seconds';
  v_entry:=case when v_order.side='buy' then v_quote.ask else v_quote.bid end;
  if v_order.side='buy' and not(v_order.stop_loss<v_entry and v_order.take_profit>v_entry) then return null; end if;
  if v_order.side='sell' and not(v_order.take_profit<v_entry and v_order.stop_loss>v_entry) then return null; end if;
  v_loss_per_lot:=abs(v_entry-v_order.stop_loss)/v_quote.tick_size*v_quote.tick_value;
  v_risk_budget:=v_allocation*v_risk_pct/100;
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

create or replace function public.report_fxbot_demo_order(
  p_user_id uuid,p_account_login text,p_order_id uuid,p_claim_token uuid,p_status text,
  p_broker_ticket text default null,p_fill_price numeric default null,
  p_fill_volume numeric default null,p_error text default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_order public.trade_orders%rowtype;
begin
  if p_status not in ('submitted','filled','partially_filled','rejected','failed')
    or p_account_login !~ '^[0-9]{4,20}$' then
    return jsonb_build_object('accepted',false,'reason','invalid_result');
  end if;
  select * into v_order from public.trade_orders
  where id=p_order_id and user_id=p_user_id and status='claimed'
    and claim_token=p_claim_token and claim_account_login=p_account_login
    and claim_expires_at>now() for update;
  if not found then return jsonb_build_object('accepted',false,'reason','claim_not_found_or_expired'); end if;

  if p_status='submitted' then
    if coalesce(p_broker_ticket,'') !~ '^[0-9]{1,20}
      or p_fill_price is null or p_fill_price<=0
      or p_fill_volume is null or p_fill_volume<=0 or p_fill_volume>v_order.volume then
      return jsonb_build_object('accepted',false,'reason','invalid_fill_report');
    end if;
    insert into public.trade_positions(user_id,broker_ticket,symbol,side,volume,entry_price,stop_loss,take_profit,status)
    values(p_user_id,p_broker_ticket,v_order.symbol,v_order.side,p_fill_volume,p_fill_price,
      v_order.stop_loss,v_order.take_profit,'open')
    on conflict(user_id,broker_ticket) do nothing;
    update public.trade_orders set status=p_status,broker_ticket=p_broker_ticket,
      execution_result=jsonb_build_object('fill_price',p_fill_price,'fill_volume',p_fill_volume),
      error_message=null,claim_token=null,updated_at=now() where id=v_order.id;
    update public.trade_signals set status='executed' where id=v_order.signal_id and user_id=p_user_id;
  else
    update public.trade_orders set status=p_status,
      error_message=left(coalesce(p_error,'Broker rejected the demo order.'),500),
      execution_result=jsonb_build_object('broker_ticket',p_broker_ticket),
      claim_token=null,updated_at=now() where id=v_order.id;
  end if;
  return jsonb_build_object('accepted',true,'order_id',v_order.id,'status',p_status);
end; $$;

revoke all on function public.claim_fxbot_demo_order(uuid,text) from public,anon,authenticated;
revoke all on function public.report_fxbot_demo_order(uuid,text,uuid,uuid,text,text,numeric,numeric,text) from public,anon,authenticated;
grant execute on function public.claim_fxbot_demo_order(uuid,text) to service_role;
grant execute on function public.report_fxbot_demo_order(uuid,text,uuid,uuid,text,text,numeric,numeric,text) to service_role;
 then
      return jsonb_build_object('accepted',false,'reason','invalid_broker_ticket');
    end if;
    update public.trade_orders set status='submitted',broker_ticket=p_broker_ticket,
      execution_result=jsonb_build_object('broker_acknowledged',true),
      error_message=null,claim_token=null,updated_at=now() where id=v_order.id;
  elsif p_status in ('filled','partially_filled') then
    if coalesce(p_broker_ticket,'') !~ '^[0-9]{1,20}
      or p_fill_price is null or p_fill_price<=0
      or p_fill_volume is null or p_fill_volume<=0 or p_fill_volume>v_order.volume then
      return jsonb_build_object('accepted',false,'reason','invalid_fill_report');
    end if;
    insert into public.trade_positions(user_id,broker_ticket,symbol,side,volume,entry_price,stop_loss,take_profit,status)
    values(p_user_id,p_broker_ticket,v_order.symbol,v_order.side,p_fill_volume,p_fill_price,
      v_order.stop_loss,v_order.take_profit,'open')
    on conflict(user_id,broker_ticket) do nothing;
    update public.trade_orders set status=p_status,broker_ticket=p_broker_ticket,
      execution_result=jsonb_build_object('fill_price',p_fill_price,'fill_volume',p_fill_volume),
      error_message=null,claim_token=null,updated_at=now() where id=v_order.id;
    update public.trade_signals set status='executed' where id=v_order.signal_id and user_id=p_user_id;
  else
    update public.trade_orders set status=p_status,
      error_message=left(coalesce(p_error,'Broker rejected the demo order.'),500),
      execution_result=jsonb_build_object('broker_ticket',p_broker_ticket),
      claim_token=null,updated_at=now() where id=v_order.id;
  end if;
  return jsonb_build_object('accepted',true,'order_id',v_order.id,'status',p_status);
end; $$;

revoke all on function public.claim_fxbot_demo_order(uuid,text) from public,anon,authenticated;
revoke all on function public.report_fxbot_demo_order(uuid,text,uuid,uuid,text,text,numeric,numeric,text) from public,anon,authenticated;
grant execute on function public.claim_fxbot_demo_order(uuid,text) to service_role;
grant execute on function public.report_fxbot_demo_order(uuid,text,uuid,uuid,text,text,numeric,numeric,text) to service_role;

      or p_fill_price is null or p_fill_price<=0
      or p_fill_volume is null or p_fill_volume<=0 or p_fill_volume>v_order.volume then
      return jsonb_build_object('accepted',false,'reason','invalid_fill_report');
    end if;
    insert into public.trade_positions(user_id,broker_ticket,symbol,side,volume,entry_price,stop_loss,take_profit,status)
    values(p_user_id,p_broker_ticket,v_order.symbol,v_order.side,p_fill_volume,p_fill_price,
      v_order.stop_loss,v_order.take_profit,'open')
    on conflict(user_id,broker_ticket) do nothing;
    update public.trade_orders set status=p_status,broker_ticket=p_broker_ticket,
      execution_result=jsonb_build_object('fill_price',p_fill_price,'fill_volume',p_fill_volume),
      error_message=null,claim_token=null,updated_at=now() where id=v_order.id;
    update public.trade_signals set status='executed' where id=v_order.signal_id and user_id=p_user_id;
  else
    update public.trade_orders set status=p_status,
      error_message=left(coalesce(p_error,'Broker rejected the demo order.'),500),
      execution_result=jsonb_build_object('broker_ticket',p_broker_ticket),
      claim_token=null,updated_at=now() where id=v_order.id;
  end if;
  return jsonb_build_object('accepted',true,'order_id',v_order.id,'status',p_status);
end; $$;

revoke all on function public.claim_fxbot_demo_order(uuid,text) from public,anon,authenticated;
revoke all on function public.report_fxbot_demo_order(uuid,text,uuid,uuid,text,text,numeric,numeric,text) from public,anon,authenticated;
grant execute on function public.claim_fxbot_demo_order(uuid,text) to service_role;
grant execute on function public.report_fxbot_demo_order(uuid,text,uuid,uuid,text,text,numeric,numeric,text) to service_role;
