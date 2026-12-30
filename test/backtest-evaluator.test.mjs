import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";

const source=readFileSync(new URL("../supabase/functions/backtest-evaluate/index.ts",import.meta.url),"utf8");
const code=stripTypeScriptTypes(source.replace(/^import .*;\s*/,""));
const strategies=["sma_10_30_atr","ema_8_21_atr","rsi_14_reentry","ema_rsi_pullback_atr"];
let seed=12345;
const random=()=>((seed=(1664525*seed+1013904223)>>>0)/2**32);
const bars=Array.from({length:15000},(_,i)=>{
  const previous=i===0?1.085:0; // close values are assigned in the loop below
  return {candle_open:new Date(Date.UTC(2026,10,1)+i*300000).toISOString(),open:previous,close:previous,high:previous,low:previous,spread_points:5+Math.floor(random()*12)};
});
let price=1.085;
for(const bar of bars){
  bar.open=price;bar.close=price+(random()-.5)*.0007;
  bar.high=Math.max(bar.open,bar.close)+random()*.00012;
  bar.low=Math.min(bar.open,bar.close)-random()*.00012;
  price=bar.close;
}
const point=.00001;
const cost={point_size:point,tick_size:point,tick_value_account_currency:1,volume_min:.01,volume_max:10,volume_step:.01,commission_per_lot_round_turn:0,slippage_points_per_side:1,swap_long_per_lot_per_24h:-1,swap_short_per_lot_per_24h:1,swap_multipliers:{wednesday:3},broker_utc_offset_seconds:7200};
const risk={capital:250,risk_pct:.25,max_drawdown_pct:10};

function context(overrides={}){
  const ctx=vm.createContext({Deno:{serve:()=>{}},...overrides});
  vm.runInContext(code,ctx);
  return ctx;
}
const mean=a=>a.reduce((s,x)=>s+x,0)/a.length;
function ema(a,p){
  let v=mean(a.slice(0,p)),alpha=2/(p+1);
  for(const x of a.slice(p))v=alpha*x+(1-alpha)*v;
  return v;
}
function rsi(a){
  const d=a.slice(1).map((x,i)=>x-a[i]).slice(-14);
  const g=mean(d.map(x=>Math.max(0,x))),l=mean(d.map(x=>Math.max(0,-x)));
  return l===0?100:100-100/(1+g/l);
}
// Independent, allocation-heavy reference for the intended contiguous history.
function referenceSignal(name,history){
  if(history.length<15)return null;
  const c=history.map(b=>b.close);
  const a=mean(history.slice(-14).map((b,i)=>{
    const prev=history[history.length-15+i].close;
    return Math.max(b.high-b.low,Math.abs(b.high-prev),Math.abs(b.low-prev));
  }))/point;
  if(!a||!Number.isFinite(a))return null;
  if(name==="sma_10_30_atr"&&c.length>=32){
    const f=mean(c.slice(-10)),s=mean(c.slice(-30)),fp=mean(c.slice(-11,-1)),sp=mean(c.slice(-31,-1));
    if(fp<=sp&&f>s)return {side:"buy",sl:a*1.5,tp:a*2};
    if(fp>=sp&&f<s)return {side:"sell",sl:a*1.5,tp:a*2};
  }
  if(name==="ema_8_21_atr"&&c.length>=36){
    const f=ema(c,8),s=ema(c,21),fp=ema(c.slice(0,-1),8),sp=ema(c.slice(0,-1),21);
    if(fp<=sp&&f>s)return {side:"buy",sl:a*1.5,tp:a*2};
    if(fp>=sp&&f<s)return {side:"sell",sl:a*1.5,tp:a*2};
  }
  if(name==="rsi_14_reentry"&&c.length>=17){
    const now=rsi(c),prev=rsi(c.slice(0,-1));
    if(prev<30&&now>=30)return {side:"buy",sl:a*1.25,tp:a*1.5};
    if(prev>70&&now<=70)return {side:"sell",sl:a*1.25,tp:a*1.5};
  }
  if(name==="ema_rsi_pullback_atr"&&c.length>=65){
    const fast=ema(c,20),slow=ema(c,50),prevFast=ema(c.slice(0,-1),20),prevSlow=ema(c.slice(0,-1),50);
    const now=rsi(c),prev=rsi(c.slice(0,-1)),close=c.at(-1);
    if(fast>slow&&prevFast>=prevSlow&&close>slow&&prev<40&&now>=40)return {side:"buy",sl:a,tp:a*1.5};
    if(fast<slow&&prevFast<=prevSlow&&close<slow&&prev>60&&now<=60)return {side:"sell",sl:a,tp:a*1.5};
  }
  return null;
}
function referenceLookup(segment,warmup,name){
  const full=warmup.concat(segment);
  return i=>referenceSignal(name,full.slice(Math.max(0,warmup.length+i+1-250),warmup.length+i+1));
}

