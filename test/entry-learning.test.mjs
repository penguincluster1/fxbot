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
function bars(reclaimOnly=false,reverse=false){
  const base=1.1,end=Math.floor(now/step)*step;
  const b=Array.from({length:64},(_,i)=>{const c=base+i*.00002;return {candle_open:new Date(end-(64-i)*step).toISOString(),open:c-.00002,high:c+.00007,low:c-.00008,close:c};});
  const p=b[62],l=b[63];p.low-=.00020;
  l.open=p.close-.00009;l.close=reclaimOnly?p.close+.00004:p.high+.00002;l.high=l.close+.00002;l.low=l.open-.00002;
  if(reverse)for(const row of b){const h=row.high,lo=row.low;row.open=2*base-row.open;row.close=2*base-row.close;row.high=2*base-lo;row.low=2*base-h;}
  return b;
}
const c=vm.createContext({Deno:{serve:()=>{}},TextEncoder});vm.runInContext(script,c);
test("both BUY and SELL evaluate distinct breakout and stronger-body reclaim candidates",()=>{
  for(const reverse of [false,true]){
    const b=c.evaluateExperimental(bars(false,reverse),point,now);
    assert.equal(b.side,reverse?"sell":"buy");assert.equal(b.features.entry_baseline_signal,true);assert.equal(b.features.entry_reclaim_signal,true);
    const r=c.evaluateExperimental(bars(true,reverse),point,now);
    assert.equal(r.side,null);assert.equal(r.features.entry_side,reverse?"sell":"buy");
    assert.equal(r.features.entry_opportunity,true);assert.equal(r.features.entry_baseline_signal,false);assert.equal(r.features.entry_reclaim_signal,true);
  }
});
const e=(side,delta,other={})=>({side,baseline_closed:30,reclaim_closed:32,paired_days:8,mean_delta_r:delta,sd_delta_r:.03,baseline_mean_r:.3,reclaim_mean_r:.3+delta,...other});
function decisions(stats,side){return Array.from({length:1000},(_,i)=>c.entryLearningArm(stats,side,new Date(now+i*step).toISOString(),"test-user"));}
test("BUY and SELL never pool evidence and independently favor their supported rule",()=>{
 const stats=[e("buy",.20),e("sell",-.20)];
 const b=decisions(stats,"buy"),s=decisions(stats,"sell");
 assert.ok(b.every(x=>x.entry_phase==="evidence_weighted"&&x.entry_evidence.preferred==="reclaim"));
 assert.ok(s.every(x=>x.entry_phase==="evidence_weighted"&&x.entry_evidence.preferred==="breakout"));
 assert.ok(b.filter(x=>x.entry_arm==="reclaim").length>740);
 assert.ok(s.filter(x=>x.entry_arm==="breakout").length>740);
 assert.ok(b.filter(x=>x.entry_comparison&&x.entry_arm==="breakout").length>140);
 assert.ok(s.filter(x=>x.entry_comparison&&x.entry_arm==="reclaim").length>140);
 assert.ok(decisions([e("buy",.2)],"sell").every(x=>x.entry_phase==="collecting_evidence"));
});
test("entry preferences cannot promote small, uncertain, negative, or unpaired samples",()=>{
 for(const stats of [[e("buy",.3,{baseline_closed:19})],[e("buy",.3,{paired_days:4})],
   [e("buy",.05,{sd_delta_r:1})],[e("buy",.2,{reclaim_mean_r:-.1,baseline_mean_r:-.3})],
   [e("buy",.3,{sd_delta_r:null})]]){
   assert.ok(decisions(stats,"buy").every(x=>x.entry_phase==="collecting_evidence"));
 }
});
function findUser(side,arm,comp){
 const candle=bars().at(-1).candle_open;
 for(let i=0;i<10000;i++){const user="mock-user-"+i;const x=c.entryLearningArm([],side,candle,user);if(x.entry_arm===arm&&x.entry_comparison===comp&&(comp||!c.stopLearningArm([],side,candle,user).stop_comparison))return user;}
 throw Error("assignment not found");
}
async function poll({side="buy",arm="reclaim",comparison=true,reclaimOnly=true}={}){
 const user=findUser(side,arm,comparison),fixture=bars(reclaimOnly,side==="sell");
 const FixedDate=class extends Date{static now(){return now;}constructor(...x){super(...(x.length?x:[now]));}};
 let handler,queue,review,exitReads=0;
 const response=x=>new Response(JSON.stringify(x),{status:200});
 const ctx=vm.createContext({console,TextEncoder,crypto:webcrypto,Request,Response,URL,Date:FixedDate,
  Deno:{serve:f=>handler=f,env:{get:k=>({FXBOT_USER_ID:user,FXBOT_INGEST_TOKEN:"token",SUPABASE_SERVICE_ROLE_KEY:"mock",SUPABASE_URL:"https://example.invalid"}[k]||"")}},
  fetch:async(url,opt={})=>{
    const t=new URL(url).pathname.split("/").at(-1);
    if(t==="bot_settings")return response([{mode:"automatic",environment:"demo",experimental_demo_enabled:true,auto_trading_enabled:false,live_trading_enabled:false}]);
    if(t==="broker_connections")return response([{environment:"demo",broker_server:"FBS-Demo",account_login:"12345",account_currency:"USD",account_equity:20000,terminal_connected:true,connection_status:"connected",last_heartbeat_at:new Date(now).toISOString()}]);
    if(t==="market_candles")return response([...fixture].reverse());
    if(t==="market_symbol_snapshots")return response([{point_size:point,captured_at:new Date(now).toISOString(),quote_time:new Date(now).toISOString()}]);
    if(t==="fxbot_stop_learning_evidence")return response([]);
    if(t==="fxbot_entry_learning_evidence")return response([]);
    if(t==="fxbot_learning_summary"){exitReads++;return response([]);}
    if(t==="fxbot_experiment_reviews"){if(opt.method==="POST"){review=JSON.parse(opt.body);return response({});}return response([]);}
    if(t==="create_fxbot_experiment_order"){queue=JSON.parse(opt.body);return response({queued:true});}
    if(t==="claim_fxbot_demo_order")return response(null);
    throw Error("Unexpected "+url);
  }});
 vm.runInContext(script,ctx);
 const r=await handler(new Request("https://example.invalid/?account_login=12345&server=FBS-Demo&demo=true",{headers:{Authorization:"Bearer token"}}));
 assert.equal(r.status,200);return {queue,review,exitReads,body:await r.json()};
}
test("assigned reclaim can queue a real independent BUY or SELL candidate, with same stop and fixed exit for control",async()=>{
 for(const side of ["buy","sell"]){
   const x=await poll({side,arm:"reclaim",comparison:true});
   assert.equal(x.queue.p_side,side);const f=x.queue.p_features;
   assert.equal(f.entry_policy,"entry_feedback_v2");assert.equal(f.entry_arm,"reclaim");assert.equal(f.entry_comparison,true);
   assert.equal(f.learning_phase,"entry_control");assert.equal(f.learning_comparison,false);
   assert.equal(x.queue.p_stop_points,Math.ceil(1.25*f.atr_points));assert.equal(x.queue.p_target_points,Math.ceil(1.9*f.atr_points));
   assert.equal(x.exitReads,0);
 }
});
test("assigned breakout WAIT records zero-trade evidence, while noncomparison keeps exit learning",async()=>{
 const w=await poll({side:"sell",arm:"breakout",comparison:true});
 assert.equal(w.queue,undefined);assert.equal(w.review.reason,"entry_variant_wait");assert.equal(w.review.outcome,"no_signal");
 assert.equal(w.review.features.entry_side,"sell");assert.equal(w.review.features.entry_comparison,true);
 const b=await poll({side:"buy",arm:"breakout",comparison:false,reclaimOnly:false});
 assert.equal(b.queue.p_side,"buy");assert.equal(b.exitReads,1);assert.equal(b.queue.p_features.learning_policy,"exit_feedback_v1");
});
test("entry evidence uses genuine broker-linked outcomes and settled paired days only",()=>{
 const sql=read("supabase/migrations/202612300001_demo_entry_feedback.sql");
 assert.equal((sql.match(/security_invoker=true/g)||[]).length,3);
 assert.match(sql,/r.reason='entry_variant_wait'/);assert.match(sql,/p.trade_status='closed'/);assert.match(sql,/p.side=r.features->>'entry_side'/);
 assert.match(sql,/observation_status in \('wait','blocked','no_fill'\) then 0::numeric/);
 assert.match(sql,/having count\(\*\) filter\(where net_r is null\)=0/);assert.match(sql,/group by user_id,side/);
 assert.match(sql,/stddev_samp\(reclaim_mean-baseline_mean\)/);
 assert.match(sql,/from public,anon,authenticated/);assert.doesNotMatch(sql,/insert into|update public|delete from/i);
});

