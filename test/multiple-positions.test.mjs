import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { webcrypto } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

const read=p=>readFileSync(new URL("../"+p,import.meta.url),"utf8");
const tele=stripTypeScriptTypes(read("supabase/functions/mt5-telemetry/index.ts"));
const instant=Date.parse("2026-12-29T09:00:30Z");
const now=new Date(instant).toISOString();
const base={login:12345,server:"FBS-Demo",currency:"USD",balance:20000,equity:20000,
  open_positions:2,is_demo:true,server_matches:true,terminal_connected:true,observed_at:instant/1000};
const exposure={execution_protocol:2,hedging_supported:true,exposure_valid:true,
  exposure_count:2,pending_orders:0,open_stop_risk_usd:1.12,open_fxbot_volume:.02,
  account_margin_used:23,exposure_observed_at:instant/1000};
async function submit(body){
  let handler,row,events;
  const FixedDate=class extends Date{static now(){return instant;} constructor(...a){super(...(a.length?a:[instant]));}};
  vm.runInContext(tele,vm.createContext({console,TextEncoder,Request,Response,crypto:webcrypto,Date:FixedDate,
    Deno:{serve:f=>{handler=f},env:{get:k=>({FXBOT_INGEST_TOKEN:"test",FXBOT_USER_ID:"mock",SUPABASE_URL:"https://example.invalid",SUPABASE_SERVICE_ROLE_KEY:"mock"}[k]||"")}},
    fetch:async (url,opts={})=>{
      if(url.includes("/fxbot_stop_events?")){events=JSON.parse(opts.body);return new Response(null,{status:201});}
      if(url.includes("/broker_connections?")){row=JSON.parse(opts.body);return new Response(null,{status:204});}
      if(url.includes("/equity_snapshots?"))return new Response(JSON.stringify([{id:"existing"}]),{status:200});
      throw Error("Unexpected fetch: "+url);
    }
  }));
  const response=await handler(new Request("https://example.invalid",{method:"POST",headers:{Authorization:"Bearer test"},body:JSON.stringify(body)}));
  return {status:response.status,row,events};
}
test("v2 MT5 heartbeat persists actual hedging capability, aggregate stop risk and margin",async()=>{
  const {status,row}=await submit({...base,...exposure});
  assert.equal(status,202);assert.equal(row.execution_protocol,2);assert.equal(row.hedging_supported,true);
  assert.equal(row.exposure_valid,true);assert.equal(row.exposure_observed_at,now);
  assert.equal(row.open_stop_risk_usd,1.12);assert.equal(row.open_fxbot_volume,.02);assert.equal(row.account_margin_used,23);
});
test("invalid, stale, inconsistent or missing v2 exposure never silently becomes legacy/zero",async()=>{
  for(const bad of [{exposure_count:1},{exposure_observed_at:instant/1000-16},{open_stop_risk_usd:-1},{open_fxbot_volume:0},
    {pending_orders:null},{hedging_supported:null},{account_margin_used:null},{exposure_valid:false}]){
    const {row}=await submit({...base,...exposure,...bad});
    assert.equal(row.execution_protocol,2);assert.equal(row.exposure_valid,false);
    assert.equal(row.open_stop_risk_usd,null);assert.equal(row.account_margin_used,null);
  }
});
test("legacy heartbeat clears multi-position capability; fresh zero exposure and netting are represented honestly",async()=>{
  const legacy=await submit({...base,open_positions:0});
  assert.equal(legacy.row.execution_protocol,1);assert.equal(legacy.row.exposure_valid,false);
  assert.equal(legacy.row.hedging_supported,false);
  const empty=await submit({...base,open_positions:0,...exposure,exposure_count:0,open_stop_risk_usd:0,open_fxbot_volume:0,account_margin_used:0,hedging_supported:false});
  assert.equal(empty.row.exposure_valid,true);assert.equal(empty.row.hedging_supported,false);
  const pending=await submit({...base,...exposure,pending_orders:1});
  assert.equal(pending.row.pending_orders,1);
});
test("dashboard distinguishes saved cap, legacy, hedging, netting, stale exposure and limit reached",()=>{
  const s=read("public/app.js"),fn=s.slice(s.indexOf("function experimentCapacity("),s.indexOf("async function loadExperiment("));
  const c=vm.createContext({});vm.runInContext(fn,c);
  const b={broker_server:"FBS-Demo",environment:"demo",connection_status:"connected",terminal_connected:true,
    last_heartbeat_at:now,open_positions:2,execution_protocol:2,exposure_valid:true,exposure_observed_at:now,hedging_supported:true,pending_orders:0};
  const f=(max,broker=b)=>c.experimentCapacity({max_open_positions:max},broker,instant);
  assert.match(f(5),/Saved limit: 5 · effective limit 5 · 2 open/);
  assert.match(f(2),/limit reached/);assert.match(f(3),/effective limit 3/);
  assert.match(f(5,{...b,execution_protocol:1,open_positions:0}),/current capacity 1.*update FXBotBridge/);
  assert.match(f(5,{...b,hedging_supported:false}),/netting account/);
  assert.match(f(5,{...b,exposure_observed_at:new Date(instant-16000).toISOString()}),/blocked until portfolio exposure/);
  assert.match(f(5,{...b,pending_orders:1}),/pending order requires reconciliation/);
});
test("migration guards queue and claim with saved cap, fresh post-fill exposure and combined risk/margin",()=>{
  const sql=read("supabase/migrations/202612290001_configurable_demo_position_capacity.sql");
  assert.match(sql,/when b.hedging_supported then s.max_open_positions else least\(1,s.max_open_positions\)/);
  assert.match(sql,/b.open_positions>=position_limit/);
  assert.match(sql,/awaiting_post_fill_exposure/);assert.match(sql,/b.exposure_observed_at<=now\(\)-interval '15 seconds'/);
  assert.match(sql,/not b.exposure_valid/);assert.match(sql,/b.pending_orders<>0/);
  assert.equal((sql.match(/select \* into v_capacity from public.fxbot_experiment_capacity/g)||[]).length,2);
  assert.equal((sql.match(/pg_advisory_xact_lock/g)||[]).length,2);
  assert.match(sql,/v_portfolio_budget-v_existing_risk/g);assert.match(sql,/v_margin_budget:=v_allocation-v_capacity.used_margin/g);
  assert.match(sql,/v_open_positions<v_capacity.position_limit/);
  assert.match(sql,/v_order.order_purpose='experiment'/);
  assert.match(sql,/'max_open_positions',v_position_limit/);assert.match(sql,/'portfolio_risk_budget',v_portfolio_budget/);
  assert.match(sql,/fxbot_experiment_capacity\(uuid,text\) from public,anon,authenticated/);
  assert.match(sql,/grant execute on function public.fxbot_experiment_capacity\(uuid,text\) to service_role/);
});
test("EA v0.120 uses actual MT5 hedging, count, stops and margin; legacy command stays one",()=>{
  const ea=read("mt5/FXBotBridge.mq5");
  assert.match(ea,/#property version\s+"0.132"/);
  assert.match(ea,/ACCOUNT_MARGIN_MODE_RETAIL_HEDGING/);
  assert.match(ea,/PositionGetInteger\(POSITION_MAGIC\)!=661218/);
  assert.match(ea,/ReadFxExposure\(existing_count/);
  assert.match(ea,/portfolio\?\(int\)StringToInteger\(JsonValue\(response,"max_open_positions"\)\):1/);
  assert.match(ea,/PositionsTotal\(\)>=position_limit \|\| OrdersTotal\(\)>0/);
  assert.match(ea,/combined_risk>MathMin\(risk_cap,local_remaining\)/);
  assert.match(ea,/used_margin\+required_margin>allocation/);
  assert.match(ea,/PositionsTotal\(\)!=existing_count \|\| OrdersTotal\(\)!=0/);
  assert.match(ea,/IsExpectedDemo\(\)/);
});

test("demo protection only tightens matching experiment stops and preserves the target",()=>{
 const src=readFileSync(new URL("../mt5/FXBotBridge.mq5",import.meta.url),"utf8");
 const body=src.slice(src.indexOf("bool ProtectionReady"),src.indexOf("void OnTimer"));
 for(const key of ["IsExpectedDemo()","ACCOUNT_MARGIN_MODE_RETAIL_HEDGING","FXBexp-v1-","POSITION_MAGIC)!=661218","sign*(next-sl)<step","PositionModify(ticket,next,tp)","SYMBOL_TRADE_FREEZE_LEVEL"])assert.ok(body.includes(key));
 assert.doesNotMatch(body,/PositionClose|g_trade.Buy|g_trade.Sell/);
});
test("version and ticket readback distinguish confirmation, failure and missing evidence",async()=>{
 const e={ticket:"1234567890123456789",at:instant/1000,side:"buy",previous_sl:1.01,requested_sl:1.03,observed_sl:1.03,entry_price:1.02,mark_price:1.04,take_profit:1.05,ok:true,retcode:10009,terminal_error:0};
 const x=await submit({...base,...exposure,ea_version:"0.132",protection_ready:true,stop_events:[e,{...e,ticket:"2",observed_sl:0},{...e,ticket:"3",ok:false},{...e,requested_sl:1}]});
 assert.equal(x.row.ea_version,"0.132");assert.equal(x.row.protection_ready,true);
 assert.deepEqual(x.events.map(t=>t.result),["verified","unconfirmed","failed"]);
 assert.equal(x.events[0].ticket,e.ticket);
 assert.equal((await submit({...base,...exposure})).row.ea_version,null);
});
