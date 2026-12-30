import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
const read=p=>readFileSync(new URL("../"+p,import.meta.url),"utf8");
const source=read("supabase/functions/mt5-execution/index.ts");
const script=stripTypeScriptTypes(source.replace(/^import .*;\s*/,"").replace("export function evaluateExperimental","function evaluateExperimental"));
const ctx=vm.createContext({Deno:{serve:()=>{}},TextEncoder});vm.runInContext(script,ctx);
const step=300000,point=.00001,now=Date.parse("2026-12-30T00:30:30Z");
function bars(missing){
 const end=Math.floor(now/step)*step;
 const rows=Array.from({length:66},(_,i)=>{
   const t=end-(66-i)*step,c=1.06+i*.00002;
   return {candle_open:new Date(t).toISOString(),open:c-.00002,high:c+.00007,low:c-.00008,close:c};
 }).filter(b=>b.candle_open!==missing);
 const p=rows.at(-2),l=rows.at(-1);p.low-=.00020;l.open=p.close-.00003;l.close=p.high+.00010;l.high=l.close+.00002;l.low=l.open-.00003;
 return rows;
}
test("rollover-only gap uses genuine candles and remains eligible, active-session gap blocks",()=>{
 const okay=ctx.evaluateExperimental(bars("2026-12-29T22:00:00.000Z"),point,now);
 assert.equal(okay.side,"buy",JSON.stringify(okay));assert.equal(okay.features.rollover_gaps,1);
 assert.equal(ctx.evaluateExperimental(bars("2026-12-29T20:00:00.000Z"),point,now).reason,"invalid_or_gapped_history");
 assert.equal(ctx.evaluateExperimental(bars("2026-12-30T00:20:00.000Z"),point,now).reason,"invalid_or_gapped_history");
 assert.equal(ctx.excludedRolloverGap(Date.parse("2026-12-29T20:55:00Z"),Date.parse("2026-12-30T00:00:00Z")),true);
 assert.equal(ctx.excludedRolloverGap(Date.parse("2026-12-29T20:50:00Z"),Date.parse("2026-12-30T00:00:00Z")),false);
});
const row=(arm,n,mean,sd,scope="all")=>({scope,arm,comparison_n:n,comparison_mean_r:mean,comparison_sd_r:sd});
function choices(stats,side="buy"){return Array.from({length:500},(_,i)=>ctx.learningArm(stats,side,new Date(now+i*step).toISOString(),"test-user"));}
test("low sample or statistically ambiguous feedback never promotes a variant",()=>{
 for(const data of [[],[row("baseline",19,-1,.1),row("short_target",200,1,.1)],[row("baseline",30,0,1),row("short_target",30,.12,1)]]){
   const x=choices(data);assert.ok(x.every(y=>y.learning_phase==="collecting_evidence"));
   assert.ok(x.filter(y=>y.learning_comparison).length>240);
   assert.ok(x.some(y=>y.learning_arm==="short_target"));assert.ok(x.some(y=>y.learning_arm==="baseline"));
 }
});
test("learning prefers evidence-supported arm but preserves fixed comparison and bounded exits",()=>{
 const data=[row("baseline",40,-.2,.2),row("short_target",40,.4,.2)];
 const x=choices(data);assert.ok(x.every(y=>y.learning_phase==="evidence_weighted"));
 assert.ok(x.filter(y=>y.learning_arm==="short_target").length>300);
 assert.ok(x.filter(y=>y.learning_comparison&&y.learning_arm==="baseline").length>100);
 assert.ok(x.every(y=>[1.6,1.9].includes(y.learning_target_atr)));
 const bySide=data.concat([row("baseline",30,.8,.2,"sell"),row("short_target",30,-.1,.2,"sell")]);
 assert.ok(choices(bySide,"sell").every(y=>y.learning_evidence.scope==="sell"&&y.learning_evidence.preferred==="baseline"));
});
test("feedback views derive only from actual reconciled closed outcomes and fixed comparison assignments",()=>{
 const sql=read("supabase/migrations/202612290002_demo_exit_feedback.sql");
 assert.match(sql,/p.trade_status='closed'/);assert.match(sql,/p.position_identifier is not null/);
 assert.match(sql,/p.net_realized_pnl\/nullif/);assert.match(sql,/seq<=200/);
 assert.match(sql,/comparison_eligible and estimated_entry_risk_usd>0/);
 assert.equal((sql.match(/security_invoker=true/g)||[]).length,2);
 assert.match(sql,/from public,anon,authenticated/);
 assert.match(source,/decision.targetPoints=Math.ceil/);assert.match(source,/decision.stopPoints=Math.ceil\(1.25\*Number\(decision.features.atr_points\)\)/);
});
test("latest genuine EURUSD bars precede repair and historical backfill",()=>{
 const ea=read("mt5/FXBotBridge.mq5");
 const f=ea.slice(ea.indexOf("void SendCandleBatch()"),ea.indexOf("void SendDealBatch()"));
 assert.ok(f.indexOf("SendEurusdHistory(1,24")<f.indexOf("SendEurusdHistory(g_recent_repair_shift,24"));
 assert.ok(f.indexOf("SendEurusdHistory(g_recent_repair_shift,24")<f.indexOf("iBarShift("));
 assert.match(ea,/utc_open\+300>TimeGMT\(\)/);assert.match(ea,/g_recent_repair_shift>97/);
 assert.match(ea,/#property version\s+"0.130"/);
});
