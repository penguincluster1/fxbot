import {readFileSync} from "node:fs";
import {stripTypeScriptTypes} from "node:module";
import {webcrypto} from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
const read=p=>readFileSync(new URL("../"+p,import.meta.url),"utf8");
const source=read("supabase/functions/mt5-execution/index.ts");
const script=stripTypeScriptTypes(source.replace(/^import .*;\s*/,"").replace("export function evaluateExperimental","function evaluateExperimental"));
const now=Date.parse("2026-12-30T10:00:30Z"),step=300000,point=.00001;
const c=vm.createContext({Deno:{serve:()=>{}},TextEncoder});vm.runInContext(script,c);
const e=(side,challenger,over={})=>({side,challenger,baseline_closed:30,challenger_closed:35,paired_days:9,
 mean_delta_r:.3,sd_delta_r:.03,challenger_mean_r:.4,baseline_max_dd_r:.8,challenger_max_dd_r:.4,...over});
function choices(stats,side){return Array.from({length:1000},(_,i)=>c.stopLearningArm(stats,side,new Date(now+i*step).toISOString(),"test-user"));}
test("initial stop learning has three bounded ATR variants and stable independent BUY and SELL preferences",()=>{
 const a=choices([e("buy","tight"),e("sell","wide")],"buy");
 const b=choices([e("buy","tight"),e("sell","wide")],"sell");
 assert.ok(a.every(x=>x.stop_phase==="evidence_weighted"&&x.stop_evidence.preferred==="tight"));
 assert.ok(b.every(x=>x.stop_phase==="evidence_weighted"&&x.stop_evidence.preferred==="wide"));
 assert.ok(a.filter(x=>x.stop_arm==="tight").length>620);
 assert.ok(b.filter(x=>x.stop_arm==="wide").length>620);
 for(const arm of ["tight","baseline","wide"])assert.ok(a.filter(x=>x.stop_comparison&&x.stop_arm===arm).length>100);
 assert.ok([...a,...b].every(x=>[1,1.25,1.5].includes(x.stop_atr)));
 assert.ok(choices([e("buy","tight")],"sell").every(x=>x.stop_phase==="collecting_evidence"));
});
test("no promotion for insufficient samples, excessive drawdown, negative returns or noisy results",()=>{
 for(const over of [{baseline_closed:19},{challenger_closed:19},{paired_days:4},{mean_delta_r:.04},{sd_delta_r:1},
  {challenger_mean_r:-.1},{challenger_max_dd_r:1.1},{sd_delta_r:null}]){
   const x=choices([e("buy","wide",over)],"buy");
   assert.ok(x.every(y=>y.stop_phase==="collecting_evidence"));
   assert.ok(x.filter(y=>!y.stop_comparison).every(y=>y.stop_arm==="baseline"));
 }
 const best=choices([e("buy","tight",{mean_delta_r:.1}),e("buy","wide",{mean_delta_r:.3})],"buy");
 assert.ok(best.every(y=>y.stop_evidence.preferred==="wide"));
});
function fixture(side){
 const base=1.1,end=Math.floor(now/step)*step;
 const b=Array.from({length:64},(_,i)=>{const close=base+i*.00002;return {candle_open:new Date(end-(64-i)*step).toISOString(),open:close-.00002,close,high:close+.00007,low:close-.00008};});
 const p=b[62],l=b[63];p.low-=.0002;l.open=p.close-.00009;l.close=p.high+.00002;l.high=l.close+.00002;l.low=l.open-.00002;
 if(side==="sell")for(const row of b){const h=row.high,lo=row.low;row.open=2*base-row.open;row.close=2*base-row.close;row.high=2*base-lo;row.low=2*base-h;}
 return b;
}
function userFor(side,kind,arm,stats){
 const candle=fixture(side).at(-1).candle_open;
 for(let i=0;i<30000;i++){
   const user="stop-test-"+i,entry=c.entryLearningArm([],side,candle,user),stop=c.stopLearningArm(stats,side,candle,user),exit=c.learningArm([],side,candle,user);
   if(kind==="entry"&&entry.entry_comparison)return user;
   if(!entry.entry_comparison&&kind==="stop"&&stop.stop_comparison&&stop.stop_arm===arm)return user;
   if(!entry.entry_comparison&&!stop.stop_comparison&&kind==="exit"&&exit.learning_comparison)return user;
   if(!entry.entry_comparison&&!stop.stop_comparison&&kind==="exploit"&&!exit.learning_comparison)return user;
 }throw Error("No fixture assignment");
}
async function poll(side,kind,arm,{stats=[],block=false,unavailable=false}={}){
 const user=userFor(side,kind,arm,stats),b=fixture(side),FixedDate=class extends Date{static now(){return now;}constructor(...x){super(...(x.length?x:[now]));}};
 let handler,queue,review,exitReads=0,stopReads=0,claimCalls=0;
 const response=x=>new Response(JSON.stringify(x),{status:200});
 const ctx=vm.createContext({console,TextEncoder,crypto:webcrypto,Request,Response,URL,Date:FixedDate,
 Deno:{serve:f=>handler=f,env:{get:k=>({FXBOT_USER_ID:user,FXBOT_INGEST_TOKEN:"token",SUPABASE_SERVICE_ROLE_KEY:"mock",SUPABASE_URL:"https://example.invalid"}[k]||"")}},
 fetch:async(url,opt={})=>{
   const t=new URL(url).pathname.split("/").at(-1);
   if(t==="bot_settings"){assert.ok(!opt.method||opt.method==="GET");return response([{mode:"automatic",environment:"demo",experimental_demo_enabled:true,auto_trading_enabled:false,live_trading_enabled:false}]);}
   if(t==="broker_connections")return response([{environment:"demo",broker_server:"FBS-Demo",account_login:"12345",account_currency:"USD",account_equity:20000,terminal_connected:true,connection_status:"connected",last_heartbeat_at:new Date(now).toISOString()}]);
   if(t==="market_candles")return response([...b].reverse());
   if(t==="market_symbol_snapshots")return response([{point_size:point,captured_at:new Date(now).toISOString(),quote_time:new Date(now).toISOString()}]);
   if(t==="fxbot_entry_learning_evidence")return response([]);
   if(t==="fxbot_stop_learning_evidence"){stopReads++;return unavailable?new Response("error",{status:500}):response(stats);}
   if(t==="fxbot_learning_summary"){exitReads++;return response([]);}
   if(t==="fxbot_experiment_reviews"){if(opt.method==="POST"){review=JSON.parse(opt.body);return response({});}return response([]);}
   if(t==="create_fxbot_experiment_order"){queue=JSON.parse(opt.body);return response(block?{queued:false,reason:"minimum_lot_exceeds_risk_or_margin_budget",risk_budget_usd:.625,minimum_lot_risk_usd:.74}:{queued:true});}
   if(t==="claim_fxbot_demo_order"){claimCalls++;return response(null);}
   throw Error("Unexpected "+url);
 }});
 vm.runInContext(script,ctx);
 const r=await handler(new Request("https://example.invalid/?account_login=12345&server=FBS-Demo&demo=true",{headers:{Authorization:"Bearer token"}}));
 assert.equal(r.status,200);return {queue,review,exitReads,stopReads,claimCalls,body:await r.json()};
}
test("all stop arms use the existing queue RPC with actual ATR distances and fixed exit in comparison",async()=>{
 for(const side of ["buy","sell"])for(const [arm,mult] of [["tight",1],["baseline",1.25],["wide",1.5]]){
   const a=await poll(side,"stop",arm),f=a.queue.p_features;
   assert.equal(a.queue.p_side,side);assert.equal(f.stop_arm,arm);assert.equal(f.stop_comparison,true);
   assert.equal(a.queue.p_stop_points,Math.ceil(mult*f.atr_points));assert.equal(f.stop_requested_points,a.queue.p_stop_points);
   assert.equal(a.queue.p_target_points,Math.ceil(1.9*f.atr_points));assert.equal(f.learning_phase,"stop_control");
   assert.equal(f.learning_comparison,false);assert.equal(f.entry_comparison,false);assert.equal(a.exitReads,0);
 }
});
test("entry and exit comparison controls retain baseline stops; supported initial stop is usable outside both controls",async()=>{
 const stats=[e("buy","wide")];
 const entry=await poll("buy","entry","baseline",{stats});
 assert.equal(entry.queue.p_features.stop_phase,"entry_control");assert.equal(entry.queue.p_features.stop_atr,1.25);assert.equal(entry.stopReads,0);
 const exit=await poll("buy","exit","baseline",{stats});
 assert.equal(exit.queue.p_features.stop_phase,"exit_control");assert.equal(exit.queue.p_features.stop_atr,1.25);
 assert.equal(exit.queue.p_features.learning_comparison,true);assert.equal(exit.queue.p_features.stop_comparison,false);
 const exploit=await poll("buy","exploit","wide",{stats});
 assert.equal(exploit.queue.p_features.stop_atr,1.5);assert.equal(exploit.queue.p_features.stop_comparison,false);
});
test("wide stop minimum-lot risk block is recorded, no retry or settings update; missing feedback falls back",async()=>{
 const x=await poll("buy","stop","wide",{block:true});
 assert.equal(x.body.production.queued,false);assert.equal(x.review.reason,"minimum_lot_exceeds_risk_or_margin_budget");
 assert.equal(x.review.features.stop_arm,"wide");assert.equal(x.review.features.minimum_lot_risk_usd,.74);assert.equal(x.claimCalls,1);
 const y=await poll("buy","exploit","baseline",{unavailable:true});
 assert.equal(y.queue.p_features.stop_atr,1.25);assert.equal(y.queue.p_features.stop_comparison,false);
});
test("stop observations use actual matched trades, controlled paired days and drawdown; sizing guards stay intact",()=>{
 const sql=read("supabase/migrations/202612300002_demo_stop_feedback.sql"),risk=read("supabase/migrations/202612290001_configurable_demo_position_capacity.sql");
 assert.equal((sql.match(/security_invoker=true/g)||[]).length,3);
 assert.match(sql,/p.trade_status='closed'/);assert.match(sql,/p.estimated_exit_category='at_or_beyond_stop'/);
 assert.match(sql,/p.side=r.side/);assert.match(sql,/p.requested_price-p.stop_loss/);
 assert.match(sql,/r.features->'entry_comparison'='false'/);assert.match(sql,/r.features->'learning_comparison'='false'/);
 assert.match(sql,/group by o.user_id,o.side,o.entry_arm/);assert.match(sql,/count\(\*\) filter\(where net_r is null\)=0/);
 assert.match(sql,/max\(peak_challenger-cumulative_challenger\)/);assert.doesNotMatch(sql,/insert into|update public|delete from/i);
 assert.match(risk,/v_budget:=least\(v_allocation\*v_settings.risk_per_trade_pct\/100,v_portfolio_budget-v_existing_risk\)/);
 assert.match(risk,/v_allowed_volume<v_quote.volume_min/);assert.match(risk,/minimum_lot_exceeds_risk_or_margin_budget/);
 assert.match(risk,/v_volume\*v_per_lot>v_budget/);
});
