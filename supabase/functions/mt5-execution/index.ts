import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const encoder = new TextEncoder();
async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}
async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}
function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
async function rpc(name: string, body: Record<string, unknown>) {
  const base = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/$/, "");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!base || !key) throw new Error("execution_backend_not_configured");
  const response = await fetch(`${base}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: key,
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  if (!response.ok) {
    console.error("execution_rpc_failed", name, response.status, raw.slice(0, 500));
    throw new Error("execution_backend_unavailable");
  }
  return raw ? JSON.parse(raw) : null;
}

async function rows(path: string) {
  const base=(Deno.env.get("SUPABASE_URL")??"").replace(/\/$/,"");
  const key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
  const response=await fetch(base+"/rest/v1/"+path,{headers:{apikey:key,Authorization:"Bearer "+key}});
  const raw=await response.text();
  if(!response.ok) throw new Error("execution_query_failed");
  return raw?JSON.parse(raw):[];
}
async function writeRows(path:string,body:unknown){
  const base=(Deno.env.get("SUPABASE_URL")??"").replace(/\/$/,"");
  const key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
  const response=await fetch(base+"/rest/v1/"+path,{method:"POST",headers:{
    "Content-Type":"application/json",apikey:key,Authorization:"Bearer "+key,Prefer:"return=representation"
  },body:JSON.stringify(body)});
  const raw=await response.text();
  if(!response.ok){console.error("execution_write_failed",path,response.status,raw.slice(0,400));throw new Error("execution_write_failed");}
  return raw?JSON.parse(raw):[];
}
const avg=(values:number[])=>values.length?values.reduce((a,b)=>a+b,0)/values.length:null;
function ema(values:number[],period:number):number|null{
  if(values.length<period)return null;
  let v=avg(values.slice(0,period))!,a=2/(period+1);
  for(const x of values.slice(period))v=a*x+(1-a)*v;
  return v;
}
function rsi(values:number[]):number|null{
  const d=values.slice(1).map((x,i)=>x-values[i]).slice(-14);
  if(d.length<14)return null;
  const g=avg(d.map(x=>Math.max(0,x)))!,l=avg(d.map(x=>Math.max(0,-x)))!;
  return l===0?100:100-100/(1+g/l);
}
function atrPoints(bars:any[],point:number):number|null{
  if(bars.length<15||!(point>0))return null;
  const tr=bars.slice(-14).map((b:any,i:number)=>{
    const previous=Number(bars[bars.length-15+i].close);
    return Math.max(Number(b.high)-Number(b.low),Math.abs(Number(b.high)-previous),Math.abs(Number(b.low)-previous));
  });
  const v=avg(tr);
  return v&&Number.isFinite(v)?v/point:null;
}
function detectSignal(key:string,bars:any[],point:number):any|null{
  const close=bars.map((b:any)=>Number(b.close)),atr=atrPoints(bars,point);
  if(!atr)return null;
  if(key==="sma_10_30_atr"&&close.length>=32){
    const fast=avg(close.slice(-10))!,slow=avg(close.slice(-30))!;
    const prevFast=avg(close.slice(-11,-1))!,prevSlow=avg(close.slice(-31,-1))!;
    if(prevFast<=prevSlow&&fast>slow)return {side:"buy",stopPoints:atr*1.5,targetPoints:atr*2};
    if(prevFast>=prevSlow&&fast<slow)return {side:"sell",stopPoints:atr*1.5,targetPoints:atr*2};
  }
  if(key==="ema_8_21_atr"&&close.length>=36){
    const fast=ema(close,8),slow=ema(close,21),prevFast=ema(close.slice(0,-1),8),prevSlow=ema(close.slice(0,-1),21);
    if(fast!==null&&slow!==null&&prevFast!==null&&prevSlow!==null){
      if(prevFast<=prevSlow&&fast>slow)return {side:"buy",stopPoints:atr*1.5,targetPoints:atr*2};
      if(prevFast>=prevSlow&&fast<slow)return {side:"sell",stopPoints:atr*1.5,targetPoints:atr*2};
    }
  }
  if(key==="rsi_14_reentry"&&close.length>=17){
    const now=rsi(close),previous=rsi(close.slice(0,-1));
    if(now!==null&&previous!==null&&previous<30&&now>=30)return {side:"buy",stopPoints:atr*1.25,targetPoints:atr*1.5};
    if(now!==null&&previous!==null&&previous>70&&now<=70)return {side:"sell",stopPoints:atr*1.25,targetPoints:atr*1.5};
  }
  return null;
}
// Experimental research hypothesis. Never a validation or performance claim.
const EXPERIMENT_KEY="experimental_trend_confirmation_v1";
const M5_MS=300000;
// The experiment never enters during 21:00–23:59 UTC. Accept only actual
// bars across gaps wholly inside that excluded period (max 3 hours); gaps
// in trading hours, duplicate/misaligned bars and invalid prices still block.
function excludedRolloverGap(previous:number,current:number){
  const diff=current-previous;
  if(diff<=M5_MS||diff>37*M5_MS||diff%M5_MS!==0)return false;
  for(let t=previous+M5_MS;t<current;t+=M5_MS)if(new Date(t).getUTCHours()<21)return false;
  return true;
}
export function evaluateExperimental(bars:any[],point:number,now:number) {
  const time=new Date(now),hour=time.getUTCHours(),weekday=time.getUTCDay();
  const session=hour<7?"asia":hour<13?"europe":hour<21?"europe_us":"rollover";
  const features:Record<string,unknown>={session,rule_version:EXPERIMENT_KEY};
  const result=(reason:string,side:string|null=null,stopPoints:number|null=null,targetPoints:number|null=null)=>({reason,side,stopPoints,targetPoints,features});
  if(weekday===0||weekday===6||session==="rollover")return result("outside_experiment_session");
  if(!Number.isFinite(point)||point<=0||bars.length<64)return result("insufficient_valid_history");
  const recent=bars.slice(-64),times=recent.map(x=>Date.parse(x.candle_open));
  for(let i=0;i<recent.length;i++){
    const b=recent[i],o=Number(b.open),h=Number(b.high),l=Number(b.low),c=Number(b.close);
    if(!Number.isFinite(times[i])||times[i]+M5_MS>now||times[i]%M5_MS!==0||(i>0&&times[i]-times[i-1]!==M5_MS&&!excludedRolloverGap(times[i-1],times[i]))||
       ![o,h,l,c].every(x=>Number.isFinite(x)&&x>0)||h<Math.max(o,c)||l>Math.min(o,c))return result("invalid_or_gapped_history");
  }
  if(now-times.at(-1)!-M5_MS>120000)return result("completed_candle_stale");
  if(times.slice(-4).some((t,i,a)=>i>0&&t-a[i-1]!==M5_MS))return result("awaiting_contiguous_entry_bars");
  features.rollover_gaps=times.filter((t,i)=>i>0&&t-times[i-1]!==M5_MS).length;
  const closes=recent.map(x=>Number(x.close)),last=recent.at(-1)!,previous=recent.at(-2)!;
  const fast=ema(closes,12)!,slow=ema(closes,36)!,prevSlow=ema(closes.slice(0,-3),36)!;
  const atr=atrPoints(recent,point)!;
  const close=Number(last.close),open=Number(last.open);
  const previousHigh=Number(previous.high),previousLow=Number(previous.low);
  const body=Math.abs(close-open)/point,range=(Number(last.high)-Number(last.low))/point;
  Object.assign(features,{ema_fast:fast,ema_slow:slow,slow_slope_points:(slow-prevSlow)/point,atr_points:atr,body_points:body,close});
  if(!Number.isFinite(atr)||atr<8||atr>90)return result("volatility_outside_experiment_band");
  if(range<=0||body>atr*1.8)return result("entry_confirmation_missing");
  // Both arms retain the same direction, ATR band, pullback and initial stop.
  // Baseline requires a prior-bar high/low break. The challenger permits a
  // stronger-body reclaim before that break, with greater EMA separation.
  const prior=recent.slice(-4,-1),pullbackBuy=prior.some(b=>Number(b.low)<=fast),pullbackSell=prior.some(b=>Number(b.high)>=fast);
  const trendBuy=fast>slow&&slow>prevSlow&&pullbackBuy&&close>open&&close>fast;
  const trendSell=fast<slow&&slow<prevSlow&&pullbackSell&&close<open&&close<fast;
  const prevClose=Number(previous.close),bodyRatio=body/range;
  const baselineBuy=trendBuy&&fast-slow>0.15*atr*point&&bodyRatio>=0.45&&close>previousHigh;
  const baselineSell=trendSell&&slow-fast>0.15*atr*point&&bodyRatio>=0.45&&close<previousLow;
  const reclaimBuy=trendBuy&&fast-slow>0.20*atr*point&&bodyRatio>=0.55&&close>prevClose;
  const reclaimSell=trendSell&&slow-fast>0.20*atr*point&&bodyRatio>=0.55&&close<prevClose;
  // Momentum continuation is a second setup inside the more active challenger.
  // It does not require a fresh pullback, but requires trend, close beyond the
  // previous bar, a directional body and a bounded distance from the fast EMA.
  const continuationBuy=fast>slow&&slow>prevSlow&&fast-slow>0.15*atr*point&&close>open&&close>previousHigh&&bodyRatio>=0.45&&close-fast<=1.5*atr*point&&close>fast;
  const continuationSell=fast<slow&&slow<prevSlow&&slow-fast>0.15*atr*point&&close<open&&close<previousLow&&bodyRatio>=0.45&&fast-close<=1.5*atr*point&&close<fast;
  const side=baselineBuy||reclaimBuy||continuationBuy?"buy":baselineSell||reclaimSell||continuationSell?"sell":null;
  const baseline=side==="buy"?baselineBuy:side==="sell"?baselineSell:false;
  const reclaim=side==="buy"?reclaimBuy:side==="sell"?reclaimSell:false;
  const continuation=side==="buy"?continuationBuy:side==="sell"?continuationSell:false;
  Object.assign(features,{entry_body_ratio:bodyRatio,entry_opportunity:side!==null,entry_side:side,
    entry_baseline_signal:baseline,entry_reclaim_signal:reclaim||continuation,entry_pullback_reclaim_signal:reclaim,entry_continuation_signal:continuation});
  if(!baseline)return result(bodyRatio<0.45?"entry_confirmation_missing":"trend_pullback_confirmation_missing");
  const stopPoints=Math.ceil(1.25*atr),targetPoints=Math.ceil(1.9*atr);
  return result("trend_pullback_confirmed",side,stopPoints,targetPoints);
}

// Two predeclared ATR exit variants. Forward demo outcomes from closed
// broker-confirmed trades are the feedback; dashboard risk never adapts.
const LEARNING_POLICY="exit_feedback_v1";
function learningArm(rows:any[],side:string,candle:string,userId:string){
  const bucket=((k:string)=>{let h=2166136261;for(let i=0;i<k.length;i++)h=Math.imul(h^k.charCodeAt(i),16777619);return (h>>>0)%100;})(userId+"|"+candle+"|"+LEARNING_POLICY);
  const evidence=(scope:string)=>{
    const a=rows.find(x=>x.scope===scope&&x.arm==="baseline");
    const b=rows.find(x=>x.scope===scope&&x.arm==="short_target");
    const nA=Number(a?.comparison_n),nB=Number(b?.comparison_n);
    const avgA=Number(a?.comparison_mean_r),avgB=Number(b?.comparison_mean_r);
    const sdA=Number(a?.comparison_sd_r),sdB=Number(b?.comparison_sd_r);
    if(![nA,nB,avgA,avgB,sdA,sdB].every(Number.isFinite)||nA<20||nB<20||a?.comparison_mean_r==null||b?.comparison_mean_r==null||a?.comparison_sd_r==null||b?.comparison_sd_r==null||sdA<0||sdB<0)return null;
    const delta=avgB-avgA,uncertainty=1.96*Math.sqrt(sdA*sdA/nA+sdB*sdB/nB);
    if(Math.max(avgA,avgB)<=0||Math.abs(delta)<0.10||Math.abs(delta)<=uncertainty)return null;
    return {scope,preferred:delta>0?"short_target":"baseline",baseline_n:nA,challenger_n:nB,delta_r:delta,uncertainty_r:uncertainty};
  };
  const supported=evidence(side)??evidence("all");
  // A fixed 60% randomized comparison stream persists even after promotion
  // (30% for each arm). Only these observations drive subsequent comparisons.
  const comparison=bucket<60;
  const arm=comparison?(bucket<30?"baseline":"short_target"):(supported?.preferred??"baseline");
  return {learning_policy:LEARNING_POLICY,learning_arm:arm,learning_comparison:comparison,learning_phase:supported?"evidence_weighted":"collecting_evidence",learning_scope:supported?.scope??"all",learning_evidence:supported??null,learning_target_atr:arm==="short_target"?1.6:1.9};
}

// Independent BUY/SELL entry policy: fixed 40% comparison (20% per
// arm), 60% available/evidence-supported entry with ordinary exit learning.
// No pooling BUY and SELL; no promotion from a small or negative sample.
const ENTRY_POLICY="entry_feedback_v2";
function entryLearningArm(rows:any[],side:string,candle:string,userId:string,challengerOnly=false){
  const key=userId+"|"+candle+"|"+side+"|"+ENTRY_POLICY;
  let h=2166136261;for(let i=0;i<key.length;i++)h=Math.imul(h^key.charCodeAt(i),16777619);
  const bucket=(h>>>0)%100,comparison=bucket<40;
  const e=rows.find(x=>x.side===side);
  let supported:any=null;
  const nA=Number(e?.baseline_closed),nB=Number(e?.reclaim_closed),days=Number(e?.paired_days);
  const delta=Number(e?.mean_delta_r),sd=Number(e?.sd_delta_r),avgA=Number(e?.baseline_mean_r),avgB=Number(e?.reclaim_mean_r);
  if(e&&[nA,nB,days,delta,sd,avgA,avgB].every(Number.isFinite)&&
     nA>=20&&nB>=20&&days>=5&&e.sd_delta_r!=null&&e.mean_delta_r!=null&&e.baseline_mean_r!=null&&e.reclaim_mean_r!=null&&sd>=0){
    const uncertainty=1.96*sd/Math.sqrt(days);
    if(Math.abs(delta)>=0.05&&Math.abs(delta)>uncertainty&&(delta>0?avgB:avgA)>0)
      supported={preferred:delta>0?"reclaim":"breakout",baseline_closed:nA,reclaim_closed:nB,paired_days:days,delta_r:delta,uncertainty_r:uncertainty};
  }
  const arm=comparison?(bucket<20?"breakout":"reclaim"):(supported?.preferred??(challengerOnly?"reclaim":"breakout"));
  return {entry_policy:ENTRY_POLICY,entry_arm:arm,entry_comparison:comparison,
    entry_phase:supported?"evidence_weighted":"collecting_evidence",entry_evidence:supported};
}

// Initial stop variants only. The existing queue/claim RPCs and local EA
// recompute risk and margin; this policy cannot change settings or open stops.
const STOP_POLICY="stop_feedback_v1";
const STOP_ATR:Record<string,number>={tight:1.0,baseline:1.25,wide:1.5};
function stopLearningArm(rows:any[],side:string,candle:string,userId:string){
  const key=userId+"|"+candle+"|"+side+"|"+STOP_POLICY;
  let h=2166136261;for(let i=0;i<key.length;i++)h=Math.imul(h^key.charCodeAt(i),16777619);
  const bucket=(h>>>0)%100,comparison=bucket<45;
  const supported=rows.filter(e=>e.side===side&&["tight","wide"].includes(e.challenger)).map(e=>{
    const nA=Number(e.baseline_closed),nB=Number(e.challenger_closed),days=Number(e.paired_days);
    const delta=Number(e.mean_delta_r),sd=Number(e.sd_delta_r),avgB=Number(e.challenger_mean_r);
    const ddA=Number(e.baseline_max_dd_r),ddB=Number(e.challenger_max_dd_r);
    if([e.mean_delta_r,e.sd_delta_r,e.challenger_mean_r,e.baseline_max_dd_r,e.challenger_max_dd_r].some(x=>x==null)||
       ![nA,nB,days,delta,sd,avgB,ddA,ddB].every(Number.isFinite)||
       nA<20||nB<20||days<5||sd<0||ddA<0||ddB<0)return null;
    const uncertainty=2.24*sd/Math.sqrt(days); // conservative two-challenger hurdle
    if(delta<0.05||delta<=uncertainty||avgB<=0||ddB>ddA)return null;
    return {preferred:e.challenger,baseline_closed:nA,challenger_closed:nB,paired_days:days,
      delta_r:delta,uncertainty_r:uncertainty,baseline_dd_r:ddA,challenger_dd_r:ddB};
  }).filter(Boolean).sort((a:any,b:any)=>(b.delta_r-b.uncertainty_r)-(a.delta_r-a.uncertainty_r)||a.preferred.localeCompare(b.preferred))[0]??null;
  const arm=comparison?(bucket<15?"tight":bucket<30?"baseline":"wide"):(supported?.preferred??"baseline");
  return {stop_policy:STOP_POLICY,stop_arm:arm,stop_comparison:comparison,
    stop_phase:supported?"evidence_weighted":"collecting_evidence",stop_evidence:supported,stop_atr:STOP_ATR[arm]};
}
function fixedStop(phase:string){
  return {stop_policy:STOP_POLICY,stop_arm:"baseline",stop_comparison:false,stop_phase:phase,stop_atr:1.25};
}

async function recordExperimentalReview(userId:string,candle:string,decision:any,result:any){
  // A concurrent successful queue writes its review in the same SQL transaction.
  // Ignore conflicting reviews rather than overwriting a queued order's evidence.
  const base=(Deno.env.get("SUPABASE_URL")??"").replace(/\/$/,""),key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
  const response=await fetch(base+"/rest/v1/fxbot_experiment_reviews?on_conflict=user_id,candle_open",{method:"POST",
    headers:{"Content-Type":"application/json",apikey:key,Authorization:"Bearer "+key,Prefer:"resolution=ignore-duplicates,return=minimal"},
    body:JSON.stringify({user_id:userId,candle_open:candle,strategy_key:EXPERIMENT_KEY,
      side:decision.side,outcome:decision.side?"blocked":"no_signal",reason:result.reason,features:{...decision.features,...(result?.risk_budget_usd!==undefined?{risk_budget_usd:result.risk_budget_usd,minimum_lot_risk_usd:result.minimum_lot_risk_usd}: {})}})});
  if(!response.ok)throw new Error("experiment_review_write_failed");
}
// Movement can veto a learned preference, never force a promotion or change
// the fixed comparison assignments. Require sampled, same-side controls.
function motionSupports(data:any[],kind:string){
  const stop=kind==="stop";
  const rows=data.filter(x=>Number(x.samples)>=10&&Number(x.net_realized_pnl)>0&&
    (stop?x.stop_control&&x.stop_arm==="baseline":x.target_control&&x.target_arm==="baseline")&&
    (stop?x.mae!=null&&Number(x.stop_pips)>0:x.mfe!=null&&Number(x.target_pips)>0));
  if(rows.length<10)return false;
  // Avoid a tight stop if it would cut into many observed baseline wins.
  if(stop)return rows.filter(x=>Number(x.mae)>=0.8*Number(x.stop_pips)).length/rows.length<0.25;
  const losses=data.filter(x=>x.target_control&&x.target_arm==="baseline"&&Number(x.samples)>=10&&
    Number(x.net_realized_pnl)<0&&x.mfe!=null&&Number(x.target_pips)>0);
  return losses.length>=10&&losses.filter(x=>Number(x.mfe)>=1.6/1.9*Number(x.target_pips)).length/losses.length>=0.2;
}
function entryContext(bars:any[],point:number,features:any){
  const side=features.entry_side,dir=side==="buy"?1:-1;
  const last=bars.at(-1),end=Date.parse(last.candle_open)+300000;
  const closes=new Map(bars.map(b=>[Date.parse(b.candle_open),Number(b.close)]));
  function trend(n:number){
    const boundary=Math.floor(end/(300000*n))*300000*n;
    const values:number[]=[];
    for(let i=3*n;i>0;i--){
      const value=closes.get(boundary-i*300000);
      if(!Number.isFinite(value))return null;
      if((i-1)%n===0)values.push(Number(value));
    }
    return Math.sign(values[2]-values[0]);
  }
  const m15=trend(3),h1=trend(12),atr=Number(features.atr_points)*point;
  const recent=bars.slice(-13).map(x=>Number(x.close));
  const path=recent.slice(1).reduce((s,v,i)=>s+Math.abs(v-recent[i]),0);
  const efficiency=path>0?Math.abs(recent.at(-1)!-recent[0])/path:0;
  const range=Number(last.high)-Number(last.low);
  const regime=range>2*atr?"volatile":efficiency<0.2?"ranging":"trending";
  const prior=bars.slice(-4,-1);
  const edge=dir===1?Math.max(...prior.map(x=>Number(x.high))):Math.min(...prior.map(x=>Number(x.low)));
  const wick=dir===1?Number(last.high)-Number(last.close):Number(last.close)-Number(last.low);
  const weak=features.entry_setup!=="pullback_reclaim"&&(dir*(Number(last.close)-edge)<0.05*atr||wick>0.3*range);
  const quality_block=m15==null||h1==null?"higher_timeframe_incomplete":
    m15!==dir||h1!==dir?"higher_timeframe_conflict":regime==="volatile"?"volatility_spike":
    regime==="ranging"?"range_filter":weak?"weak_breakout":null;
  return {context_version:"1",m15,h1,regime,efficiency,quality_block};
}
async function produceExperimentalOrder(userId:string,login:string) {
  const [history,quotes]=await Promise.all([
    rows("market_candles?user_id=eq."+userId+"&symbol=eq.EURUSD&timeframe=eq.M5&select=candle_open,open,high,low,close&order=candle_open.desc&limit=100"),
    rows("market_symbol_snapshots?user_id=eq."+userId+"&symbol=eq.EURUSD&select=point_size,captured_at,quote_time&order=captured_at.desc&limit=1")
  ]);
  const now=Date.now(),bars=history.reverse().filter((b:any)=>Date.parse(b.candle_open)+M5_MS<=now),last=bars.at(-1);
  const candle=last?.candle_open;
  if(!candle||now-Date.parse(candle)-M5_MS>120000)return {queued:false,reason:"awaiting_fresh_completed_m5_candle",mode:"experimental"};
  const quote=quotes[0];
  const quoteAge=now-Date.parse(quote?.quote_time??""),captureAge=now-Date.parse(quote?.captured_at??"");
  if(!quote||!Number.isFinite(quoteAge)||quoteAge< -1000||quoteAge>15000||!Number.isFinite(captureAge)||captureAge>5000||captureAge< -1000)
    return {queued:false,reason:"awaiting_fresh_quote",mode:"experimental"};
  const existing=await rows("fxbot_experiment_reviews?user_id=eq."+userId+"&candle_open=eq."+encodeURIComponent(candle)+"&select=outcome,reason&limit=1");
  if(existing.length)return {queued:false,reason:"candle_already_reviewed",mode:"experimental"};
  const decision=evaluateExperimental(bars,Number(quote.point_size),now);
  // Assign BEFORE selecting a signal. A genuine opportunity that the assigned
  // gate declines is recorded as WAIT, not quietly dropped from the comparison.
  if(decision.features.entry_opportunity===true){
    try{
      const stats=await rows("fxbot_entry_learning_evidence?user_id=eq."+userId+"&select=side,baseline_closed,reclaim_closed,paired_days,mean_delta_r,sd_delta_r,baseline_mean_r,reclaim_mean_r");
      const learning=entryLearningArm(stats,String(decision.features.entry_side),candle,userId,decision.features.entry_baseline_signal!==true&&decision.features.entry_reclaim_signal===true);
      Object.assign(decision.features,learning);
      const selected=learning.entry_arm==="reclaim"?decision.features.entry_reclaim_signal:decision.features.entry_baseline_signal;
      if(selected===true){
        decision.side=String(decision.features.entry_side);
        decision.features.entry_setup=learning.entry_arm==="breakout"?"breakout":decision.features.entry_pullback_reclaim_signal===true?"pullback_reclaim":"trend_continuation";
        decision.reason=decision.features.entry_setup==="trend_continuation"?"trend_continuation_confirmed":learning.entry_arm==="reclaim"?"trend_reclaim_confirmed":"trend_pullback_confirmed";
        decision.stopPoints=Math.ceil(1.25*Number(decision.features.atr_points));
        decision.targetPoints=Math.ceil(1.9*Number(decision.features.atr_points));
      }else{
        decision.side=null;decision.stopPoints=null;decision.targetPoints=null;decision.reason="entry_variant_wait";
      }
    }catch(error){
      console.error("experiment_entry_learning_unavailable");
      Object.assign(decision.features,{entry_arm:"breakout",entry_comparison:false,entry_phase:"feedback_unavailable"});
    }
  }
  if(decision.features.entry_side)Object.assign(decision.features,entryContext(bars,Number(quote.point_size),decision.features));
  if(!decision.side){
    await recordExperimentalReview(userId,candle,decision,decision);
    return {queued:false,reason:decision.reason,mode:"experimental"};
  }
  // Keep all three comparison streams distinct. Entry controls never use
  // adaptive stops/exits; stop controls use a fixed target, and exit controls
  // use a fixed stop. Exploitation can use independently supported variants.
  let stop:any=fixedStop("entry_control");
  if(decision.features.entry_comparison===true){
    Object.assign(decision.features,{learning_policy:LEARNING_POLICY,learning_arm:"baseline",
      learning_comparison:false,learning_phase:"entry_control",learning_target_atr:1.9});
  }else{
    try{
      const evidence=await rows("fxbot_stop_learning_evidence?user_id=eq."+userId+"&select=side,challenger,baseline_closed,challenger_closed,paired_days,mean_delta_r,sd_delta_r,challenger_mean_r,baseline_max_dd_r,challenger_max_dd_r");
      stop=stopLearningArm(evidence,decision.side,candle,userId);
    }catch(error){console.error("experiment_stop_learning_unavailable");stop=fixedStop("feedback_unavailable");}
    if(stop.stop_comparison===true){
      Object.assign(decision.features,{learning_policy:LEARNING_POLICY,learning_arm:"baseline",
        learning_comparison:false,learning_phase:"stop_control",learning_target_atr:1.9});
    }else try{
      const stats=await rows("fxbot_learning_summary?user_id=eq."+userId+"&select=scope,arm,comparison_n,comparison_mean_r,comparison_sd_r");
      const learning=learningArm(stats,decision.side,candle,userId);
      Object.assign(decision.features,learning);
      decision.targetPoints=Math.ceil(Number(decision.features.atr_points)*learning.learning_target_atr);
      if(learning.learning_comparison===true)stop=fixedStop("exit_control");
    }catch(error){console.error("experiment_learning_unavailable");Object.assign(decision.features,{learning_arm:"baseline",learning_phase:"feedback_unavailable"});}
  }
  const checkStop=stop.stop_arm==="tight"&&!stop.stop_comparison;
  const checkTarget=decision.features.learning_arm==="short_target"&&!decision.features.learning_comparison;
  if(checkStop||checkTarget){
    let history:any[]=[];
    try{history=await rows("fxbot_motion?user_id=eq."+userId+"&side=eq."+decision.side+"&select=samples,net_realized_pnl,stop_control,target_control,stop_arm,target_arm,mfe,mae,target_pips,stop_pips&order=closed_at.desc&limit=500");}
    catch{console.error("motion_feedback_unavailable");}
    if(checkStop&&!motionSupports(history,"stop"))stop=fixedStop("awaiting_motion_support");
    if(checkTarget&&!motionSupports(history,"target")){
      Object.assign(decision.features,{learning_arm:"baseline",learning_target_atr:1.9,learning_phase:"awaiting_motion_support"});
      decision.targetPoints=Math.ceil(1.9*Number(decision.features.atr_points));
    }
  }
  Object.assign(decision.features,stop);
  decision.stopPoints=Math.ceil(Number(decision.features.atr_points)*stop.stop_atr);
  decision.features.stop_requested_points=decision.stopPoints;
  const result=await rpc("create_fxbot_experiment_order",{
    p_user_id:userId,p_account_login:login,p_candle_open:candle,p_side:decision.side,
    p_stop_points:decision.stopPoints,p_target_points:decision.targetPoints,p_features:decision.features
  });
  // Retry temporary capacity blocks on the same still-fresh candle. Record a
  // final blocked review near the end of its two-minute eligibility window.
  const capacityWait=["max_open_positions_reached","netting_account_single_position_limit","legacy_ea_single_position_limit","existing_pending_order","unresolved_order_requires_reconciliation"].includes(result?.reason);
  const transient=["awaiting_fresh_quote","verified_fbs_demo_account_required","experiment_not_armed","candle_already_reviewed","awaiting_post_fill_exposure","awaiting_verified_portfolio_exposure"].includes(result?.reason);
  const nearExpiry=Date.now()-Date.parse(candle)-M5_MS>=105000;
  if(!result?.queued&&!transient&&(!capacityWait||nearExpiry))
    await recordExperimentalReview(userId,candle,decision,result??{reason:"queue_unavailable"});
  return {...(result??{queued:false,reason:"queue_unavailable"}),mode:"experimental"};
}

async function produceDemoOrder(userId:string,login:string){
  const [settingsRows,brokerRows]=await Promise.all([
    rows("bot_settings?user_id=eq."+userId+"&select=mode,environment,risk_per_trade_pct,daily_loss_limit_pct,max_open_positions,auto_trading_enabled,experimental_demo_enabled,live_trading_enabled&limit=1"),
    rows("broker_connections?user_id=eq."+userId+"&broker=eq.FBS&platform=eq.MT5&select=environment,broker_server,account_login,account_currency,account_equity,open_positions,connection_status,terminal_connected,last_heartbeat_at&limit=1")
  ]);
  const s=settingsRows[0],b=brokerRows[0];
  if(!s||!b||s.mode!=="automatic"||s.environment!=="demo"||(s.auto_trading_enabled!==true&&s.experimental_demo_enabled!==true)||s.live_trading_enabled!==false)
    return {queued:false,reason:"automatic_mode_not_armed"};
  const heartbeatAt=Date.parse(b?.last_heartbeat_at??"");
  if(b.environment!=="demo"||b.broker_server!=="FBS-Demo"||String(b.account_login)!==login||
    b.account_currency!=="USD"||!b.terminal_connected||b.connection_status!=="connected"||
    !Number.isFinite(heartbeatAt)||Date.now()-heartbeatAt>45000||Number(b.account_equity)<=0)
    return {queued:false,reason:"verified_fbs_demo_account_required"};
  // Experimental mode takes precedence over validated production; never blend them.
  if(s.experimental_demo_enabled===true)return await produceExperimentalOrder(userId,login);
  const allocation=Number(b.account_equity);
  const riskPct=Number(s.risk_per_trade_pct),riskBudget=allocation*riskPct/100;
  if(!(allocation>0&&riskPct>0&&riskBudget>0))return {queued:false,reason:"invalid_equity_or_risk"};
  if(Number(b.open_positions)>=Number(s.max_open_positions))return {queued:false,reason:"max_open_positions_reached"};
  const dayStart=new Date();dayStart.setUTCHours(0,0,0,0);
  const [baselineRows,quotes,bars,evaluations,activeOrders]=await Promise.all([
    rows("equity_snapshots?user_id=eq."+userId+"&captured_at=gte."+encodeURIComponent(dayStart.toISOString())+"&select=equity&order=captured_at.asc&limit=1"),
    rows("market_symbol_snapshots?user_id=eq."+userId+"&symbol=eq.EURUSD&select=bid,ask,point_size,digits,spread_points,tick_size,tick_value,volume_min,volume_max,volume_step,trade_mode,margin_required,captured_at&order=captured_at.desc&limit=1"),
    rows("market_candles?user_id=eq."+userId+"&symbol=eq.EURUSD&timeframe=eq.M5&select=candle_open,open,high,low,close,spread_points&order=candle_open.desc&limit=120"),
    rows("strategy_evaluations?user_id=eq."+userId+"&symbol=eq.EURUSD&timeframe=eq.M5&select=strategy_key,status,sample_trades,tested_to,metrics,created_at&order=created_at.desc&limit=30"),
    rows("trade_orders?user_id=eq."+userId+"&status=in.(queued,claimed,submitted)&select=id&limit=5")
  ]);
  if(activeOrders.length)return {queued:false,reason:"existing_unresolved_order"};
  const baseline=Number(baselineRows[0]?.equity);
  if(!(baseline>0))return {queued:false,reason:"daily_equity_baseline_unavailable"};
  if(Math.max(0,baseline-Number(b.account_equity))>=allocation*Number(s.daily_loss_limit_pct)/100)
    return {queued:false,reason:"daily_loss_limit_reached"};
  const q=quotes[0];
  const quoteAt=Date.parse(q?.captured_at??"");
  if(!q||!Number.isFinite(quoteAt)||Date.now()-quoteAt>5000||Number(q.trade_mode)!==4||
    Number(q.spread_points)>20||!(Number(q.ask)>=Number(q.bid))||
    !(Number(q.tick_size)>0&&Number(q.tick_value)>0&&Number(q.volume_step)>0&&Number(q.volume_min)>0&&Number(q.volume_max)>=Number(q.volume_min))||
    !(Number(q.margin_required)>0))return {queued:false,reason:"fresh_tradeable_quote_required"};
  const chronological=bars.reverse().filter((x:any)=>Date.parse(x.candle_open)+300000<=Date.now());
  if(chronological.length<36)return {queued:false,reason:"insufficient_completed_m5_candles"};
  const latestBar=chronological[chronological.length-1];
  const latestCandleAt=Date.parse(latestBar.candle_open);
  if(!Number.isFinite(latestCandleAt)||Date.now()-latestCandleAt>10*60*1000)return {queued:false,reason:"latest_m5_candle_stale"};
  const latestEval=new Map<string,any>();
  for(const e of evaluations)if(!latestEval.has(e.strategy_key))latestEval.set(e.strategy_key,e);
  const candidates=["ema_8_21_atr","rsi_14_reentry","sma_10_30_atr"];
  for(const key of candidates){
    const e=latestEval.get(key),metrics=e?.metrics||{},oos=metrics?.out_of_sample?.metrics||{};
    const testedAt=Date.parse(e?.tested_to??"");
    const netProfit=Number(oos.net_profit),profitFactor=Number(oos.profit_factor),drawdown=Number(oos.max_drawdown_pct);
    if(!e||e.status!=="complete"||Number(e.sample_trades)<30||metrics.status!=="eligible_for_demo_forward_test"||
      !Number.isFinite(testedAt)||testedAt>Date.now()+300000||Date.now()-testedAt>24*60*60*1000||
      !Number.isFinite(netProfit)||netProfit<=0||!Number.isFinite(profitFactor)||profitFactor<=1||
      !Number.isFinite(drawdown)||drawdown>=20)continue;
    const signal=detectSignal(key,chronological,Number(q.point_size));
    if(!signal)continue;
    const entry=signal.side==="buy"?Number(q.ask):Number(q.bid);
    const stopDistance=signal.stopPoints*Number(q.point_size);
    const targetDistance=signal.targetPoints*Number(q.point_size);
    const stop=signal.side==="buy"?entry-stopDistance:entry+stopDistance;
    const target=signal.side==="buy"?entry+targetDistance:entry-targetDistance;
    const lossPerLot=stopDistance/Number(q.tick_size)*Number(q.tick_value);
    if(!(lossPerLot>0))continue;
    const step=Number(q.volume_step),min=Number(q.volume_min),max=Number(q.volume_max);
    const volume=Math.floor((riskBudget/lossPerLot)/step+1e-9)*step;
    const normalized=Number(volume.toFixed(8));
    if(normalized<min||normalized>max)continue;
    const actualRisk=lossPerLot*normalized,margin=Number(q.margin_required)*normalized;
    if(actualRisk>riskBudget+0.000001||margin>allocation)continue;
    const candleKey=String(latestBar.candle_open);
    const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(userId+"|EURUSD|M5|"+key+"|"+candleKey));
    const clientOrderId="fxb-"+Array.from(new Uint8Array(digest)).slice(0,16).map(x=>x.toString(16).padStart(2,"0")).join("");
    const existing=await rows("trade_orders?user_id=eq."+userId+"&client_order_id=eq."+clientOrderId+"&select=id&limit=1");
    if(existing.length)continue;
    const created=await writeRows("trade_signals",{
      user_id:userId,symbol:"EURUSD",side:signal.side,timeframe:"M5",strategy_key:key,
      entry_price:entry,stop_loss:stop,take_profit:target,risk_pct:riskPct,
      rationale:"Automatic FBS-Demo candidate from "+key+"; qualifying walk-forward evaluation "+e.tested_to+"; risk capped at "+riskBudget.toFixed(4)+" USD.",
      status:"approved",expires_at:new Date(Date.now()+45000).toISOString()
    });
    const signalId=created?.[0]?.id;
    if(!signalId)throw new Error("signal_insert_failed");
    try{
      await writeRows("trade_orders",{
        user_id:userId,signal_id:signalId,client_order_id:clientOrderId,symbol:"EURUSD",
        side:signal.side,volume:normalized,order_type:"market",requested_price:entry,
        stop_loss:stop,take_profit:target,status:"queued"
      });
    }catch(error){
      const base=(Deno.env.get("SUPABASE_URL")??"").replace(/\/$/,"");
      const keySecret=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
      await fetch(base+"/rest/v1/trade_signals?id=eq."+signalId,{method:"PATCH",headers:{
        apikey:keySecret,Authorization:"Bearer "+keySecret,"Content-Type":"application/json"
      },body:JSON.stringify({status:"cancelled"})});
      throw error;
    }
    return {queued:true,strategy:key,side:signal.side,volume:normalized,risk_usd:Number(actualRisk.toFixed(4)),client_order_id:clientOrderId};
  }
  return {queued:false,reason:"no_eligible_strategy_signal"};
}

Deno.serve(async (req: Request) => {
  if (req.method !== "GET" && req.method !== "POST") return json(405, { error: "method_not_allowed" });

  const token = Deno.env.get("FXBOT_INGEST_TOKEN") ?? "";
  const userId = Deno.env.get("FXBOT_USER_ID") ?? "";
  if (!token || !userId) return json(503, { error: "execution_bridge_not_configured" });

  const authorization = req.headers.get("Authorization") ?? "";
  const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!supplied || !(await constantTimeEqual(supplied, token))) return json(401, { error: "unauthorized" });

  try {
    if (req.method === "GET") {
      const url = new URL(req.url);
      const login = url.searchParams.get("account_login") ?? "";
      if (url.searchParams.get("server") !== "FBS-Demo" ||
          url.searchParams.get("demo") !== "true" ||
          !/^\d{4,20}$/.test(login)) {
        return json(403, { error: "verified_fbs_demo_identity_required" });
      }
      // Claim must still run if a research review fails, so existing queued diagnostics are not stranded.
      let production;
      try { production=await produceDemoOrder(userId, login); }
      catch(error){ console.error("demo_order_production_failed",String((error as Error)?.message??error)); production={queued:false,reason:"producer_unavailable"}; }
      const command = await rpc("claim_fxbot_demo_order", {
        p_user_id: userId,
        p_account_login: login,
      });
      // The existing EA parses fields by key: keep the authoritative command before diagnostics.
      return json(200, { accepted: true, command: command ?? null, production });
    }

    const raw = await req.text();
    if (raw.length > 8192) return json(413, { error: "payload_too_large" });
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(raw); } catch { return json(400, { error: "invalid_json" }); }

    const login = String(payload.account_login ?? "");
    if (payload.is_demo !== true || payload.server !== "FBS-Demo" ||
        !/^\d{4,20}$/.test(login)) {
      return json(403, { error: "verified_fbs_demo_identity_required" });
    }
    const result = await rpc("report_fxbot_demo_order", {
      p_user_id: userId,
      p_account_login: login,
      p_order_id: payload.order_id,
      p_claim_token: payload.claim_token,
      p_status: payload.status,
      p_broker_ticket: payload.broker_ticket ?? null,
      p_fill_price: payload.fill_price ?? null,
      p_fill_volume: payload.fill_volume ?? null,
      p_error: payload.error ?? null,
    });
    return json(result?.accepted ? 202 : 409, result ?? { accepted: false });
  } catch (error) {
    console.error("mt5_execution_failed", String((error as Error)?.message ?? error));
    return json(503, { error: "execution_backend_unavailable" });
  }
});