test("bounded signals match the reference on all strategies, including the 250-bar boundary",()=>{
  const ctx=context();
  for(const name of strategies){
    for(const [segment,warmup] of [[bars.slice(0,500),[]],[bars.slice(500,5000),bars.slice(0,500)]]){
      const lookup=ctx.signalLookup(segment,warmup,name,point),reference=referenceLookup(segment,warmup,name);
      let count=0;
      for(let i=0;i<segment.length;i++){
        const expected=reference(i);
        if(expected)count++;
        assert.equal(JSON.stringify(lookup(i)),JSON.stringify(expected),name+" at "+i);
        assert.equal(JSON.stringify(lookup(i)),JSON.stringify(expected),"cached "+name+" at "+i);
      }
      assert.ok(count>0,name+" had no reference signals");
    }
  }
});

test("shared signal cache preserves all trade records under normal and stressed costs",()=>{
  const ctx=context(),warmup=bars.slice(0,500),segment=bars.slice(500,5000);
  const stressed=segment.map(b=>({...b,spread_points:b.spread_points+5})),stressCost={...cost,slippage_points_per_side:3};
  for(const name of strategies){
    const lookup=ctx.signalLookup(segment,warmup,name,point);
    assert.equal(JSON.stringify(ctx.runSegment(segment,warmup,name,cost,risk,lookup)),
      JSON.stringify(ctx.runSegment(segment,warmup,name,cost,risk,referenceLookup(segment,warmup,name))));
    assert.equal(JSON.stringify(ctx.runSegment(stressed,warmup,name,stressCost,risk,lookup)),
      JSON.stringify(ctx.runSegment(stressed,warmup,name,stressCost,risk,referenceLookup(segment,warmup,name))));
  }
});

test("authenticated 15k-candle handler saves a single versioned run and returns matching metadata",async()=>{
  let handler,saved;
  const id="12345678-1234-4234-8234-123456789abc";
  const response=x=>new Response(JSON.stringify(x),{status:200});
  const ctx=context({
    console,Response,Request,
    Deno:{serve:fn=>{handler=fn},env:{get:key=>key==="SUPABASE_URL"?"https://example.invalid":"mock-key"}},
    fetch:async(url,opts)=>{
      if(url.includes("/auth/v1/user"))return response({id:"mock-user"});
      const u=new URL(url),table=u.pathname.split("/").at(-1);
      if(table==="broker_connections")return response([{environment:"demo",broker_server:"FBS-Demo",account_currency:"USD",account_equity:20000}]);
      if(table==="bot_settings")return response([{starting_balance_amount:250,starting_balance_currency:"USD",risk_per_trade_pct:.25,daily_loss_limit_pct:10}]);
      if(table==="backtest_cost_profiles")return response([{...cost,costs_confirmed:true,updated_at:"2026-12-27"}]);
      if(table==="market_symbol_snapshots")return response([{specifications:{swap_multipliers:cost.swap_multipliers,broker_utc_offset_seconds:7200}}]);
      if(table==="market_candles"){
        const offset=Number(u.searchParams.get("offset"));
        return response(bars.slice(0).reverse().slice(offset,offset+1000));
      }
      if(table==="strategy_evaluations"&&opts.method==="POST"){saved=JSON.parse(opts.body);return new Response(null,{status:201});}
      throw new Error("Unexpected mock request "+url);
    }
  });
  assert.ok(ctx);
  const result=await handler(new Request("https://example.invalid",{method:"POST",headers:{Authorization:"Bearer mock-session"},body:JSON.stringify({symbol:"EURUSD",strategy_key:strategies[3],run_id:id})}));
  assert.equal(result.status,200);
  const data=await result.json(),row=data.results[0];
  assert.equal(data.candles,15000);assert.equal(data.results.length,1);
  assert.equal(row.run_id,id);assert.equal(row.evaluator_version,"bounded-history-v2");
  assert.equal(saved.length,1);assert.equal(saved[0].sample_trades,row.out_of_sample.metrics.trade_count);
  assert.equal(saved[0].metrics.allocation_usd,20000);assert.equal(saved[0].metrics.run_id,id);assert.equal(saved[0].metrics.evaluator_version,row.evaluator_version);
  assert.equal(row.windows.length,3);assert.equal(row.out_of_sample.candles,13500);
  assert.equal(row.execution_enabled,false);assert.equal(data.execution_enabled,false);
});

test("dashboard distinguishes confirmed, failed, unrequested and unconfirmed results",()=>{
  const app=readFileSync(new URL("../public/app.js",import.meta.url),"utf8");
  const start=app.indexOf("function backtestFreshness"),end=app.indexOf("\nfunction message",start);
  const ctx=vm.createContext({});
  vm.runInContext(app.slice(start,end),ctx);
  const attempt={id:"new",strategies:{ema:"failed",rsi:"running",sma:"saved"}};
  const older={metrics:{run_id:"old"}};
  assert.equal(ctx.backtestFreshness(older,attempt,"ema"),"Failed · previous result retained");
  assert.equal(ctx.backtestFreshness(null,attempt,"ema"),"Failed · no saved result");
  assert.equal(ctx.backtestFreshness(older,attempt,"rsi"),"Not yet confirmed · previous result");
  assert.equal(ctx.backtestFreshness(older,attempt,"sma"),"Saved response · row not confirmed");
  assert.equal(ctx.backtestFreshness({metrics:{run_id:"new"}},attempt,"ema"),"Saved in latest attempt");
  assert.equal(ctx.backtestFreshness(older,attempt,"pullback"),"Not requested in latest attempt");
});