test("continuation-only setups work in both directions without a new pullback",()=>{
  for(const reverse of [false,true]){
    const b=bars(false,false);
    for(const x of b.slice(-4,-1)){x.open=x.close-.000005;x.low=x.close-.000006;x.high=x.close+.000008;}
    const last=b.at(-1),prev=b.at(-2);
    last.open=prev.close+.000002;last.close=prev.high+.00004;last.high=last.close+.000004;last.low=last.open-.000004;
    if(reverse)for(const x of b){const h=x.high,l=x.low;x.open=2.2-x.open;x.close=2.2-x.close;x.high=2.2-l;x.low=2.2-h;}
    const r=c.evaluateExperimental(b,point,now);
    assert.equal(r.features.entry_baseline_signal,false,JSON.stringify(r));
    assert.equal(r.features.entry_continuation_signal,true,JSON.stringify(r));
    assert.equal(r.features.entry_side,reverse?"sell":"buy");
    assert.equal(r.features.entry_pullback_reclaim_signal,false);
    const chosen=Array.from({length:500},(_,i)=>c.entryLearningArm([],r.features.entry_side,b.at(-1).candle_open,"test"+i,true));
    assert.ok(chosen.filter(x=>!x.entry_comparison).every(x=>x.entry_arm==="reclaim"));
    assert.ok(chosen.some(x=>x.entry_comparison&&x.entry_arm==="breakout"));
  }
});

