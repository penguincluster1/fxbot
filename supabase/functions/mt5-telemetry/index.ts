const encoder = new TextEncoder();
async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}
async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [left,right]=await Promise.all([digest(a),digest(b)]);
  let diff=0; for(let i=0;i<left.length;i++) diff|=left[i]^right[i]; return diff===0;
}
function json(status:number,body:Record<string,unknown>){return new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});}
Deno.serve(async(req:Request)=>{
  if(req.method!=="POST") return json(405,{error:"method_not_allowed"});
  const token=Deno.env.get("FXBOT_INGEST_TOKEN")??"", userId=Deno.env.get("FXBOT_USER_ID")??"";
  const url=Deno.env.get("SUPABASE_URL")??"", key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
  if(!token||!userId||!url||!key) return json(503,{error:"telemetry_ingest_not_configured"});
  const auth=req.headers.get("Authorization")??"", supplied=auth.startsWith("Bearer ")?auth.slice(7):"";
  if(!supplied||!(await constantTimeEqual(supplied,token))) return json(401,{error:"unauthorized"});
  let p:Record<string,any>;
  try{const raw=await req.text();if(raw.length>16384)return json(413,{error:"payload_too_large"});p=JSON.parse(raw);}catch{return json(400,{error:"invalid_json"});}
  const base=url.replace(/\/$/,"");
  if(p.type==="market_batch"){
    if(p.is_demo!==true||p.server!=="FBS-Demo"||p.server_matches!==true) return json(403,{error:"demo_market_data_validation_failed"});
    if(!Array.isArray(p.symbols)||p.symbols.length<1||p.symbols.length>12) return json(400,{error:"invalid_symbol_batch"});
    const now=new Date().toISOString();
    const rows=[];
    for(const s of p.symbols){
      const numeric=["bid","ask","quote_time","point_size","digits","spread_points","tick_size","tick_value","contract_size","swap_long","swap_short","swap_mode","volume_min","volume_max","volume_step","stops_level_points","trade_mode","margin_required"];
      const optionalNumeric=["tick_value_profit","tick_value_loss","swap_rollover_3days","swap_sunday","swap_monday","swap_tuesday","swap_wednesday","swap_thursday","swap_friday","swap_saturday"];
      if(!s||typeof s.symbol!=="string"||s.symbol.length<1||s.symbol.length>32||numeric.some(k=>!Number.isFinite(Number(s[k])))||optionalNumeric.some(k=>s[k]!==undefined&&!Number.isFinite(Number(s[k])))) return json(400,{error:"invalid_symbol"});
      if(Number(s.bid)<=0||Number(s.ask)<Number(s.bid)||Number(s.point_size)<=0||Number(s.tick_size)<=0||Number(s.tick_value)<=0||Number(s.volume_min)<=0||Number(s.volume_step)<=0||Number(s.volume_max)<Number(s.volume_min)) return json(400,{error:"invalid_symbol_specification"});
      rows.push({user_id:userId,symbol:s.symbol,bid:s.bid,ask:s.ask,quote_time:new Date(Number(s.quote_time)*1000).toISOString(),point_size:s.point_size,digits:s.digits,spread_points:s.spread_points,tick_size:s.tick_size,tick_value:s.tick_value,contract_size:s.contract_size,volume_min:s.volume_min,volume_max:s.volume_max,volume_step:s.volume_step,stops_level_points:s.stops_level_points,trade_mode:s.trade_mode,margin_required:s.margin_required,specifications:{account_login:String(p.login??""),server:p.server,broker_utc_offset_seconds:p.broker_utc_offset_seconds===undefined?null:Number(p.broker_utc_offset_seconds),swap_long:Number(s.swap_long),swap_short:Number(s.swap_short),swap_mode:Number(s.swap_mode),swap_rollover_3days:s.swap_rollover_3days===undefined?null:Number(s.swap_rollover_3days),swap_multipliers:{sunday:s.swap_sunday===undefined?null:Number(s.swap_sunday),monday:s.swap_monday===undefined?null:Number(s.swap_monday),tuesday:s.swap_tuesday===undefined?null:Number(s.swap_tuesday),wednesday:s.swap_wednesday===undefined?null:Number(s.swap_wednesday),thursday:s.swap_thursday===undefined?null:Number(s.swap_thursday),friday:s.swap_friday===undefined?null:Number(s.swap_friday),saturday:s.swap_saturday===undefined?null:Number(s.swap_saturday)},tick_value_profit:s.tick_value_profit===undefined?null:Number(s.tick_value_profit),tick_value_loss:s.tick_value_loss===undefined?null:Number(s.tick_value_loss)},captured_at:now});
    }
    const res=await fetch(`${base}/rest/v1/market_symbol_snapshots?on_conflict=user_id,symbol`,{method:"POST",headers:{"Content-Type":"application/json","apikey":key,"Authorization":`Bearer ${key}`,"Prefer":"resolution=merge-duplicates,return=minimal"},body:JSON.stringify(rows)});
    if(!res.ok){console.error("market snapshot upsert failed",res.status,(await res.text()).slice(0,400));return json(502,{error:"market_snapshot_write_failed"});}
    return json(202,{accepted:true,type:"market_batch",symbols:rows.length});
  }
  if(p.type==="candle_batch"){
    if(p.is_demo!==true||p.server!=="FBS-Demo"||p.server_matches!==true) return json(403,{error:"demo_candle_validation_failed"});
    if(!Array.isArray(p.candles)||p.candles.length<1||p.candles.length>24) return json(400,{error:"invalid_candle_batch"});
    const rows=[];
    for(const c of p.candles){
      const values=["open","high","low","close","tick_volume","spread_points"];
      if(!c||typeof c.symbol!=="string"||c.symbol.length<1||c.symbol.length>32||c.timeframe!=="M5"||values.some(k=>!Number.isFinite(Number(c[k])))) return json(400,{error:"invalid_candle"});
      const candleOpenMs=typeof c.candle_open==="number"&&Number.isFinite(c.candle_open)&&c.candle_open>0&&c.candle_open<100000000000?c.candle_open*1000:typeof c.candle_open==="string"?Date.parse(c.candle_open):NaN;
      if(!Number.isFinite(candleOpenMs)||candleOpenMs<946684800000||candleOpenMs>Date.now()+300000) return json(400,{error:"invalid_candle_open"});
      const o=Number(c.open),h=Number(c.high),l=Number(c.low),cl=Number(c.close);
      if(o<=0||h<=0||l<=0||cl<=0||h<Math.max(o,cl,l)||l>Math.min(o,cl,h)||Number(c.tick_volume)<0||Number(c.spread_points)<0) return json(400,{error:"invalid_candle_ohlc"});
      const normalizedCandleOpenMs=Math.floor(candleOpenMs/300000)*300000;
      rows.push({user_id:userId,symbol:c.symbol,timeframe:"M5",candle_open:new Date(normalizedCandleOpenMs).toISOString(),open:o,high:h,low:l,close:cl,tick_volume:Math.trunc(Number(c.tick_volume)),spread_points:Math.trunc(Number(c.spread_points)),captured_at:new Date().toISOString()});
    }
    const res=await fetch(`${base}/rest/v1/market_candles?on_conflict=user_id,symbol,timeframe,candle_open`,{method:"POST",headers:{"Content-Type":"application/json","apikey":key,"Authorization":`Bearer ${key}`,"Prefer":"resolution=merge-duplicates,return=minimal"},body:JSON.stringify(rows)});
    if(!res.ok){console.error("market candle upsert failed",res.status,(await res.text()).slice(0,400));return json(502,{error:"market_candle_write_failed"});}
    return json(202,{accepted:true,type:"candle_batch",candles:rows.length});
  }
  if(p.type==="deal_batch"){
    if(p.is_demo!==true||p.server!=="FBS-Demo"||p.server_matches!==true) return json(403,{error:"demo_deal_validation_failed"});
    const login=String(p.login??""), currency=String(p.currency??"");
    if(!/^\d{4,20}$/.test(login)||! /^[A-Z]{3}$/.test(currency)) return json(400,{error:"invalid_deal_account"});
    if(!Array.isArray(p.deals)||p.deals.length<1||p.deals.length>24) return json(400,{error:"invalid_deal_batch"});
    const supported=new Set(["EURUSD","GBPUSD","USDJPY","USDCHF","AUDUSD","NZDUSD","USDCAD","USDCNH","USDSEK"]);
    const rows=[];
    for(const d of p.deals){
      const ticket=String(d?.deal_ticket??""), order=String(d?.order_ticket??""), positionId=String(d?.position_identifier??"");
      const nums=["volume","price","profit","commission","swap","fee","deal_time"];
      if(!d||!/^\d{1,20}$/.test(ticket)||(order!==""&&!/^\d{1,20}$/.test(order))||(positionId!==""&&!/^\d{1,20}$/.test(positionId))||
        typeof d.symbol!=="string"||!supported.has(d.symbol)||
        !["buy","sell"].includes(d.deal_type)||
        !["in","out","inout","out_by","unknown"].includes(d.entry_type)||
        nums.some(k=>!Number.isFinite(Number(d[k])))) return json(400,{error:"invalid_deal"});
      if(Number(d.volume)<=0||Number(d.price)<=0||Number(d.deal_time)<=0||Number(d.deal_time)>Date.now()/1000+300)
        return json(400,{error:"invalid_deal_values"});
      rows.push({user_id:userId,broker:"FBS",platform:"MT5",broker_server:"FBS-Demo",account_login:login,
        deal_ticket:ticket,order_ticket:order||null,position_identifier:positionId||null,symbol:d.symbol,deal_type:d.deal_type,entry_type:d.entry_type,
        volume:Number(d.volume),price:Number(d.price),profit:Number(d.profit),commission:Number(d.commission),
        swap:Number(d.swap),fee:Number(d.fee),account_currency:currency,
        deal_time:new Date(Number(d.deal_time)*1000).toISOString(),observed_at:new Date().toISOString()});
    }
    const res=await fetch(`${base}/rest/v1/trade_execution_observations?on_conflict=user_id,deal_ticket`,{method:"POST",
      headers:{"Content-Type":"application/json","apikey":key,"Authorization":`Bearer ${key}`,
        "Prefer":"resolution=merge-duplicates,return=minimal"},body:JSON.stringify(rows)});
    if(!res.ok){console.error("demo deal upsert failed",res.status,(await res.text()).slice(0,400));return json(502,{error:"demo_deal_write_failed"});}
    return json(202,{accepted:true,type:"deal_batch",deals:rows.length});
  }
  const login=String(p.login??""), server=p.server, currency=String(p.currency??"");
  const balance=Number(p.balance), equity=Number(p.equity), positions=Number(p.open_positions), connected=p.terminal_connected===true;
  if(p.is_demo!==true||server!=="FBS-Demo"||p.server_matches!==true)return json(403,{error:"demo_account_validation_failed"});
  if(!/^\d{4,20}$/.test(login)||!/^[A-Z]{3}$/.test(currency)||!Number.isFinite(balance)||balance<0||!Number.isFinite(equity)||equity<0||!Number.isInteger(positions)||positions<0||positions>100)return json(400,{error:"invalid_telemetry_fields"});
  // Legacy EA heartbeats explicitly clear v2 capability; invalid v2 snapshots
  // remain v2 but invalid, so the queue never silently assumes zero exposure.
  const v2=p.execution_protocol===2;
  const observed=typeof p.exposure_observed_at==="number"?p.exposure_observed_at*1000:NaN;
  const nonnegative=(v:any)=>typeof v==="number"&&Number.isFinite(v)&&v>=0;
  const exposureValid=v2&&connected&&currency==="USD"&&p.exposure_valid===true&&
    typeof p.hedging_supported==="boolean"&&p.exposure_count===positions&&
    Number.isInteger(p.pending_orders)&&p.pending_orders>=0&&p.pending_orders<=10000&&
    nonnegative(p.open_stop_risk_usd)&&nonnegative(p.open_fxbot_volume)&&nonnegative(p.account_margin_used)&&
    Number.isFinite(observed)&&observed<=Date.now()+1000&&observed>Date.now()-15000&&
    (positions===0?(p.open_fxbot_volume===0&&p.open_stop_risk_usd===0):p.open_fxbot_volume>0);
  const exposure={execution_protocol:v2?2:1,hedging_supported:v2&&p.hedging_supported===true,
    exposure_valid:exposureValid,exposure_observed_at:exposureValid?new Date(observed).toISOString():null,
    open_stop_risk_usd:exposureValid?p.open_stop_risk_usd:null,open_fxbot_volume:exposureValid?p.open_fxbot_volume:null,
    account_margin_used:exposureValid?p.account_margin_used:null,pending_orders:exposureValid?p.pending_orders:null};
  const ea_version=typeof p.ea_version==="string"&&/^\d{1,3}\.\d{3}$/.test(p.ea_version)?p.ea_version:null;
  const protection_ready=ea_version&&typeof p.protection_ready==="boolean"?connected&&v2&&currency==="USD"&&p.hedging_supported===true&&p.protection_ready:null;
  const row={ea_version,protection_ready,...exposure,user_id:userId,broker:"FBS",platform:"MT5",environment:"demo",account_login:login,broker_server:"FBS-Demo",broker_company:String(p.company??"FBS Markets Inc.").slice(0,120),account_currency:currency,account_balance:balance,account_equity:equity,open_positions:positions,terminal_connected:connected,connection_status:connected?"connected":"error",last_heartbeat_at:new Date().toISOString(),updated_at:new Date().toISOString()};
  const res=await fetch(`${base}/rest/v1/broker_connections?on_conflict=user_id,broker,platform`,{method:"POST",headers:{"Content-Type":"application/json","apikey":key,"Authorization":`Bearer ${key}`,"Prefer":"resolution=merge-duplicates,return=minimal"},body:JSON.stringify(row)});
  if(!res.ok){console.error("broker_connections upsert failed",res.status,(await res.text()).slice(0,400));return json(502,{error:"database_write_failed"});}
  // Optional telemetry must never invalidate an otherwise usable heartbeat.
  if(ea_version&&v2&&currency==="USD"&&Array.isArray(p.stop_events)){
    const events=[];
    for(const e of p.stop_events.slice(-24)){
      if(!e||typeof e.ticket!=="string"||!/^[1-9][0-9]{0,19}$/.test(e.ticket)||
        !Number.isInteger(e.at)||Math.abs(Date.now()-e.at*1000)>180000||!["buy","sell"].includes(e.side)||
        ![e.previous_sl,e.requested_sl,e.entry_price,e.mark_price,e.take_profit].every(x=>nonnegative(x)&&x>0)||
        !nonnegative(e.observed_sl)||![e.retcode,e.terminal_error].every(x=>Number.isInteger(x)&&x>=0&&x<=2147483647)||typeof e.ok!=="boolean")continue;
      const d=e.side==="buy"?1:-1;
      if(d*(e.requested_sl-e.previous_sl)<=0||d*(e.requested_sl-e.entry_price)<=0||d*(e.mark_price-e.requested_sl)<=0)continue;
      const result=!e.ok||e.retcode!==10009?"failed":e.observed_sl===e.requested_sl?"verified":"unconfirmed";
      events.push({user_id:userId,account_login:login,ea_version,ticket:e.ticket,attempted_at:new Date(e.at*1000).toISOString(),
        side:e.side,previous_sl:e.previous_sl,requested_sl:e.requested_sl,observed_sl:e.observed_sl||null,
        entry_price:e.entry_price,mark_price:e.mark_price,take_profit:e.take_profit,retcode:e.retcode,terminal_error:e.terminal_error,result});
    }
    if(events.length)try{
      const saved=await fetch(base+"/rest/v1/fxbot_stop_events?on_conflict=user_id,account_login,attempted_at,ticket",{
        method:"POST",headers:{"Content-Type":"application/json",apikey:key,Authorization:"Bearer "+key,Prefer:"resolution=ignore-duplicates,return=minimal"},body:JSON.stringify(events)});
      if(!saved.ok)console.error("stop_event_write_failed",saved.status);
    }catch{console.error("stop_event_write_unavailable");}
  }
  // Keep a lightweight equity trail for the server-side daily-loss lockout.
  // At most one snapshot per account per minute; a failed snapshot never weakens execution checks.
  const snapshotCutoff=new Date(Date.now()-60000).toISOString();
  const snapshotUrl=`${base}/rest/v1/equity_snapshots?user_id=eq.${encodeURIComponent(userId)}&select=id&captured_at=gte.${encodeURIComponent(snapshotCutoff)}&limit=1`;
  const recentSnapshot=await fetch(snapshotUrl,{headers:{"apikey":key,"Authorization":`Bearer ${key}`}});
  if(recentSnapshot.ok){
    const existing=await recentSnapshot.json();
    if(!Array.isArray(existing)||existing.length===0){
      const snapshotRes=await fetch(`${base}/rest/v1/equity_snapshots`,{
        method:"POST",
        headers:{"Content-Type":"application/json","apikey":key,"Authorization":`Bearer ${key}`,"Prefer":"return=minimal"},
        body:JSON.stringify({user_id:userId,balance,equity,currency,captured_at:new Date().toISOString()})
      });
      if(!snapshotRes.ok) console.error("equity snapshot insert failed",snapshotRes.status,(await snapshotRes.text()).slice(0,300));
    }
  }else{
    console.error("equity snapshot lookup failed",recentSnapshot.status,(await recentSnapshot.text()).slice(0,300));
  }
  if(p.market_diagnostic && typeof p.market_diagnostic==="object"){
    const d=p.market_diagnostic;
    const event={user_id:userId,severity:"info",event_type:"mt5_market_diagnostic",message:"MT5 market telemetry diagnostic",details:{selected:Number(d.selected)||0,valid:Number(d.valid)||0,result:Number(d.result)||0,error:Number(d.error)||0,bytes:Number(d.bytes)||0,observed_at:Number(d.observed_at)||0}};
    const logRes=await fetch(`${base}/rest/v1/bot_events`,{method:"POST",headers:{"Content-Type":"application/json","apikey":key,"Authorization":`Bearer ${key}`,"Prefer":"return=minimal"},body:JSON.stringify(event)});
    if(!logRes.ok) console.error("market diagnostic event insert failed",logRes.status,(await logRes.text()).slice(0,300));
  }
  return json(202,{accepted:true,connection_status:row.connection_status});
});
