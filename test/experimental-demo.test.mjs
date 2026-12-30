import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { webcrypto } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

const source=readFileSync(new URL("../supabase/functions/mt5-execution/index.ts",import.meta.url),"utf8");
const js=stripTypeScriptTypes(source.replace(/^import .*;\s*/,"").replace("export function evaluateExperimental","function evaluateExperimental"));
const now=Date.parse("2026-12-28T10:00:30Z"),point=.00001;
function fixture(reverse=false){
  const base=1.1, end=Math.floor(now/300000)*300000;
  const bars=Array.from({length:64},(_,i)=>{
    const close=base+i*.00002;
    return {candle_open:new Date(end-(64-i)*300000).toISOString(),open:close-.00002,close,high:close+.00007,low:close-.00008};
  });
  const previous=bars[62],last=bars[63];
  // Directional pullback followed by a bar that closes above the prior high.
  previous.low-=.00020;
  last.open=previous.close-.00003;last.close=previous.high+.00010;
  last.high=last.close+.00002;last.low=last.open-.00003;
  if(reverse)for(const b of bars){const h=b.high,l=b.low;b.open=2*base-b.open;b.close=2*base-b.close;b.high=2*base-l;b.low=2*base-h;}
  return bars;
}
function context(extra={}){
  const ctx=vm.createContext({TextEncoder,Deno:{serve:()=>{}},...extra});
  vm.runInContext(js,ctx);return ctx;
}
test("experimental strategy uses closed contiguous candles, directional confirmation, volatility and sessions",()=>{
  const ctx=context(),b=fixture();
  const buy=ctx.evaluateExperimental(b,point,now);assert.equal(buy.side,"buy",JSON.stringify(buy));
  assert.ok(buy.stopPoints>0&&buy.targetPoints>buy.stopPoints);
  assert.equal(ctx.evaluateExperimental(fixture(true),point,now).side,"sell");
  assert.equal(ctx.evaluateExperimental(b.slice(0,-1),point,now).side,null);
  const gap=fixture();gap[30].candle_open=gap[29].candle_open;
  assert.equal(ctx.evaluateExperimental(gap,point,now).reason,"invalid_or_gapped_history");
  const weekend=Date.parse("2026-12-27T10:00:30Z");
  assert.equal(ctx.evaluateExperimental(b,point,weekend).reason,"outside_experiment_session");
  assert.equal(ctx.evaluateExperimental(b,point,Date.parse("2026-12-28T22:00:30Z")).reason,"outside_experiment_session");
  const flat=fixture().map(x=>({...x,open:1.1,high:1.10001,low:1.09999,close:1.1}));
  assert.equal(ctx.evaluateExperimental(flat,point,now).reason,"volatility_outside_experiment_band");
  const future=fixture();future[63].candle_open=new Date(now).toISOString();
  assert.equal(ctx.evaluateExperimental(future,point,now).side,null);
});
function mockedHandler({armed=true,reviewed=false,wrongServer=false,rpcFailure=false,capacityBlocked=false}={}){
  let handler,queueCalls=0,claimCalls=0,reviewWrites=0,reads=[];
  const response=x=>new Response(JSON.stringify(x),{status:200});
  const FakeDate=class extends Date{static now(){return now;} constructor(...args){super(...(args.length?args:[now]));}};
  context({
    console,Request,Response,URL,TextEncoder,crypto:webcrypto,Date:FakeDate,
    Deno:{serve:f=>{handler=f},env:{get:k=>({SUPABASE_URL:"https://example.invalid",SUPABASE_SERVICE_ROLE_KEY:"mock",FXBOT_USER_ID:"mock-user",FXBOT_INGEST_TOKEN:"secret"}[k]||"")}},
    fetch:async(url,opts={})=>{
      const u=new URL(url),table=u.pathname.split("/").at(-1);reads.push(table);
      if(table==="bot_settings")return response([{mode:"automatic",environment:"demo",experimental_demo_enabled:armed,auto_trading_enabled:false,live_trading_enabled:false}]);
      if(table==="broker_connections")return response([{environment:"demo",broker_server:wrongServer?"Live":"FBS-Demo",account_login:"12345",account_currency:"USD",account_equity:20000,terminal_connected:true,connection_status:"connected",last_heartbeat_at:new Date(now).toISOString()}]);
      if(table==="market_candles")return response(fixture().reverse());
      if(table==="market_symbol_snapshots")return response([{point_size:point,captured_at:new Date(now).toISOString(),quote_time:new Date(now).toISOString()}]);
      if(table==="fxbot_stop_learning_evidence")return response([]);
      if(table==="fxbot_entry_learning_evidence")return response([]);
      if(table==="fxbot_learning_summary")return response([]);
      if(table==="fxbot_experiment_reviews"){if(opts.method==="POST"){reviewWrites++;return response({});}return response(reviewed||queueCalls>1?[{outcome:"queued",reason:"trend_pullback_confirmed"}]:[]);}
      if(table==="create_fxbot_experiment_order"){
        queueCalls++;const request=JSON.parse(opts.body);assert.equal(request.p_side,"buy");assert.equal(request.p_account_login,"12345");
        if(rpcFailure)return new Response("error",{status:500});
        if(capacityBlocked&&queueCalls===1)return response({queued:false,reason:"max_open_positions_reached"});
        return response({queued:true,order_id:"experimental-order",side:"buy",volume:.01});
      }
      if(table==="claim_fxbot_demo_order"){claimCalls++;return response({order_id:"authoritative-command",side:"sell",volume:.02});}
      throw Error("Unexpected call "+url);
    }
  });
  return {call:()=>handler(new Request("https://example.invalid/?account_login=12345&server=FBS-Demo&demo=true",{headers:{Authorization:"Bearer secret"}})),stats:()=>({queueCalls,claimCalls,reviewWrites,reads})};
}
test("armed demo poll queues and claims through existing RPC; command precedes producer diagnostics",async()=>{
  const mock=mockedHandler(),res=await mock.call(),raw=await res.text(),data=JSON.parse(raw);
  assert.equal(res.status,200);assert.equal(mock.stats().queueCalls,1);assert.equal(mock.stats().claimCalls,1);
  assert.equal(data.production.queued,true);assert.equal(data.command.order_id,"authoritative-command");
  assert.ok(raw.indexOf('"command"')<raw.indexOf('"production"'));
  assert.ok(!mock.stats().reads.includes("strategy_evaluations"));
});
test("paused, non-demo, and already reviewed experiments cannot queue; claim path still runs",async()=>{
  for(const config of [{armed:false},{wrongServer:true},{reviewed:true}]){
    const mock=mockedHandler(config),res=await mock.call();
    assert.equal(res.status,200);assert.equal(mock.stats().queueCalls,0);assert.equal(mock.stats().claimCalls,1);
  }
});
test("research producer failure cannot strand an existing queued diagnostic",async()=>{
  const mock=mockedHandler({rpcFailure:true}),res=await mock.call(),data=await res.json();
  assert.equal(res.status,200);assert.equal(data.production.reason,"producer_unavailable");
  assert.equal(mock.stats().claimCalls,1);
});
test("database experiment is default-off, atomic, risk-gated, one-candle and service-role only",()=>{
  const sql=readFileSync(new URL("../supabase/migrations/202612280001_experimental_demo_forward_trading.sql",import.meta.url),"utf8");
  assert.match(sql,/experimental_demo_enabled boolean not null default false/);
  assert.match(sql,/primary key\(user_id,candle_open\)/);
  assert.match(sql,/pg_advisory_xact_lock/);
  assert.match(sql,/v_broker\.broker_server|broker_server='FBS-Demo'/);
  assert.match(sql,/v_settings\.live_trading_enabled/);
  assert.match(sql,/v_broker\.open_positions<>0/);
  assert.match(sql,/minimum_lot_exceeds_risk_or_margin_budget/);
  assert.match(sql,/greatest\(10,v_cost\.slippage_points_per_side\)/);
  assert.match(sql,/v_settings\.daily_loss_limit_pct/);
  assert.match(sql,/o\.order_purpose='experiment'/);
  assert.match(sql,/security invoker/);
  assert.match(sql,/enable row level security/);
  assert.match(sql,/create_fxbot_experiment_order\(uuid,text,timestamptz,text,numeric,numeric,jsonb\) from public,anon,authenticated/);
  assert.match(sql,/grant execute on function public\.create_fxbot_experiment_order.*to service_role/);
  assert.match(sql,/v_experimental_enabled=true/);
  assert.match(sql,/order_ticket::text=o\.broker_ticket/);
  assert.match(sql,/security_invoker=true/);
});
test("feedback metrics are based only on reconciled closed experimental trades",()=>{
  const app=readFileSync(new URL("../public/app.js",import.meta.url),"utf8");
  const start=app.indexOf("function summarizeExperiment"),end=app.indexOf("function experimentReason",start),ctx=vm.createContext({});
  vm.runInContext(app.slice(start,end),ctx);
  const v=ctx.summarizeExperiment([
    {trade_status:"closed",closed_at:"2026-12-28T10:01:00Z",net_realized_pnl:2,commission:-.2,swap:0,fee:0,adverse_entry_slippage_pips:.2},
    {trade_status:"closed",closed_at:"2026-12-28T10:02:00Z",net_realized_pnl:-3,commission:-.3,swap:0,fee:0,adverse_entry_slippage_pips:.4},
    {trade_status:"open",net_realized_pnl:50,adverse_entry_slippage_pips:null}
  ]);
  assert.equal(v.closed,2);assert.equal(v.wins,1);assert.equal(v.net,-1);assert.equal(v.drawdown,3);assert.equal(v.costs,-.5);assert.ok(Math.abs(v.slippage-.3)<1e-9);
});

