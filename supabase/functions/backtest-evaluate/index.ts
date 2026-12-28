import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const EVALUATOR_VERSION = "bounded-history-v2";
const SYMBOLS = ["EURUSD"];
const MAX_SIGNAL_HISTORY = 250;
const MIN_TRAIN = 500, MIN_TEST = 100, MIN_HISTORY = MIN_TRAIN + MIN_TEST, MIN_TRADES = 30;
const WINDOW_SIZE = 5000, WINDOW_COUNT = 3, REQUIRED_BARS = WINDOW_SIZE * WINDOW_COUNT;
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" }
});

function num(v: unknown, key: string, min = 0): number {
  const n = Number(v);
  if (v === null || v === undefined || v === "" || !Number.isFinite(n) || n < min) throw new Error("invalid_" + key);
  return n;
}
function signedNum(v: unknown, key: string): number {
  const n = Number(v);
  if (v === null || v === undefined || v === "" || !Number.isFinite(n)) throw new Error("invalid_" + key);
  return n;
}
function rolloverDays(entryTime:string,exitTime:string,multipliers:Record<string,number>={},brokerUtcOffsetSeconds=0) {
  const offsetMs=brokerUtcOffsetSeconds*1000;
  if(!Number.isFinite(offsetMs)||Math.abs(offsetMs)>14*60*60*1000)throw new Error("invalid_broker_utc_offset");
  const entry=new Date(Date.parse(entryTime)+offsetMs), exit=new Date(Date.parse(exitTime)+offsetMs);
  if(!Number.isFinite(entry.getTime())||!Number.isFinite(exit.getTime())||exit<=entry)return 0;
  let total=0;
  const day=new Date(Date.UTC(entry.getUTCFullYear(),entry.getUTCMonth(),entry.getUTCDate()+1));
  const end=Date.UTC(exit.getUTCFullYear(),exit.getUTCMonth(),exit.getUTCDate());
  const names=["sunday","monday","tuesday","wednesday","thursday","friday","saturday"];
  while(day.getTime()<=end) {
    const key=names[day.getUTCDay()];
    const multiplier=Number(multipliers[key]??1);
    if(!Number.isFinite(multiplier)||multiplier<0)throw new Error("invalid_swap_rollover_multiplier");
    total+=multiplier;
    day.setUTCDate(day.getUTCDate()+1);
  }
  return total;
}
// Use indexed, bounded history rather than allocating and mapping arrays on every bar.
// The EMA seed is still the SMA of the first p closes in this exact history.
function meanRange(bars:any[],start:number,end:number):number {
  let sum=0;
  for(let j=start;j<end;j++)sum+=Number(bars[j].close);
  return sum/(end-start);
}
function emaPair(bars:any[],start:number,end:number,p:number):[number,number] {
  let prev=meanRange(bars,start,start+p);
  const alpha=2/(p+1);
  for(let j=start+p;j<end;j++)prev=alpha*Number(bars[j].close)+(1-alpha)*prev;
  return [alpha*Number(bars[end].close)+(1-alpha)*prev,prev];
}
function rsiAt(bars:any[],end:number):number {
  let gains=0,losses=0;
  for(let j=end-13;j<=end;j++){
    const d=Number(bars[j].close)-Number(bars[j-1].close);
    gains+=Math.max(0,d);losses+=Math.max(0,-d);
  }
  const g=gains/14,l=losses/14;
  return l===0?100:100-100/(1+g/l);
}
function atrAt(bars:any[],end:number,point:number):number|null {
  let total=0;
  for(let j=end-13;j<=end;j++){
    const b=bars[j],prev=Number(bars[j-1].close);
    total+=Math.max(Number(b.high)-Number(b.low),Math.abs(Number(b.high)-prev),Math.abs(Number(b.low)-prev));
  }
  const v=(total/14)/point;
  return Number.isFinite(v)&&v>0?v:null;
}
function signalFor(name:string,bars:any[],start:number,end:number,point:number):any|null {
  const length=end-start+1;
  let side:string|null=null,sl=1.5,tp=2;
  if(name==="sma_10_30_atr"&&length>=32){
    const f=meanRange(bars,end-9,end+1),s=meanRange(bars,end-29,end+1);
    const fp=meanRange(bars,end-10,end),sp=meanRange(bars,end-30,end);
    if(fp<=sp&&f>s)side="buy";
    else if(fp>=sp&&f<s)side="sell";
  }else if(name==="ema_8_21_atr"&&length>=36){
    const [f,fp]=emaPair(bars,start,end,8),[s,sp]=emaPair(bars,start,end,21);
    if(fp<=sp&&f>s)side="buy";
    else if(fp>=sp&&f<s)side="sell";
  }else if(name==="rsi_14_reentry"&&length>=17){
    const now=rsiAt(bars,end),prev=rsiAt(bars,end-1);
    if(prev<30&&now>=30)side="buy";
    else if(prev>70&&now<=70)side="sell";
    sl=1.25;tp=1.5;
  }else if(name==="ema_rsi_pullback_atr"&&length>=65){
    // No EMA calculation is needed unless RSI crosses one of the original thresholds.
    const now=rsiAt(bars,end),prev=rsiAt(bars,end-1);
    const buy=prev<40&&now>=40,sell=prev>60&&now<=60;
    if(!buy&&!sell)return null;
    const [fast,prevFast]=emaPair(bars,start,end,20),[slow,prevSlow]=emaPair(bars,start,end,50);
    const close=Number(bars[end].close);
    if(buy&&fast>slow&&prevFast>=prevSlow&&close>slow)side="buy";
    else if(sell&&fast<slow&&prevFast<=prevSlow&&close<slow)side="sell";
    sl=1;tp=1.5;
  }
  if(!side)return null;
  const a=atrAt(bars,end,point);
  return a?{side,sl:a*sl,tp:a*tp}:null;
}
function signalLookup(bars:any[],warmup:any[],name:string,point:number) {
  // At i=0 we need at most 249 preceding candles; once the segment supplies all
  // 250 bars, no warm-up candles may be included. Avoid slice(-0) (the full array).
  const prefix=warmup.slice(-(MAX_SIGNAL_HISTORY-1));
  const history=prefix.concat(bars),offset=prefix.length;
  const cache:any[]=new Array(bars.length);
  return (i:number)=>{
    if(cache[i]===undefined){
      const end=offset+i,start=Math.max(0,end+1-MAX_SIGNAL_HISTORY);
      cache[i]=signalFor(name,history,start,end,point);
    }
    return cache[i];
  };
}
function runSegment(bars:any[],warmup:any[],name:string,cost:any,risk:any,lookup=signalLookup(bars,warmup,name,cost.point_size)) {
  const trades:any[]=[]; let equity=risk.capital, i=0, signalsDetected=0, minimumLotSkips=0, lastRiskBudget=0, lastMinimumLotRisk=0;
  const point=cost.point_size, tick=cost.tick_size, slip=cost.slippage_points_per_side*point;
  while(i<bars.length-1) {
    const sig=lookup(i);
    if(!sig){i++;continue;}
    signalsDetected++;
    const e=bars[i+1], spr=e.spread_points*point;
    const entry=sig.side==="buy"?e.open+spr+slip:e.open-slip;
    const stopDist=sig.sl*point, targetDist=sig.tp*point;
    const stop=sig.side==="buy"?entry-stopDist:entry+stopDist;
    const target=sig.side==="buy"?entry+targetDist:entry-targetDist;
    const budget=Math.min(equity,risk.capital)*risk.risk_pct/100;
    const perLot=stopDist/tick*cost.tick_value_account_currency+
      (e.spread_points+2*cost.slippage_points_per_side)*point/tick*cost.tick_value_account_currency+
      cost.commission_per_lot_round_turn;
    let volume=Math.floor((budget/perLot+1e-12)/cost.volume_step)*cost.volume_step;
    volume=Math.min(volume,cost.volume_max);
    lastRiskBudget=budget; lastMinimumLotRisk=perLot*cost.volume_min;
    if(!Number.isFinite(volume)||volume+1e-12<cost.volume_min){minimumLotSkips++;i++;continue;}
    let exit=bars.length-1, exitPrice=0, reason="end_of_test";
    for(let j=i+1;j<bars.length;j++){
      const b=bars[j], sp=b.spread_points*point, askHigh=b.high+sp, askLow=b.low+sp;
      if(sig.side==="buy"){
        if(b.low<=stop){exit=j;exitPrice=Math.min(stop,b.open)-slip;reason="stop_loss";break;}
        if(b.high>=target){exit=j;exitPrice=Math.max(target,b.open)-slip;reason="take_profit";break;}
      }else{
        if(askHigh>=stop){exit=j;exitPrice=Math.max(stop,b.open+sp)+slip;reason="stop_loss";break;}
        if(askLow<=target){exit=j;exitPrice=Math.min(target,b.open+sp)+slip;reason="take_profit";break;}
      }
    }
    if(reason==="end_of_test"){const b=bars[exit];exitPrice=sig.side==="buy"?b.close-slip:b.close+b.spread_points*point+slip;}
    const move=sig.side==="buy"?exitPrice-entry:entry-exitPrice;
    const gross=move/tick*cost.tick_value_account_currency*volume;
    const commission=cost.commission_per_lot_round_turn*volume;
    const rolloverUnits=rolloverDays(e.candle_open,bars[exit].candle_open,cost.swap_multipliers,cost.broker_utc_offset_seconds);
    const swap=(sig.side==="buy"?cost.swap_long_per_lot_per_24h:cost.swap_short_per_lot_per_24h)*volume*rolloverUnits;
    const net=gross-commission+swap;
    trades.push({side:sig.side,entry_time:e.candle_open,exit_time:bars[exit].candle_open,entry_price:entry,exit_price:exitPrice,volume,exit_reason:reason,gross_pnl:gross,commission,swap,net_pnl:net});
    equity+=net;i=exit+1;
  }
  return {...summarizeTrades(trades,risk.capital),diagnostics:{signals_detected:signalsDetected,skipped_minimum_lot:minimumLotSkips,last_risk_budget_usd:lastRiskBudget,last_minimum_lot_risk_usd:lastMinimumLotRisk}};
}
function summarizeTrades(trades:any[],capital:number) {
  let peak=capital,dd=0,gp=0,gl=0,eq=capital;
  for(const t of trades){
    if(t.net_pnl>0)gp+=t.net_pnl;else gl+=Math.abs(t.net_pnl);
    eq+=t.net_pnl;peak=Math.max(peak,eq);if(peak>0)dd=Math.max(dd,(peak-eq)/peak*100);
  }
  const net=trades.reduce((s,t)=>s+t.net_pnl,0);
  return {trade_count:trades.length,win_rate_pct:trades.length?trades.filter(t=>t.net_pnl>0).length/trades.length*100:0,
    net_profit:net,ending_equity:capital+net,profit_factor:gl?gp/gl:null,expectancy_per_trade:trades.length?net/trades.length:0,
    max_drawdown_pct:dd,gross_profit:gp,gross_loss:gl,commission_paid:trades.reduce((s,t)=>s+t.commission,0),
    swap_net:trades.reduce((s,t)=>s+t.swap,0),trades};
}
function aggregateRuns(runs:any[],capital:number) {
  const trades=runs.flatMap((r:any)=>r.trades||[]);
  const grossProfit=runs.reduce((s:number,r:any)=>s+Number(r.gross_profit||0),0);
  const grossLoss=runs.reduce((s:number,r:any)=>s+Number(r.gross_loss||0),0);
  const netProfit=runs.reduce((s:number,r:any)=>s+Number(r.net_profit||0),0);
  return {
    trade_count:trades.length,
    win_rate_pct:trades.length?trades.filter((t:any)=>Number(t.net_pnl)>0).length/trades.length*100:0,
    net_profit:netProfit,
    ending_equity:capital*runs.length+netProfit,
    profit_factor:grossLoss>0?grossProfit/grossLoss:null,
    expectancy_per_trade:trades.length?netProfit/trades.length:0,
    max_drawdown_pct:runs.reduce((m:number,r:any)=>Math.max(m,Number(r.max_drawdown_pct||0)),0),
    gross_profit:grossProfit,
    gross_loss:grossLoss,
    commission_paid:runs.reduce((s:number,r:any)=>s+Number(r.commission_paid||0),0),
    swap_net:runs.reduce((s:number,r:any)=>s+Number(r.swap_net||0),0),
    trades
  };
}
function evaluate(bars:any[],name:string,cost:any,risk:any) {
  if(bars.length!==REQUIRED_BARS)throw new Error("three_complete_research_windows_required");
  const windowResults:any[]=[],oosRuns:any[]=[],stressRuns:any[]=[],trainRuns:any[]=[];
  const stressCost={...cost,slippage_points_per_side:cost.slippage_points_per_side+2};
  for(let index=0;index<WINDOW_COUNT;index++){
    const windowBars=bars.slice(index*WINDOW_SIZE,(index+1)*WINDOW_SIZE);
    const train=windowBars.slice(0,MIN_TRAIN),test=windowBars.slice(MIN_TRAIN);
    const trainingRun=runSegment(train,[],name,cost,risk);
    // Stress changes execution costs only, so both simulations can reuse price signals.
    const lookup=signalLookup(test,train,name,cost.point_size);
    const oosRun=runSegment(test,train,name,cost,risk,lookup);
    const stressBars=test.map((b:any)=>({...b,spread_points:b.spread_points+5}));
    const stressRun=runSegment(stressBars,train,name,stressCost,risk,lookup);
    trainRuns.push(trainingRun);oosRuns.push(oosRun);stressRuns.push(stressRun);
    const oosMetrics={...oosRun,trades:undefined};
    const stressMetrics={...stressRun,trades:undefined};
    windowResults.push({
      window:index+1,
      training:{from:train[0].candle_open,to:train[train.length-1].candle_open,candles:train.length,metrics:{...trainingRun,trades:undefined}},
      out_of_sample:{from:test[0].candle_open,to:test[test.length-1].candle_open,candles:test.length,metrics:oosMetrics},
      cost_sensitivity:{metrics:stressMetrics}
    });
  }
  const oos=aggregateRuns(oosRuns,risk.capital);
  const stress=aggregateRuns(stressRuns,risk.capital);
  const windowPass=(o:any)=>o.trade_count>=MIN_TRADES&&o.net_profit>0&&(o.profit_factor===null?o.gross_profit>0:o.profit_factor>1)&&o.max_drawdown_pct<=risk.max_drawdown_pct;
  const oosPass=oosRuns.every(windowPass);
  const stressPass=stressRuns.every(windowPass);
  const enough=oosRuns.every((r:any)=>r.trade_count>=MIN_TRADES)&&stressRuns.every((r:any)=>r.trade_count>=MIN_TRADES);
  const pass=oosPass&&stressPass;
  const diagnostics=oosRuns.reduce((sum:any,r:any)=>({
    signals_detected:sum.signals_detected+Number(r.diagnostics?.signals_detected||0),
    skipped_minimum_lot:sum.skipped_minimum_lot+Number(r.diagnostics?.skipped_minimum_lot||0)
  }),{signals_detected:0,skipped_minimum_lot:0});
  return {
    status:!enough?"insufficient_trade_sample":pass?"eligible_for_demo_forward_test":"not_validated",
    execution_enabled:false,strategy_ranked:false,diagnostics,
    walk_forward_method:"Three non-overlapping 5,000-candle historical windows. Each window uses its first 500 completed M5 candles as warm-up and evaluates the following 4,500 candles out of sample. Equity resets between windows. Eligibility requires every window to pass independently under historical and stressed costs.",
    cost_sensitivity:{scenario:"Each window: historical spread + 0.5 pip and slippage + 2 points per side",metrics:stress,passed:stressPass},
    validation_rules:{
      windows:WINDOW_COUNT,candles_per_window:WINDOW_SIZE,minimum_train_candles:MIN_TRAIN,
      out_of_sample_candles_per_window:WINDOW_SIZE-MIN_TRAIN,
      minimum_trades_per_window:MIN_TRADES,
      every_window_must_pass:true,oos_net_profit_positive:true,oos_profit_factor_above:1,
      oos_drawdown_limit_pct:risk.max_drawdown_pct,stress_must_pass_every_window:true
    },
    train:{candles:MIN_TRAIN,folds:trainRuns.map((r:any,i:number)=>({fold:i+1,metrics:{...r,trades:undefined}}))},
    out_of_sample:{candles:(WINDOW_SIZE-MIN_TRAIN)*WINDOW_COUNT,metrics:oos,trades:oos.trades},
    windows:windowResults,
    folds:windowResults.map((w:any)=>({fold:w.window,training:w.training,out_of_sample:w.out_of_sample}))
  };
}
async function rest(path:string,service:string,method="GET",body?:unknown) {
  const base=Deno.env.get("SUPABASE_URL")!;
  const res=await fetch(base+"/rest/v1/"+path,{method,headers:{"apikey":service,"Authorization":"Bearer "+service,
    "Content-Type":"application/json","Prefer":method==="POST"?"return=minimal":"count=exact"},body:body?JSON.stringify(body):undefined});
  const raw=await res.text();if(!res.ok)throw new Error("database_request_failed_"+res.status+":"+raw.slice(0,300));
  return raw?JSON.parse(raw):[];
}
Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS")return new Response("ok",{headers:CORS});
  if(req.method!=="POST")return json({error:"method_not_allowed"},405);
  try{
    const auth=req.headers.get("Authorization")||"";
    if(!auth.startsWith("Bearer "))return json({error:"authentication_required"},401);
    const base=Deno.env.get("SUPABASE_URL")!,anon=Deno.env.get("SUPABASE_ANON_KEY")!,service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const userRes=await fetch(base+"/auth/v1/user",{headers:{apikey:anon,Authorization:auth}});
    if(!userRes.ok)return json({error:"invalid_session"},401);
    const user=await userRes.json();if(!user?.id)return json({error:"invalid_session"},401);
    const payload=await req.json();
    const runId=payload.run_id===undefined?null:String(payload.run_id);
    if(runId!==null&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId))return json({error:"invalid_run_id"},400);
    const symbol=String(payload.symbol||"").toUpperCase();
    if(!SYMBOLS.includes(symbol))return json({error:"unsupported_symbol"},400);
    const allowedStrategies=["sma_10_30_atr","ema_8_21_atr","rsi_14_reentry","ema_rsi_pullback_atr"];
    const requestedStrategy=payload.strategy_key===undefined?null:String(payload.strategy_key);
    if(requestedStrategy!==null&&!allowedStrategies.includes(requestedStrategy))return json({error:"unsupported_strategy"},400);
    const [broker,settings,costRows,symbolRows]=await Promise.all([
      rest("broker_connections?user_id=eq."+user.id+"&broker=eq.FBS&platform=eq.MT5&select=environment,broker_server,account_currency,terminal_connected&limit=1",service),
      rest("bot_settings?user_id=eq."+user.id+"&select=starting_balance_amount,starting_balance_currency,risk_per_trade_pct,daily_loss_limit_pct&limit=1",service),
      rest("backtest_cost_profiles?user_id=eq."+user.id+"&symbol=eq."+symbol+"&select=*&limit=1",service),
      rest("market_symbol_snapshots?user_id=eq."+user.id+"&symbol=eq."+symbol+"&select=specifications&order=captured_at.desc&limit=1",service)
    ]);
    if(!broker[0]||broker[0].environment!=="demo"||broker[0].broker_server!=="FBS-Demo"||broker[0].account_currency!=="USD")
      return json({error:"verified_fbs_demo_usd_account_required"},409);
    const costRow=costRows[0];if(!costRow||costRow.costs_confirmed!==true)return json({error:"confirmed_cost_profile_required",symbol},409);
    const symbolSpec=symbolRows[0]?.specifications||{};
    const swapMultipliers=symbolSpec.swap_multipliers&&typeof symbolSpec.swap_multipliers==="object" ? symbolSpec.swap_multipliers : {};
    const brokerUtcOffsetSeconds=Number(symbolSpec.broker_utc_offset_seconds);
    if(symbolSpec.broker_utc_offset_seconds===null||symbolSpec.broker_utc_offset_seconds===undefined||!Number.isFinite(brokerUtcOffsetSeconds)||Math.abs(brokerUtcOffsetSeconds)>14*60*60)return json({error:"broker_timezone_offset_missing_refresh_mt5_ea"},409);
    const setting=settings[0]||{};
    if(setting.starting_balance_currency!=="USD")return json({error:"backtest_allocation_must_be_usd"},409);
    const cost={point_size:num(costRow.point_size,"point_size",Number.MIN_VALUE),tick_size:num(costRow.tick_size,"tick_size",Number.MIN_VALUE),
      tick_value_account_currency:num(costRow.tick_value_account_currency,"tick_value",Number.MIN_VALUE),
      volume_min:num(costRow.volume_min,"volume_min",Number.MIN_VALUE),volume_max:num(costRow.volume_max,"volume_max",Number.MIN_VALUE),
      volume_step:num(costRow.volume_step,"volume_step",Number.MIN_VALUE),commission_per_lot_round_turn:num(costRow.commission_per_lot_round_turn,"commission"),
      slippage_points_per_side:num(costRow.slippage_points_per_side,"slippage"),swap_long_per_lot_per_24h:signedNum(costRow.swap_long_per_lot_per_24h,"swap_long"),
      swap_short_per_lot_per_24h:signedNum(costRow.swap_short_per_lot_per_24h,"swap_short"),swap_multipliers:swapMultipliers,broker_utc_offset_seconds:brokerUtcOffsetSeconds};
    const allocation=num(setting.starting_balance_amount??10,"allocation",Number.MIN_VALUE);
    const risk={capital:allocation,risk_pct:num(setting.risk_per_trade_pct??1,"risk_pct",Number.MIN_VALUE),
      max_drawdown_pct:num(setting.daily_loss_limit_pct??4,"max_drawdown",Number.MIN_VALUE)};
    const candleRows:any[]=[];
    // PostgREST may cap each response at 1,000 rows; page explicitly to obtain the full 5,000-bar test window.
    for(let offset=0;offset<REQUIRED_BARS;offset+=1000){
      const page=await rest("market_candles?user_id=eq."+user.id+"&symbol=eq."+symbol+"&timeframe=eq.M5&select=candle_open,open,high,low,close,tick_volume,spread_points&order=candle_open.desc&limit=1000&offset="+offset,service);
      candleRows.push(...page);
      if(page.length<1000)break;
    }
    if(candleRows.length<REQUIRED_BARS)return json({error:"insufficient_history",symbol,candles:candleRows.length,required:REQUIRED_BARS},409);
    candleRows.reverse(); // Query newest-first, then evaluate three complete historical windows.
    const bars=candleRows.map((b:any)=>({...b,open:num(b.open,"open",Number.MIN_VALUE),high:num(b.high,"high",Number.MIN_VALUE),
      low:num(b.low,"low",Number.MIN_VALUE),close:num(b.close,"close",Number.MIN_VALUE),spread_points:num(b.spread_points,"spread",0)}));
    for(let i=1;i<bars.length;i++)if(Date.parse(bars[i].candle_open)<=Date.parse(bars[i-1].candle_open))throw new Error("candles_not_chronological");
    const names=requestedStrategy?[requestedStrategy]:allowedStrategies,results=[];
    for(const key of names){
      const result=evaluate(bars,key,cost,risk);
      const metrics={...result,evaluator_version:EVALUATOR_VERSION,run_id:runId,account_currency:"USD",allocation_usd:allocation,cost_profile_updated_at:costRow.updated_at,
        data_candles:bars.length,first_candle:bars[0].candle_open,last_candle:bars[bars.length-1].candle_open,
        assumptions:"M5 OHLC bid bars; next-bar entries; conservative stop-first when SL and TP touch same bar; estimated costs; rolling walk-forward OOS folds"};
      await rest("strategy_evaluations",service,"POST",[{user_id:user.id,symbol,timeframe:"M5",strategy_key:key,
        score:null,sample_trades:result.out_of_sample.metrics.trade_count,metrics,
        tested_from:bars[0].candle_open,tested_to:bars[bars.length-1].candle_open,status:"complete"}]);
      results.push({strategy_key:key,evaluator_version:EVALUATOR_VERSION,run_id:runId,...result});
    }
    return json({symbol,candles:bars.length,execution_enabled:false,results});
  }catch(e){return json({error:String(e?.message||e)},400);}
});
