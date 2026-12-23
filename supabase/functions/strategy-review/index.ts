import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SYMBOLS = ["EURUSD"];
const CORS = {"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, x-client-info, content-type","Access-Control-Allow-Methods":"POST, OPTIONS"};
const json = (body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{...CORS,"Content-Type":"application/json","Cache-Control":"no-store"}});
const n=(v:unknown)=>{const x=Number(v);return Number.isFinite(x)?x:null;};
const mean=(xs:number[])=>xs.reduce((a,b)=>a+b,0)/xs.length;
function ema(xs:number[],p:number):number|null{if(xs.length<p)return null;let v=mean(xs.slice(0,p)),a=2/(p+1);for(const x of xs.slice(p))v=a*x+(1-a)*v;return v;}
function atr(bars:any[],point:number):number|null{
 if(bars.length<15||!(point>0))return null;
 const xs=bars.slice(-14).map((b:any,i:number)=>{const prev=Number(bars[bars.length-15+i].close);return Math.max(Number(b.high)-Number(b.low),Math.abs(Number(b.high)-prev),Math.abs(Number(b.low)-prev));});
 const v=mean(xs)/point;return Number.isFinite(v)&&v>0?v:null;
}
function rsi(xs:number[]):number|null{
 const d=xs.slice(1).map((x,i)=>x-xs[i]).slice(-14);if(d.length<14)return null;
 const g=mean(d.map(x=>Math.max(0,x))),l=mean(d.map(x=>Math.max(0,-x)));
 return l===0?100:100-100/(1+g/l);
}
function signal(key:string,bars:any[],point:number):any|null{
 const c=bars.map((b:any)=>Number(b.close)),a=atr(bars,point);if(!a)return null;
 if(key==="sma_10_30_atr"&&c.length>=32){const f=mean(c.slice(-10)),s=mean(c.slice(-30)),fp=mean(c.slice(-11,-1)),sp=mean(c.slice(-31,-1));
  if(fp<=sp&&f>s)return {side:"buy",stop_points:a*1.5,target_points:a*2};
  if(fp>=sp&&f<s)return {side:"sell",stop_points:a*1.5,target_points:a*2};}
 if(key==="ema_8_21_atr"&&c.length>=36){const f=ema(c,8)!,s=ema(c,21)!,fp=ema(c.slice(0,-1),8)!,sp=ema(c.slice(0,-1),21)!;
  if(fp<=sp&&f>s)return {side:"buy",stop_points:a*1.5,target_points:a*2};
  if(fp>=sp&&f<s)return {side:"sell",stop_points:a*1.5,target_points:a*2};}
 if(key==="rsi_14_reentry"&&c.length>=17){const now=rsi(c),prev=rsi(c.slice(0,-1));
  if(now!==null&&prev!==null&&prev<30&&now>=30)return {side:"buy",stop_points:a*1.25,target_points:a*1.5};
  if(now!==null&&prev!==null&&prev>70&&now<=70)return {side:"sell",stop_points:a*1.25,target_points:a*1.5};}
 // Trend-aligned pullback: EMA20/50 establish direction; RSI re-entry confirms momentum.
 if(key==="ema_rsi_pullback_atr"&&c.length>=65){const fast=ema(c,20)!,slow=ema(c,50)!,prevFast=ema(c.slice(0,-1),20)!,prevSlow=ema(c.slice(0,-1),50)!,now=rsi(c),prev=rsi(c.slice(0,-1)),close=c[c.length-1];
  if(now!==null&&prev!==null&&fast>slow&&prevFast>=prevSlow&&close>slow&&prev<40&&now>=40)return {side:"buy",stop_points:a,target_points:a*1.5};
  if(now!==null&&prev!==null&&fast<slow&&prevFast<=prevSlow&&close<slow&&prev>60&&now<=60)return {side:"sell",stop_points:a,target_points:a*1.5};}
 return null;
}
async function rest(path:string,service:string,label:string){const base=Deno.env.get("SUPABASE_URL")!;const r=await fetch(base+"/rest/v1/"+path,{headers:{apikey:service,Authorization:"Bearer "+service}});const t=await r.text();if(!r.ok){console.error("strategy_review_db_error",label,r.status,t.slice(0,1200));throw new Error("database_"+label+"_http_"+r.status+": "+t.slice(0,500));}try{return t?JSON.parse(t):[];}catch{throw new Error("database_"+label+"_invalid_json");}}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:CORS});
 if(req.method!=="POST")return json({error:"method_not_allowed"},405);
 try{
  const auth=req.headers.get("Authorization")||"";if(!auth.startsWith("Bearer "))return json({error:"authentication_required"},401);
  const base=Deno.env.get("SUPABASE_URL")!,anon=Deno.env.get("SUPABASE_ANON_KEY")!,service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const ur=await fetch(base+"/auth/v1/user",{headers:{apikey:anon,Authorization:auth}});if(!ur.ok)return json({error:"invalid_session"},401);
  const user=await ur.json();if(!user?.id)return json({error:"invalid_session"},401);
  const brokers=await rest("broker_connections?user_id=eq."+user.id+"&broker=eq.FBS&platform=eq.MT5&select=environment,broker_server,account_currency,terminal_connected&limit=1",service,"broker_connections");
  if(!brokers[0]||brokers[0].environment!=="demo"||brokers[0].broker_server!=="FBS-Demo"||brokers[0].account_currency!=="USD")return json({error:"verified_fbs_demo_usd_account_required"},409);
  const [snapshots,candles]=await Promise.all([
   rest("market_symbol_snapshots?user_id=eq."+user.id+"&select=symbol,bid,ask,point_size,digits,spread_points,trade_mode,captured_at&order=captured_at.desc&limit=100",service,"market_symbol_snapshots"),
   rest("market_candles?user_id=eq."+user.id+"&timeframe=eq.M5&select=symbol,candle_open,open,high,low,close,spread_points&order=candle_open.desc&limit=12000",service,"market_candles")
  ]);
  const latest=new Map<string,any>();for(const s of snapshots){const k=String(s.symbol||"").toUpperCase();if(SYMBOLS.includes(k)&&!latest.has(k))latest.set(k,s);}
  const grouped=new Map<string,any[]>();for(const b of candles){const k=String(b.symbol||"").toUpperCase();if(!SYMBOLS.includes(k))continue;if(!grouped.has(k))grouped.set(k,[]);const a=grouped.get(k)!;if(a.length<120)a.push(b);}
  const strategies=["sma_10_30_atr","ema_8_21_atr","rsi_14_reentry","ema_rsi_pullback_atr"],results:any[]=[];
  for(const symbol of SYMBOLS){
   const s=latest.get(symbol),history=(grouped.get(symbol)||[]).reverse();
   const captured=s?Date.parse(s.captured_at):NaN,age=Number.isFinite(captured)?Math.max(0,(Date.now()-captured)/1000):null;
   const point=s?n(s.point_size):null,digits=s?n(s.digits):null,spread=s?n(s.spread_points):null;
   const pip=point&&[3,5].includes(Number(digits))?point*10:point;
   const spreadPips=point!==null&&spread!==null&&pip?point*spread/pip:null;
   const reasons:string[]=[];
   if(!s)reasons.push("waiting_for_market_quote");
   else {if(age===null||age>30)reasons.push("quote_stale");if(!(n(s.bid)!==null&&n(s.bid)!>0&&n(s.ask)!==null&&n(s.ask)!>=n(s.bid)!))reasons.push("invalid_bid_ask");
    if(Number(s.trade_mode)!==4)reasons.push("symbol_not_full_trade_mode");if(spreadPips===null||spreadPips>2)reasons.push("spread_above_2_pips_or_invalid");}
   if(history.length<36)reasons.push("need_at_least_36_completed_M5_candles");
   const strategyRows=strategies.map(key=>{
    if(reasons.length)return {strategy_key:key,status:"filtered",signal:null,reasons};
    const found=signal(key,history,point!);
    return found?{strategy_key:key,status:"candidate_signal",signal:{...found,reference_close:Number(history[history.length-1].close),last_completed_candle:history[history.length-1].candle_open},reasons:[]}:
     {strategy_key:key,status:"no_trigger",signal:null,reasons:["strategy_conditions_not_met_on_latest_completed_candle"]};
   });
   results.push({symbol,status:reasons.length?"filtered":"reviewed",spread_pips:spreadPips===null?null:Number(spreadPips.toFixed(2)),quote_age_seconds:age===null?null:Number(age.toFixed(1)),candles:history.length,strategies:strategyRows});
  }
  return json({as_of:new Date().toISOString(),timeframe:"M5",execution_enabled:false,orders_placed:false,results});
 }catch(e){console.error("strategy_review_failed",String((e as Error)?.message||e));return json({error:String((e as Error)?.message||e)},500);}
});