test("a fresh qualifying candle retries when a position closes; successful candles cannot duplicate",async()=>{
 const m=mockedHandler({capacityBlocked:true});
 assert.equal((await (await m.call()).json()).production.reason,"max_open_positions_reached");
 assert.equal(m.stats().reviewWrites,0);
 assert.equal((await (await m.call()).json()).production.queued,true);
 assert.equal((await (await m.call()).json()).production.reason,"candle_already_reviewed");
 assert.equal(m.stats().queueCalls,2);
});
test("broker equity migration preserves the user settings and portfolio guards",()=>{
 const sql=readFileSync(new URL("../supabase/migrations/202612300003_broker_equity_active_entries.sql",import.meta.url),"utf8");
 assert.match(sql,/v_allocation:=v_broker.account_equity/);
 assert.match(sql,/bc.account_equity,bc.account_equity/);
 assert.doesNotMatch(sql,/starting_balance_amount|starting_balance_currency|update public.bot_settings/i);
 assert.match(sql,/v_allocation\*v_settings.risk_per_trade_pct\/100/);
 assert.match(sql,/v_allocation\*v_settings.daily_loss_limit_pct\/100/);
 assert.match(sql,/v_margin_budget:=v_allocation-v_capacity.used_margin/);
 assert.match(sql,/v_portfolio_budget-v_existing_risk/);
 assert.match(sql,/p_features->>'entry_setup'='trend_continuation'/);
 assert.match(sql,/entry_feedback_v2/);
 assert.match(sql,/candle_already_reviewed/);
 assert.match(sql,/broker_server='FBS-Demo'/);
 assert.match(sql,/grant execute on function public.claim_fxbot_demo_order.*to service_role/);
});