test("sampled path gates tighter stops and short targets independently",()=>{
 const win={samples:15,net_realized_pnl:2,stop_control:true,stop_arm:"baseline",mae:1,stop_pips:4};
 const wins=Array(10).fill(win);
 assert.equal(c.motionSupports(wins,"stop"),true);
 assert.equal(c.motionSupports(wins.map(x=>({...x,mae:3.5})),"stop"),false);
 const target={samples:15,target_control:true,target_arm:"baseline",target_pips:5,mfe:5};
 const data=Array.from({length:20},(_,i)=>({...target,net_realized_pnl:i<10?1:-1}));
 assert.equal(c.motionSupports(data,"target"),true);
 assert.equal(c.motionSupports(data.map(x=>({...x,mfe:2})),"target"),false);
 assert.equal(c.motionSupports(data.map(x=>({...x,samples:0})),"target"),false);
});
test("context uses closed UTC buckets, detects gaps, conflicts and weak breaks",()=>{
 const fixture=bars();const f={entry_side:"buy",entry_setup:"breakout",atr_points:20};
 const run=b=>c.entryContext(b,point,f);
 assert.equal(run(fixture).quality_block,null);
 assert.equal(run(fixture.filter((_,i)=>i!==40)).quality_block,"higher_timeframe_incomplete");
 assert.equal(c.entryContext(fixture,point,{...f,entry_side:"sell"}).quality_block,"higher_timeframe_conflict");
 fixture.at(-1).high+=.00015;
 assert.equal(run(fixture).quality_block,"weak_breakout");
 fixture.at(-1).high+=.0005;
 assert.equal(run(fixture).quality_block,"volatility_spike");
});
