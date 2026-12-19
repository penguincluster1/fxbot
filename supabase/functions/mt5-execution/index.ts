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
async function produceDemoOrder(userId:string,login:string){
  const [settingsRows,brokerRows]=await Promise.all([
    rows("bot_settings?user_id=eq."+userId+"&select=mode,environment,starting_balance_amount,starting_balance_currency,risk_per_trade_pct,daily_loss_limit_pct,max_open_positions,auto_trading_enabled,live_trading_enabled&limit=1"),
    rows("broker_connections?user_id=eq."+userId+"&broker=eq.FBS&platform=eq.MT5&select=environment,broker_server,account_login,account_currency,account_equity,open_positions,connection_status,terminal_connected,last_heartbeat_at&limit=1")
  ]);
  const s=settingsRows[0],b=brokerRows[0];
  if(!s||!b||s.mode!=="automatic"||s.environment!=="demo"||s.auto_trading_enabled!==true||s.live_trading_enabled!==false)
    return {queued:false,reason:"automatic_mode_not_armed"};
  const heartbeatAt=Date.parse(b?.last_heartbeat_at??"");
  if(b.environment!=="demo"||b.broker_server!=="FBS-Demo"||String(b.account_login)!==login||
    b.account_currency!=="USD"||!b.terminal_connected||b.connection_status!=="connected"||
    !Number.isFinite(heartbeatAt)||Date.now()-heartbeatAt>45000||Number(b.account_equity)<=0)
    return {queued:false,reason:"verified_fbs_demo_account_required"};
  const allocation=Math.min(Number(s.starting_balance_amount),Number(b.account_equity));
  const riskPct=Number(s.risk_per_trade_pct),riskBudget=allocation*riskPct/100;
  if(!(allocation>0&&riskPct>0&&riskBudget>0))return {queued:false,reason:"invalid_allocation_or_risk"};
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
      const production = await produceDemoOrder(userId, login);
      const command = await rpc("claim_fxbot_demo_order", {
        p_user_id: userId,
        p_account_login: login,
      });
      return json(200, { accepted: true, production, command: command ?? null });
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
