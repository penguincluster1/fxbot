import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = "https://rozfwcokrccqdxtxcryr.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_mHqWqzwX6Kcoup9WD91TIw__ZAuFmuk";
const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

const $ = (id) => document.getElementById(id);
const authPanel = $("auth-panel");
const dashboard = $("dashboard");
const authMessage = $("auth-message");
const settingsMessage = $("settings-message");
let telemetryTimer = null;
let marketTimer = null;
let candleTimer = null;
let orderTimer = null;
let performanceTimer = null;
let backtestProfiles = new Map();
let affordabilityContext = null;
let verifiedDemoEquity = null;
const BACKTEST_STRATEGIES = ["sma_10_30_atr","ema_8_21_atr","rsi_14_reentry","ema_rsi_pullback_atr"];
const BACKTEST_EVALUATOR_VERSION = "bounded-history-v2";
let backtestRunning = false;
const backtestRunMemory = new Map();

// Track the latest dashboard attempt per account and pair. A saved result is
// confirmed by its server-persisted run_id, not by a client timestamp alone.
function backtestRunKey(userId,symbol) { return "fxbot.backtest-attempt.v2:"+userId+":"+symbol; }
function getBacktestAttempt(userId,symbol) {
  const key=backtestRunKey(userId,symbol);
  if(backtestRunMemory.has(key))return backtestRunMemory.get(key);
  try{return JSON.parse(localStorage.getItem(key)||"null");}catch{return null;}
}
function saveBacktestAttempt(userId,symbol,attempt) {
  const key=backtestRunKey(userId,symbol);
  backtestRunMemory.set(key,attempt);
  try{localStorage.setItem(key,JSON.stringify(attempt));}catch{}
}
function backtestFreshness(item,attempt,strategy) {
  const current=attempt?.strategies?.[strategy];
  const latest=attempt?.id && item?.metrics?.run_id===attempt.id;
  if(latest)return "Saved in latest attempt";
  if(current==="failed")return item?"Failed · previous result retained":"Failed · no saved result";
  if(current==="saved")return "Saved response · row not confirmed";
  if(current==="running"||current==="pending")return item?"Not yet confirmed · previous result":"Not yet confirmed";
  return attempt?"Not requested in latest attempt":"Previously saved";
}

function message(node, text, kind = "") {
  node.textContent = text;
  node.className = "form-message" + (kind ? " " + kind : "");
}

function money(value, currency) {
  return new Intl.NumberFormat(undefined, {
    style: "currency", currency, maximumFractionDigits: 2
  }).format(Number(value));
}

function recommendedDailyLoss(risk) {
  return Math.min(20, Math.max(2, risk * 4));
}

function recommendedMaxPositions(dailyLoss, risk) {
  if (!(risk > 0) || !(dailyLoss > 0)) return 1;
  return Math.max(1, Math.min(5, Math.floor(dailyLoss / risk)));
}

function updateRiskSummary() {
  updateDemoEquityDisplay();
}

function updateRiskRecommendations() {
  const risk = Number($("risk").value);
  if (!(risk > 0) || !Number.isFinite(risk)) return;
  if ($("daily-loss-auto").checked) {
    $("daily-loss").value = recommendedDailyLoss(risk).toFixed(2);
  }
  if ($("max-positions-auto").checked) {
    $("max-positions").value = recommendedMaxPositions(Number($("daily-loss").value), risk);
  }
  updateRiskSummary();
}

function updateDemoEquityDisplay() {
  const amount = verifiedDemoEquity;
  const risk = Number($("risk").value);
  const available = Number.isFinite(amount) && amount > 0;
  $("demo-target").textContent = available ? money(amount, "USD") : "N/A";
  $("guard-allocation").textContent = available ? money(amount, "USD") : "N/A";
  $("risk-budget").textContent = Number.isFinite(risk) ? `${risk}% / ${available ? money(amount * risk / 100, "USD") : "N/A"}` : "N/A";
  renderMinimumLotAffordability();
  if ($("guard-daily-loss")) $("guard-daily-loss").textContent = $("daily-loss").value ? $("daily-loss").value + "%" : "N/A";
  if ($("guard-max-positions")) $("guard-max-positions").textContent = $("max-positions").value || "N/A";
}

function showSession(session) {
  const signedIn = Boolean(session?.user);
  authPanel.hidden = signedIn;
  dashboard.hidden = !signedIn;
  $("header-status").textContent = signedIn ? "Signed in" : "Not signed in";
  if (signedIn) $("user-email").textContent = session.user.email || "Account";
  if (!signedIn) {
    verifiedDemoEquity = null;
    if (telemetryTimer) clearInterval(telemetryTimer);
    if (marketTimer) clearInterval(marketTimer);
    if (candleTimer) clearInterval(candleTimer);
    telemetryTimer = null;
    marketTimer = null;
    candleTimer = null;
    if (orderTimer) clearInterval(orderTimer);
  if (performanceTimer) clearInterval(performanceTimer);
    orderTimer = null;
  }
}

async function loadSettings(userId) {
  const { data, error } = await supabase.from("bot_settings")
    .select("mode,risk_per_trade_pct,daily_loss_limit_pct,max_open_positions,daily_loss_auto,max_open_positions_auto,live_trading_enabled")
    .eq("user_id", userId).maybeSingle();
  if (error) throw error;
  if (!data) {
    const { error: insertError } = await supabase.from("bot_settings").insert({ user_id: userId });
    if (insertError && insertError.code !== "23505") throw insertError;
    return loadSettings(userId);
  }
  $("mode").value = ["manual", "approval", "automatic"].includes(data.mode) ? data.mode : "approval";
  $("risk").value = Number(data.risk_per_trade_pct);
  $("daily-loss").value = Number(data.daily_loss_limit_pct);
  $("max-positions").value = data.max_open_positions;
  $("daily-loss-auto").checked = data.daily_loss_auto ?? true;
  $("max-positions-auto").checked = data.max_open_positions_auto ?? true;
  $("daily-loss").disabled = $("daily-loss-auto").checked;
  $("max-positions").disabled = $("max-positions-auto").checked;
  updateRiskRecommendations();
  updateDemoEquityDisplay();
  await Promise.allSettled([loadBacktestCostEditor(userId), loadBacktestReadiness(userId), loadBacktestEvaluations(userId)]);
}

function diagnosticReasonText(result) {
  const messages = {
    authentication_required: "Sign in again before creating an order.",
    invalid_diagnostic_parameters: "Use a stop between 2 and 50 pips and a target between 2 and 100 pips.",
    verified_fbs_demo_usd_account_required: "A fresh connected FBS-Demo account in USD is required. No order was created.",
    max_open_positions_reached: "Your maximum open-position limit has been reached.",
    unresolved_order_exists: "An order is already queued, claimed or submitted. Reconcile it before creating another.",
    daily_equity_baseline_unavailable: "Today's starting equity snapshot is missing. Wait for the MT5 heartbeat/equity feed.",
    daily_loss_limit_reached: "The configured daily loss lockout has been reached.",
    fresh_tradeable_eurusd_quote_required: "A fresh EURUSD quote with valid broker specifications and acceptable spread is required.",
    stop_distance_below_broker_minimum: "The stop distance is below the broker's minimum stop level. Increase the stop distance.",
    invalid_risk_calculation: "The broker risk calculation is unavailable. No order was created.",
    minimum_lot_exceeds_risk_budget: "The broker minimum lot exceeds your saved risk budget. Increase neither the lot nor the risk limit; No order was created.",
    risk_or_margin_budget_exceeded: "The order exceeds the saved risk or demo margin budget."
  };
  let text = messages[result?.reason] || ("Order not queued: " + String(result?.reason || "unknown_block"));
  if (result?.reason === "minimum_lot_exceeds_risk_budget") {
    text += " Minimum-lot estimated risk: $" + Number(result.minimum_lot_risk_usd || 0).toFixed(2) +
      "; current budget: $" + Number(result.risk_budget_usd || 0).toFixed(2) + ".";
  }
  return text;
}

// Experimental orders are labelled separately from diagnostics and validated strategies.
function renderExperimentRows(body,rows,columns,emptyText){
  body.replaceChildren();
  if(!rows.length){const tr=document.createElement("tr"),td=document.createElement("td");td.colSpan=columns;td.textContent=emptyText;tr.append(td);body.append(tr);return;}
  for(const values of rows){const tr=document.createElement("tr");for(const value of values){const td=document.createElement("td");td.textContent=String(value??"N/A");tr.append(td);}body.append(tr);}
}
function summarizeExperiment(orders){
  const closed=orders.filter(x=>x.trade_status==="closed"&&x.net_realized_pnl!==null&&Number.isFinite(Number(x.net_realized_pnl)));
  const byClose=[...closed].sort((a,b)=>Date.parse(a.closed_at)-Date.parse(b.closed_at));
  let net=0,peak=0,drawdown=0;
  for(const item of byClose){net+=Number(item.net_realized_pnl);peak=Math.max(peak,net);drawdown=Math.max(drawdown,peak-net);}
  const slippage=orders.filter(x=>x.adverse_entry_slippage_pips!==null&&x.adverse_entry_slippage_pips!==undefined&&Number.isFinite(Number(x.adverse_entry_slippage_pips)));
  return {closed:closed.length,wins:closed.filter(x=>Number(x.net_realized_pnl)>0).length,net,drawdown,
    costs:closed.reduce((total,x)=>total+Number(x.commission||0)+Number(x.swap||0)+Number(x.fee||0),0),
    slippage:slippage.length?slippage.reduce((sum,x)=>sum+Number(x.adverse_entry_slippage_pips),0)/slippage.length:null};
}
function experimentReason(reason){return String(reason||"unknown").replaceAll("_"," ");}
function experimentCapacity(settings,broker,now=Date.now()){
  const max=Number(settings?.max_open_positions);
  if(!Number.isInteger(max)||max<1||max>5)return "Saved position limit unavailable.";
  const prefix="Saved limit: "+max+" · ";
  if(!broker||broker.broker_server!=="FBS-Demo"||broker.environment!=="demo"||broker.connection_status!=="connected"||!broker.terminal_connected||
    !Number.isFinite(Date.parse(broker.last_heartbeat_at))||now-Date.parse(broker.last_heartbeat_at)>45000)
    return prefix+"awaiting connected FBS-Demo terminal.";
  const count=Number(broker.open_positions);
  if(broker.open_positions==null||!Number.isInteger(count)||count<0)return prefix+"position count unavailable.";
  if(Number(broker.execution_protocol)!==2)
    return prefix+"current capacity "+Math.min(1,max)+" · "+count+" open · update FXBotBridge (v0.120 or later) for multiple positions.";
  const observed=Date.parse(broker.exposure_observed_at);
  if(!broker.exposure_valid||!Number.isFinite(observed)||now-observed>15000||observed>now+1000)
    return prefix+count+" open · new orders blocked until portfolio exposure is verified.";
  const limit=broker.hedging_supported?max:Math.min(1,max);
  return prefix+"effective limit "+limit+" · "+count+" open"+(broker.hedging_supported?"":" · netting account (single position)")+
    (Number(broker.pending_orders)>0?" · pending order requires reconciliation":count>=limit?" · limit reached":" · subject to risk and margin checks");
}
async function loadExperiment(userId){
  const body=$("experiment-trade-rows");if(!body)return;
  const motionRequest=Promise.all([
    supabase.from("fxbot_motion").select("closed_at,session_name,side,samples,mfe,mae,net_realized_pnl").eq("user_id",userId).order("closed_at",{ascending:false}).limit(25),
    supabase.from("fxbot_session_stats").select("session_name,side,selective").eq("user_id",userId)
  ]).catch(()=>null);
  const [settings,performance,reviews,broker,learning,entryLearning,entryEvidence,stopLearning,stopEvidence]=await Promise.all([
    supabase.from("bot_settings").select("experimental_demo_enabled,mode,environment,live_trading_enabled,max_open_positions").eq("user_id",userId).maybeSingle(),
    supabase.from("fxbot_experiment_performance").select("*").eq("user_id",userId).order("created_at",{ascending:false}).limit(100),
    supabase.from("fxbot_experiment_reviews").select("candle_open,side,outcome,reason,features,observed_at").eq("user_id",userId).order("candle_open",{ascending:false}).limit(25),
    supabase.from("broker_connections").select("environment,broker_server,account_currency,connection_status,terminal_connected,last_heartbeat_at,open_positions,execution_protocol,hedging_supported,exposure_valid,exposure_observed_at,pending_orders").eq("user_id",userId).eq("broker","FBS").eq("platform","MT5").maybeSingle(),
    supabase.from("fxbot_learning_summary").select("scope,arm,n,wins,net_usd,avg_r,comparison_n,comparison_mean_r,comparison_sd_r").eq("user_id",userId).eq("scope","all"),
    supabase.from("fxbot_entry_learning_summary").select("side,arm,opportunities,closed_trades,waits,blocked_or_no_fill,unresolved,net_usd,comparison_closed").eq("user_id",userId),
    supabase.from("fxbot_entry_learning_evidence").select("side,baseline_closed,reclaim_closed,paired_days,mean_delta_r,sd_delta_r,baseline_mean_r,reclaim_mean_r").eq("user_id",userId),
    supabase.from("fxbot_stop_learning_summary").select("side,arm,opportunities,closed_trades,blocked_or_no_fill,unresolved,estimated_stop_hits,net_usd,realized_drawdown_r,comparison_closed").eq("user_id",userId),
    supabase.from("fxbot_stop_learning_evidence").select("side,challenger,baseline_closed,challenger_closed,paired_days,mean_delta_r,sd_delta_r,challenger_mean_r,baseline_max_dd_r,challenger_max_dd_r").eq("user_id",userId)
  ]);
  const s=settings.data,armed=s?.experimental_demo_enabled===true,canStart=s?.mode==="automatic"&&s?.environment==="demo"&&s?.live_trading_enabled===false&&broker.data?.environment==="demo"&&broker.data?.broker_server==="FBS-Demo"&&broker.data?.account_currency==="USD";
  $("experiment-status").textContent=settings.error||!s?"Configuration unavailable":armed&&canStart?"Armed · demo only":armed?"Armed · blocked by configuration":"Paused";
  $("experiment-status").className="tag"+(!settings.error&&armed&&canStart?" green":"");
  $("start-experiment").disabled=Boolean(settings.error)||!canStart||armed;
  $("pause-experiment").disabled=Boolean(settings.error)||!armed;
  $("experiment-position-capacity").textContent=broker.error?"MT5 position capacity unavailable.":experimentCapacity(s,broker.data);
  if(performance.error){
    for(const id of ["count","winrate","net","drawdown","costs","slippage"])$("experiment-"+id).textContent="N/A";
    renderExperimentRows(body,[],6,"Experimental performance unavailable."); 
  } else {
    const orders=performance.data||[],m=summarizeExperiment(orders);
    $("experiment-count").textContent=String(m.closed);
    $("experiment-winrate").textContent=m.closed?(100*m.wins/m.closed).toFixed(1)+"%":"N/A";
    $("experiment-net").textContent=m.closed?money(m.net,"USD"):"N/A";
    $("experiment-drawdown").textContent=m.closed?money(m.drawdown,"USD"):"N/A";
    $("experiment-costs").textContent=m.closed?money(m.costs,"USD"):"N/A";
    $("experiment-slippage").textContent=m.slippage===null?"N/A":m.slippage.toFixed(2)+" pips";
    const price=x=>x===null||x===undefined?"N/A":Number(x).toFixed(5);
    renderExperimentRows(body,orders.map(x=>[
      new Date(x.created_at).toLocaleString(),String(x.side).toUpperCase()+" / "+Number(x.volume).toFixed(2),
      experimentReason(x.order_status)+(x.trade_status?" / "+experimentReason(x.trade_status):["filled","partially_filled","submitted"].includes(x.order_status)?" / awaiting deal reconciliation":""),
      price(x.average_entry_price)+" / "+price(x.average_exit_price),
      x.net_realized_pnl==null?"N/A":money(x.net_realized_pnl,"USD"),
      x.error_message|| (x.estimated_exit_category?experimentReason(x.estimated_exit_category)+" (estimated)":"N/A")
    ]),6,"No experimental orders yet. The MT5 host will submit an order only when an eligible signal and every risk gate pass.");
  }
  const learningRows=learning.data||[];
  $("learning-status").textContent=learning.error?"Feedback ledger unavailable; baseline exit is used if the execution service cannot read feedback.":
    "Bounded demo learning: 1.9× ATR baseline and 1.6× ATR challenger. At least 20 comparable closed trades per arm plus statistical evidence are required to favor an exit. Risk and position limits never adapt.";
  renderExperimentRows($("learning-rows"),learningRows.map(x=>[
    x.arm==="short_target"?"Short target (1.6× ATR)":"Baseline (1.9× ATR)",x.n,
    money(x.net_usd,"USD"),x.avg_r==null?"N/A":Number(x.avg_r).toFixed(3),x.comparison_n
  ]),5,"No reconciled closed learning observations.");
  const entryRows=entryLearning.data||[],evidence=entryEvidence.data||[];
  const phase=side=>{
    const v=evidence.find(x=>x.side===side),a=Number(v?.baseline_closed||0),b=Number(v?.reclaim_closed||0),d=Number(v?.paired_days||0);
    const delta=Number(v?.mean_delta_r),sd=Number(v?.sd_delta_r);
    const enough=a>=20&&b>=20&&d>=5&&v?.sd_delta_r!=null&&v?.mean_delta_r!=null&&
      v?.baseline_mean_r!=null&&v?.reclaim_mean_r!=null&&[delta,sd,Number(v.baseline_mean_r),Number(v.reclaim_mean_r)].every(Number.isFinite)&&sd>=0;
    const supported=enough&&Math.abs(delta)>=.05&&Math.abs(delta)>1.96*sd/Math.sqrt(d)&&(delta>0?Number(v.reclaim_mean_r):Number(v.baseline_mean_r))>0;
    return side.toUpperCase()+": "+(supported?"favors "+(delta>0?"reclaim / continuation":"breakout"):"collecting evidence")+
      " · "+a+"/20 breakout, "+b+"/20 active challenger on "+d+" paired days";
  };
  $("entry-learning-status").textContent=entryLearning.error||entryEvidence.error?"Entry feedback unavailable; the execution service falls back to baseline if its read fails.":
    phase("buy")+" | "+phase("sell")+". Fixed-exit comparison; no risk changes.";
  renderExperimentRows($("entry-learning-rows"),entryRows.sort((a,b)=>a.side.localeCompare(b.side)||a.arm.localeCompare(b.arm)).map(x=>[
    x.side.toUpperCase()+" / "+(x.arm==="reclaim"?"Reclaim / continuation":"Breakout"),x.opportunities,x.closed_trades,x.waits,x.blocked_or_no_fill,x.unresolved,
    x.net_usd==null?"N/A":money(x.net_usd,"USD"),x.comparison_closed
  ]),8,"No forward entry observations yet.");
  const stopRows=stopLearning.data||[],stopStats=stopEvidence.data||[];
  const stopLabel=arm=>arm==="tight"?"Tight (1.0× ATR)":arm==="wide"?"Wide (1.5× ATR)":"Baseline (1.25× ATR)";
  const stopStatus=side=>{
    const e=stopStats.filter(x=>x.side===side);
    const supported=e.filter(x=>[x.mean_delta_r,x.sd_delta_r,x.challenger_mean_r,x.baseline_max_dd_r,x.challenger_max_dd_r].every(v=>v!=null&&Number.isFinite(Number(v)))&&
      Number(x.baseline_closed)>=20&&Number(x.challenger_closed)>=20&&Number(x.paired_days)>=5&&Number(x.sd_delta_r)>=0&&Number(x.baseline_max_dd_r)>=0&&Number(x.challenger_max_dd_r)>=0&&
      Number(x.mean_delta_r)>=.05&&Number(x.mean_delta_r)>2.24*Number(x.sd_delta_r)/Math.sqrt(Number(x.paired_days))&&Number(x.challenger_mean_r)>0&&Number(x.challenger_max_dd_r)<=Number(x.baseline_max_dd_r))
      .sort((a,b)=>(Number(b.mean_delta_r)-2.24*Number(b.sd_delta_r)/Math.sqrt(Number(b.paired_days)))-(Number(a.mean_delta_r)-2.24*Number(a.sd_delta_r)/Math.sqrt(Number(a.paired_days)))||a.challenger.localeCompare(b.challenger))[0];
    return side.toUpperCase()+": "+(supported?"favors "+stopLabel(supported.challenger):"collecting evidence")+
      " · "+["tight","wide"].map(arm=>{const x=e.find(y=>y.challenger===arm);return arm+" "+(x?.challenger_closed??0)+"/20 vs baseline "+(x?.baseline_closed??0)+"/20 on "+(x?.paired_days??0)+" paired days";}).join("; ");
  };
  $("stop-learning-status").textContent=stopLearning.error||stopEvidence.error?"Stop feedback unavailable; execution falls back to baseline if its read fails.":
    stopStatus("buy")+" | "+stopStatus("sell")+". Fixed-target comparisons with the original broker risk checks.";
  renderExperimentRows($("stop-learning-rows"),stopRows.sort((a,b)=>a.side.localeCompare(b.side)||a.arm.localeCompare(b.arm)).map(x=>[
    x.side.toUpperCase()+" / "+stopLabel(x.arm),x.opportunities,x.closed_trades,x.blocked_or_no_fill,x.unresolved,x.estimated_stop_hits,
    x.net_usd==null?"N/A":money(x.net_usd,"USD"),x.realized_drawdown_r==null?"N/A":Number(x.realized_drawdown_r).toFixed(3),x.comparison_closed
  ]),9,"No forward stop-loss observations yet.");
  if(reviews.error){$("experiment-latest-review").textContent="Review history unavailable.";renderExperimentRows($("experiment-review-rows"),[],4,"Review history unavailable.");}
  else{
    const data=reviews.data||[];
    $("experiment-latest-review").textContent=data.length?"Latest assessment: "+experimentReason(data[0].reason)+" · "+new Date(data[0].observed_at).toLocaleString():"Waiting for a fresh completed-candle assessment from the MT5 host.";
    renderExperimentRows($("experiment-review-rows"),data.map(x=>[
      new Date(x.candle_open).toISOString().slice(0,16).replace("T"," ")+" UTC",
      experimentReason(x.outcome)+(x.side?" · "+x.side.toUpperCase():""),
      experimentReason(x.reason),
      [x.features?.session?String(x.features.session):null,x.features?.regime?experimentReason(x.features.regime)+" · M15 "+(x.features.m15??"N/A")+" · H1 "+(x.features.h1??"N/A"):null,x.features?.entry_arm?"Entry "+String(x.features.entry_side||"").toUpperCase()+" "+experimentReason(x.features.entry_arm):null,x.features?.entry_phase?experimentReason(x.features.entry_phase):null,x.features?.entry_setup?experimentReason(x.features.entry_setup):null,x.features?.learning_arm?"Exit "+experimentReason(x.features.learning_arm):null,x.features?.stop_arm?"Stop "+experimentReason(x.features.stop_arm)+" ("+x.features.stop_atr+"× ATR)":null,x.features?.learning_phase?experimentReason(x.features.learning_phase):null,Number.isFinite(Number(x.features?.atr_points))?"ATR "+Number(x.features.atr_points).toFixed(1)+" pts":null,x.features?.minimum_lot_risk_usd!=null?"Minimum risk "+money(x.features.minimum_lot_risk_usd,"USD")+" / budget "+money(x.features.risk_budget_usd,"USD"):null].filter(Boolean).join(" · ")||"N/A"
    ]),4,"No completed-candle assessments yet.");
  }
  const [cooldown,pauses]=await Promise.all([
    supabase.from("fxbot_cooldowns").select("losses,resume_at").eq("user_id",userId).maybeSingle(),
    supabase.from("fxbot_setup_pauses").select("side,setup,resume_at").eq("user_id",userId)
  ]);
  const until=Date.parse(cooldown.data?.resume_at||"");
  const active=(pauses.data||[]).filter(x=>Date.parse(x.resume_at)>Date.now());
  $("shadow-cooldown").textContent=(cooldown.error?"Cooldown unavailable":until>Date.now()?"Loss cooldown until "+new Date(until).toLocaleString():"No loss cooldown active")+
    (pauses.error?" · Setup status unavailable":active.map(x=>" · "+x.side.toUpperCase()+" "+experimentReason(x.setup)+" paused until "+new Date(x.resume_at).toLocaleString()).join(""));
  const motion=await motionRequest;
  const selective=(motion?.[1]?.data||[]).filter(x=>x.selective).map(x=>experimentReason(x.session_name)+" "+x.side.toUpperCase());
  $("session-feedback").textContent=!motion||motion[1].error?"Session feedback unavailable.":selective.length?"Stricter filters active for "+selective.join(", "):"Standard session filters active. Additional filters require 20 trades across at least five completed UTC days per direction and session.";
  renderExperimentRows($("motion-rows"),(motion?.[0]?.data||[]).map(x=>[
    new Date(x.closed_at).toISOString().slice(0,19).replace("T"," "),experimentReason(x.session_name||"unknown"),x.side.toUpperCase(),x.samples,x.mfe??"N/A",x.mae??"N/A",money(x.net_realized_pnl,"USD")
  ]),7,!motion||motion[0].error?"Price movement unavailable.":"No closed trades yet.");

  const shadow=await supabase.from("fxbot_shadow_summary").select("side,variant,cases,days,avg_pips,gain,supported").eq("user_id",userId).order("side").order("variant");
  const labels={baseline:"Original direction",skip:"Skip",delay:"Wait one bar",confirm:"Wait for confirmation",opposite:"Opposite direction",wide:"Wider stop",short:"Closer target",protect:"Protect gains"};
  renderExperimentRows($("shadow-rows"),(shadow.data||[]).map(x=>[x.side.toUpperCase(),labels[x.variant]||x.variant,x.cases,x.days,x.avg_pips,x.gain,x.variant==="baseline"?"Reference":x.supported?(x.variant==="confirm"?"Stricter entries active":"Review candidate"):"Collecting evidence"]),7,shadow.error?"Shadow comparison unavailable.":"Waiting for complete price history.");

}
async function setExperimentArmed(value){
  const note=$("experiment-message"),start=$("start-experiment"),pause=$("pause-experiment");
  start.disabled=true;pause.disabled=true;
  const {data:{user}}=await supabase.auth.getUser();
  if(!user){message(note,"Sign in again.","error");return;}
  let query=supabase.from("bot_settings").update({experimental_demo_enabled:value,updated_at:new Date().toISOString()}).eq("user_id",user.id);
  if(value)query=query.eq("mode","automatic").eq("environment","demo").eq("live_trading_enabled",false);
  const {data,error}=await query.select("experimental_demo_enabled").maybeSingle();
  message(note,error||data?.experimental_demo_enabled!==value?(error?.message||"Configuration does not permit this change. Save Automatic (demo only) and connect a verified USD demo account first."):value?"Armed. The MT5 host scans fresh completed candles automatically. No order is guaranteed.":"Paused. No new experimental orders will be claimed; already claimed or open trades retain their existing stop/target.",error||data?.experimental_demo_enabled!==value?"error":"success");
  await loadExperiment(user.id);
}

async function loadDemoOrderHistory(userId) {
  const body = $("demo-order-rows");
  if (!body) return;
  const { data, error } = await supabase.from("trade_orders")
    .select("created_at,order_purpose,side,volume,status,broker_ticket,error_message,client_order_id")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(10);
  if (error) {
    $("demo-order-status").textContent = "Order history unavailable";
    body.replaceChildren();
    const tr=document.createElement("tr"),td=document.createElement("td");
    td.colSpan=5;td.textContent="Could not load order history.";tr.append(td);body.append(tr);
    return;
  }
  body.replaceChildren();
  if (!data?.length) {
    $("demo-order-status").textContent = "No order queued";
    const tr=document.createElement("tr"),td=document.createElement("td");
    td.colSpan=5;td.textContent="No demo orders recorded yet.";tr.append(td);body.append(tr);
    return;
  }
  const active = data.some(x => ["queued","claimed","submitted"].includes(x.status));
  $("demo-order-status").textContent = active ? "Execution pending / active" : data[0].status.replaceAll("_"," ");
  for (const item of data) {
    const tr=document.createElement("tr");
    const purpose=item.order_purpose==="diagnostic"?"Manual diagnostic":item.order_purpose==="experiment"?"Automatic experiment":"Validated strategy";
    const status=String(item.status||"unknown").replaceAll("_"," ");
    const detail=item.broker_ticket ? "Ticket "+item.broker_ticket : (item.error_message||item.client_order_id||"N/A");
    const values=[
      item.created_at ? new Date(item.created_at).toLocaleString() : "N/A",
      purpose,
      String(item.side||"").toUpperCase()+" / "+Number(item.volume||0).toFixed(2),
      status,
      detail
    ];
    for(const value of values){const td=document.createElement("td");td.textContent=String(value);tr.append(td);}
    body.append(tr);
  }
}

async function loadTradePerformance(userId) {
  const body = $("trade-performance-rows");
  if (!body) return;
  const { data, error } = await supabase.from("fxbot_trade_performance")
    .select("user_id,account_currency,position_identifier,symbol,side,opened_at,closed_at,entry_volume,exit_volume,average_entry_price,average_exit_price,net_realized_pnl,deal_count,trade_status")
    .eq("user_id", userId).order("opened_at", { ascending: false }).limit(30);
  if (error) {
    $("trade-performance-status").textContent = "Performance unavailable";
    body.replaceChildren();
    const tr=document.createElement("tr"),td=document.createElement("td");
    td.colSpan=8;td.textContent="Could not load reconciled MT5 deal history. Check the updated EA and database access.";tr.append(td);body.append(tr);
    return;
  }
  body.replaceChildren();
  const rows=data||[], closed=rows.filter(x=>x.trade_status==="closed");
  const wins=closed.filter(x=>Number(x.net_realized_pnl)>0).length;
  const net=closed.reduce((sum,x)=>sum+Number(x.net_realized_pnl||0),0);
  const currency=rows.find(x=>x.account_currency)?.account_currency||"USD";
  $("trade-performance-count").textContent=String(closed.length);
  $("trade-performance-winrate").textContent=closed.length?((wins/closed.length)*100).toFixed(1)+"%":"N/A";
  $("trade-performance-net").textContent=money(net,currency);
  $("trade-performance-net").className=net<0?"negative-value":net>0?"positive-value":"";
  $("trade-performance-status").textContent=rows.length?closed.length+" closed · "+(rows.length-closed.length)+" open / review":"Waiting for MT5 deal history";
  if(!rows.length){
    const tr=document.createElement("tr"),td=document.createElement("td");
    td.colSpan=8;td.textContent="No reconciled MT5 trades yet. Attach the updated FXBot EA and keep MT5 connected to FBS-Demo.";tr.append(td);return;
  }
  for(const item of rows){
    const tr=document.createElement("tr"),pnl=Number(item.net_realized_pnl||0);
    const status=item.trade_status==="closed"?"Closed":item.trade_status==="review_required"?"Review required":"Open";
    const values=[
      item.opened_at?new Date(item.opened_at).toLocaleString():"N/A",item.symbol||"N/A",
      String(item.side||"").toUpperCase()||"N/A",Number(item.entry_volume||0).toFixed(2),
      item.average_entry_price==null?"N/A":Number(item.average_entry_price).toFixed(5),
      item.average_exit_price==null?"N/A":Number(item.average_exit_price).toFixed(5),
      item.trade_status==="closed"?money(pnl,item.account_currency||currency):(pnl===0?"N/A":money(pnl,item.account_currency||currency)+" realised so far"),
      status
    ];
    for(const value of values){const td=document.createElement("td");td.textContent=String(value);tr.append(td);}
    if(item.trade_status==="closed"&&pnl<0)tr.classList.add("loss-row");
    if(item.trade_status==="closed"&&pnl>0)tr.classList.add("win-row");
    body.append(tr);
  }
}

async function queueDemoDiagnosticOrder(event) {
  event.preventDefault();
  const note=$("demo-diagnostic-message"),button=$("queue-demo-diagnostic");
  if (!$("diagnostic-confirm").checked) {
    return message(note,"Tick the confirmation only if you intend to submit one real FBS-Demo market order.","error");
  }
  const side=$("diagnostic-side").value;
  const stop=Number($("diagnostic-stop-pips").value);
  const target=Number($("diagnostic-target-pips").value);
  if (!["buy","sell"].includes(side) || !(stop>=2&&stop<=50) || !(target>=2&&target<=100)) {
    return message(note,"Enter a valid side, stop distance and target distance.","error");
  }
  const {data:{user}}=await supabase.auth.getUser();
  if(!user) return message(note,"Please sign in again.","error");
  button.disabled=true;
  message(note,"Checking your FBS-Demo account, quote, daily loss, lot size and risk budget…");
  try {
    const {data,error}=await supabase.functions.invoke("demo-diagnostic-order",{
      body:{side,stop_pips:stop,target_pips:target}
    });
    if(error) throw error;
    if(!data?.queued) {
      message(note,diagnosticReasonText(data),"error");
    } else {
      message(note,
        "Queued for FBS-Demo · "+side.toUpperCase()+" "+Number(data.volume).toFixed(2)+
        " lots · estimated risk $"+Number(data.risk_usd).toFixed(2)+
        " of $"+Number(data.risk_budget_usd).toFixed(2)+
        " · SL "+Number(data.stop_loss).toFixed(5)+
        " · TP "+Number(data.take_profit).toFixed(5)+
        ". Waiting for the MT5 EA to claim and report it; this is not yet a fill.",
        "success");
      $("diagnostic-confirm").checked=false;
    }
    await loadDemoOrderHistory(user.id);
  } catch(error) {
    message(note,"Order was not confirmed as queued: "+(error?.message||"backend request failed"),"error");
  } finally {
    button.disabled=false;
  }
}

async function loadBrokerTelemetry(userId) {
  const { data, error } = await supabase.from("broker_connections")
    .select("ea_version,protection_ready,account_login,environment,broker_server,broker_company,account_currency,account_balance,account_equity,open_positions,connection_status,terminal_connected,last_heartbeat_at")
    .eq("user_id", userId).eq("broker", "FBS").eq("platform", "MT5")
    .order("updated_at", { ascending: false }).limit(1).maybeSingle();

  if(error||!data){
    $("ea-version").textContent="N/A"; $("ea-ready").textContent="Unavailable";
    $("ea-events").replaceChildren();
  }
  if (error) {
    verifiedDemoEquity = null; updateDemoEquityDisplay();
    $("broker-status").textContent = "Telemetry unavailable";
    $("broker-status").className = "tag";
    $("broker-balance").textContent = "N/A";
    $("broker-equity").textContent = "N/A";
    $("broker-positions").textContent = "N/A";
    $("broker-server").textContent = "FBS-Demo";
    $("broker-handshake").textContent = "Database read failed";
    return;
  }

  if (!data) {
    verifiedDemoEquity = null; updateDemoEquityDisplay();
    $("broker-status").textContent = "Awaiting first heartbeat";
    $("broker-status").className = "tag";
    $("broker-balance").textContent = "N/A";
    $("broker-equity").textContent = "N/A";
    $("broker-positions").textContent = "N/A";
    $("broker-server").textContent = "FBS-Demo";
    $("broker-handshake").textContent = "No telemetry received";
    return;
  }

  const lastSeen = data.last_heartbeat_at ? new Date(data.last_heartbeat_at) : null;
  const fresh = lastSeen && (Date.now() - lastSeen.getTime()) <= 45000;
  const connected = data.connection_status === "connected" && data.terminal_connected && fresh;
  const currency = data.account_currency || "";
  verifiedDemoEquity = connected && data.environment==="demo" && data.broker_server==="FBS-Demo" && currency==="USD" && Number(data.account_equity)>0 ? Number(data.account_equity) : null;
  updateDemoEquityDisplay();
  const brokerMoney = (value) => value == null ? "N/A" : money(value, currency || "USD");

  $("broker-status").textContent = connected ? "Connected · Demo" : "Heartbeat stale / disconnected";
  $("broker-status").className = connected ? "tag green" : "tag";
  $("broker-balance").textContent = brokerMoney(data.account_balance);
  $("broker-equity").textContent = brokerMoney(data.account_equity);
  $("broker-positions").textContent = String(data.open_positions ?? "N/A");
  $("broker-server").textContent = data.broker_server || "FBS-Demo";
  $("broker-handshake").textContent = connected ? "MT5 online" : "MT5 offline or stale";
  $("broker-account").textContent = data.account_login ? "••••" + String(data.account_login).slice(-4) : "N/A";
  $("broker-last-seen").textContent = lastSeen ? lastSeen.toLocaleString() : "Not received";
  $("ea-version").textContent=data.ea_version||"Not reported";
  $("ea-ready").textContent=!connected?"Offline":data.protection_ready==null?"Not reported":data.protection_ready?"Ready":"Disabled";
  const events=await supabase.from("fxbot_stop_events").select("attempted_at,ticket,side,previous_sl,requested_sl,observed_sl,result,retcode,terminal_error").eq("user_id",userId).eq("account_login",data.account_login).order("attempted_at",{ascending:false}).limit(20);
  renderExperimentRows($("ea-events"),(events.data||[]).map(e=>[new Date(e.attempted_at).toISOString().slice(0,19).replace("T"," "),e.ticket,e.side.toUpperCase(),e.previous_sl,e.requested_sl,e.observed_sl??"N/A",e.result,e.retcode+" / "+e.terminal_error]),8,events.error?"Stop reports unavailable.":"No stop changes reported yet.");

}


async function loadMarketSnapshots(userId) {
  const { data, error } = await supabase.from("market_symbol_snapshots")
    .select("symbol,bid,ask,point_size,digits,spread_points,volume_min,volume_step,trade_mode,captured_at")
    .eq("user_id", userId).order("captured_at", { ascending: false }).limit(12);
  const body = $("market-rows");
  if (error) {
    $("market-feed-status").textContent = "Feed unavailable";
    body.replaceChildren();
    const tr=document.createElement("tr"), td=document.createElement("td");
    td.colSpan=7; td.textContent="Could not read market snapshots."; tr.append(td); body.append(tr); return;
  }
  body.replaceChildren();
  if (!data?.length) {
    renderPairRecommendations([]);
    $("market-feed-status").textContent = "Awaiting quotes";
    const tr=document.createElement("tr"), td=document.createElement("td");
    td.colSpan=7; td.textContent="No market snapshots received yet."; tr.append(td); body.append(tr); return;
  }
  renderPairRecommendations(data);
  const newest = Math.max(...data.map(x => new Date(x.captured_at).getTime()));
  const fresh = Date.now()-newest <= 30000;
  $("market-feed-status").textContent = fresh ? "Quotes updating" : "Quotes stale";
  $("market-feed-status").className = fresh ? "tag green" : "tag";
  for (const item of data) {
    const tr=document.createElement("tr");
    const values=[item.symbol,Number(item.bid).toString(),Number(item.ask).toString(),Number(item.spread_points).toFixed(1),String(item.volume_min),String(item.volume_step),String(item.trade_mode)];
    for(const value of values){const td=document.createElement("td");td.textContent=value;tr.append(td);}
    body.append(tr);
  }
}

async function loadBacktestCostEditor(userId) {
  const symbol = $("backtest-symbol")?.value || "EURUSD";
  const [snapshotResult, profileResult, brokerResult] = await Promise.all([
    supabase.from("market_symbol_snapshots")
      .select("symbol,point_size,tick_size,tick_value,spread_points,volume_min,volume_max,volume_step,specifications")
      .eq("user_id", userId).eq("symbol", symbol)
      .order("captured_at", { ascending: false }).limit(1).maybeSingle(),
    supabase.from("backtest_cost_profiles").select("*")
      .eq("user_id", userId).eq("symbol", symbol).maybeSingle(),
    supabase.from("broker_connections").select("account_currency,broker_server,environment")
      .eq("user_id", userId).eq("broker", "FBS").eq("platform", "MT5").maybeSingle()
  ]);
  if (snapshotResult.error) throw snapshotResult.error;
  if (profileResult.error) throw profileResult.error;
  if (brokerResult.error) throw brokerResult.error;
  const snapshot = snapshotResult.data;
  const profile = profileResult.data;
  const broker = brokerResult.data;
  $("backtest-account-currency").textContent = broker?.account_currency || "Waiting for MT5 heartbeat";
  $("backtest-point-tick").textContent = snapshot ? Number(snapshot.point_size) + " / " + Number(snapshot.tick_size) : "No MT5 specification";
  $("backtest-tick-value").textContent = snapshot && broker?.account_currency
    ? Number(snapshot.tick_value).toFixed(6) + " " + broker.account_currency
    : "N/A";
  $("backtest-lot-limits").textContent = snapshot
    ? Number(snapshot.volume_min) + " to " + Number(snapshot.volume_max) + " (step " + Number(snapshot.volume_step) + ")"
    : "N/A";
  const swapSpec = snapshot?.specifications || {};
  const swapModeNames = {0:"Swaps disabled",1:"Points",2:"Base currency",3:"Margin currency",4:"Account currency",5:"Profit currency",6:"Annual interest on current price",7:"Annual interest on open price",8:"Reopen at close price",9:"Reopen at bid"};
  const swapLabel = swapModeNames[Number(swapSpec.swap_mode)] || "Unknown mode";
  const baseCurrency = symbol.slice(0,3);
  const swapUnit = Number(swapSpec.swap_mode) === 2 ? " (" + baseCurrency + " per lot/day; convert to USD)"
    : Number(swapSpec.swap_mode) === 1 ? " (points; conversion required)" : "";
  const swapText = snapshot && Number.isFinite(Number(swapSpec.swap_long)) && Number.isFinite(Number(swapSpec.swap_short))
    ? "Long " + swapSpec.swap_long + " · Short " + swapSpec.swap_short + " · " + swapLabel + swapUnit
    : "Waiting for MT5 swap specification";
  $("backtest-swap-specification").textContent = swapText;
  $("backtest-commission").value = profile?.commission_per_lot_round_turn ?? "0";
  $("backtest-slippage").value = profile?.slippage_points_per_side ?? "2";
  const pointSize = Number(snapshot?.point_size), tickSize = Number(snapshot?.tick_size);
  const tickValue = Number(snapshot?.tick_value), swapMode = Number(swapSpec.swap_mode);
  const swapToAccountCurrency = (raw) => {
    const value = Number(raw);
    if (!Number.isFinite(value)) return "";
    if (swapMode === 1 && pointSize > 0 && tickSize > 0 && tickValue > 0)
      return (value * pointSize / tickSize * tickValue).toFixed(2);
    if (swapMode === 4) return value.toFixed(2);
    return "";
  };
  $("backtest-swap-long").value = profile?.swap_long_per_lot_per_24h ?? swapToAccountCurrency(swapSpec.swap_long);
  $("backtest-swap-short").value = profile?.swap_short_per_lot_per_24h ?? swapToAccountCurrency(swapSpec.swap_short);
  $("backtest-costs-confirmed").checked = profile?.costs_confirmed === true;
  affordabilityContext = { snapshot, profile, currency: broker?.account_currency || "USD", atrPoints: null };
  renderMinimumLotAffordability();
  if (snapshot) {
    const { data: recentBars } = await supabase.from("market_candles")
      .select("high,low,close").eq("user_id", userId).eq("symbol", symbol).eq("timeframe", "M5")
      .order("candle_open", { ascending: false }).limit(20);
    if (recentBars?.length >= 15) {
      const bars = recentBars.slice().reverse();
      const ranges = bars.slice(-14).map((bar, i) => {
        const previousClose = Number(bars[bars.length - 15 + i].close);
        return Math.max(Number(bar.high)-Number(bar.low), Math.abs(Number(bar.high)-previousClose), Math.abs(Number(bar.low)-previousClose));
      });
      const point = Number(snapshot.point_size);
      affordabilityContext.atrPoints = ranges.reduce((sum, value) => sum + value, 0) / ranges.length / point;
      renderMinimumLotAffordability();
    }
  }
  $("save-backtest-costs").disabled = !snapshot || !broker?.account_currency;
  if (!snapshot) {
    message($("backtest-cost-message"), "Waiting for the selected pair's MT5 contract specification.", "error");
  } else if (broker?.broker_server !== "FBS-Demo" || broker?.environment !== "demo") {
    message($("backtest-cost-message"), "A verified FBS-Demo connection is required.", "error");
  } else {
    message($("backtest-cost-message"), profile?.costs_confirmed
      ? "Saved cost profile loaded. Recheck values if FBS contract terms change."
      : "Contract fields loaded. Complete and confirm the missing cost assumptions.");
  }
}


function renderMinimumLotAffordability() {
  const node = $("minimum-lot-affordability");
  if (!node) return;
  const ctx = affordabilityContext;
  if (!ctx?.snapshot || !ctx?.profile || !(ctx.atrPoints > 0)) {
    node.textContent = "Waiting for recent EURUSD candles and confirmed contract costs.";
    return;
  }
  const s = ctx.snapshot, p = ctx.profile;
  const point = Number(s.point_size), tick = Number(s.tick_size), tickValue = Number(s.tick_value);
  const minLot = Number(s.volume_min), step = Number(s.volume_step);
  const spread = Number(s.spread_points || 0), slip = Number(p.slippage_points_per_side || 0);
  const commission = Number(p.commission_per_lot_round_turn || 0);
  const riskPct = Number($("risk").value), equity = verifiedDemoEquity;
  if (![point,tick,tickValue,minLot,step,riskPct,equity].every(Number.isFinite) || point<=0 || tick<=0 || tickValue<=0 || minLot<=0 || equity<=0) {
    node.textContent = "Contract data is incomplete; affordability cannot be estimated safely.";
    return;
  }
  const stopPoints = ctx.atrPoints * 1.5;
  const stopRiskPerLot = stopPoints * point / tick * tickValue;
  const estimatedCostPerLot = (spread + 2*slip) * point / tick * tickValue + commission;
  const minimumLotRisk = (stopRiskPerLot + estimatedCostPerLot) * minLot;
  const budget = equity * riskPct / 100;
  const requiredEquity = minimumLotRisk / (riskPct / 100);
  const affordable = minimumLotRisk <= budget + 1e-9;
  node.textContent = "EURUSD estimate (1.5× ATR stop): minimum-lot risk " + money(minimumLotRisk,ctx.currency) +
    " vs budget " + money(budget,ctx.currency) + ". " +
    (affordable ? "Minimum lot fits this risk budget." :
    "Minimum lot exceeds budget by " + money(minimumLotRisk-budget,ctx.currency) +
    "; estimated demo equity needed at this risk setting: " + money(requiredEquity,ctx.currency) + ".") +
    " Includes current spread, saved slippage and commission; actual fills and stop distance can differ. The bot will skip oversized minimum lots.";
}

async function loadBacktestReadiness(userId) {
  const body = $("backtest-readiness-rows");
  if (!body) return;
  const symbols = ["EURUSD"];
  const [coverageResults, profilesResult] = await Promise.all([
    Promise.all(symbols.map(symbol => supabase.from("market_candles")
      .select("candle_open", { count: "exact", head: true })
      .eq("user_id", userId).eq("symbol", symbol).eq("timeframe", "M5"))),
    supabase.from("backtest_cost_profiles")
      .select("symbol,costs_confirmed").eq("user_id", userId)
  ]);
  body.replaceChildren();
  const failedCoverage = coverageResults.some(result => result.error);
  if (failedCoverage || profilesResult.error) {
    $("backtest-readiness-status").textContent = "Readiness unavailable";
    const tr=document.createElement("tr"), td=document.createElement("td");
    td.colSpan=4; td.textContent="Could not read candle coverage or cost profiles. Retry shortly; existing saved evaluations are unaffected."; tr.append(td); body.append(tr);
    $("run-backtest-button").disabled = true;
    return;
  }
  backtestProfiles = new Map((profilesResult.data || []).map(x => [x.symbol, x]));
  const coverage = new Map(symbols.map((symbol, i) => [symbol, Number(coverageResults[i].count || 0)]));
  let ready = 0;
  for (const symbol of symbols) {
    const count = coverage.get(symbol) || 0;
    const costOk = backtestProfiles.get(symbol)?.costs_confirmed === true;
    const dataOk = count >= 15000;
    if (dataOk && costOk) ready++;
    const gate = dataOk && costOk ? "Data and costs ready" : !dataOk && !costOk
      ? "Need candles and costs" : !dataOk ? "Collect more candles" : "Costs saved · verify";
    const tr=document.createElement("tr");
    const costStatus = backtestProfiles.get(symbol) ? (costOk ? "Verified" : "Saved · unverified") : "Missing";
    for (const value of [symbol, count + " / 15000", costStatus, gate]) {
      const td=document.createElement("td"); td.textContent=value; tr.append(td);
    }
    body.append(tr);
  }
  $("backtest-readiness-status").textContent = ready ? "EURUSD ready for offline testing" : "EURUSD: costs / data need confirmation";
  $("backtest-readiness-status").className = ready ? "tag green" : "tag";
  const selected=$("backtest-symbol").value;
  const selectedCount=coverage.get(selected)||0;
  $("run-backtest-button").disabled=backtestRunning||!(selectedCount>=15000 && backtestProfiles.get(selected)?.costs_confirmed===true);
}


async function runStrategyReview() {
  const button=$("run-strategy-review"), note=$("strategy-review-message"), body=$("strategy-review-rows");
  button.disabled=true; message(note,"Reviewing the latest completed EURUSD M5 candles…");
  try {
    const {data,error}=await supabase.functions.invoke("strategy-review",{body:{}});
    if(error) throw error;
    if(data?.error) throw new Error(data.error);
    body.replaceChildren();
    let candidates=0;
    for(const pair of (data.results||[])) for(const item of pair.strategies||[]) {
      const signal=item.signal;
      if(signal)candidates++;
      const status=signal ? signal.side.toUpperCase()+" candidate" : item.status==="filtered" ? "Filtered" : "No trigger";
      const details=signal
        ? "Reference "+Number(signal.reference_close).toString()+" · SL "+Number(signal.stop_points).toFixed(1)+" pts · TP "+Number(signal.target_points).toFixed(1)+" pts"
        : (item.reasons||[]).join(", ").replaceAll("_"," ");
      const tr=document.createElement("tr");
      for(const value of [pair.symbol,item.strategy_key,status,details,pair.candles+" M5 bars"]) {
        const td=document.createElement("td");td.textContent=String(value);tr.append(td);
      }
      body.append(tr);
    }
    message(note,"Review complete: "+candidates+" candidate signal(s). These are research flags only; no orders were placed.","success");
    $("strategy-review-updated").textContent="Updated "+new Date(data.as_of).toLocaleString();
  } catch(e) {
    let details=e?.context?.body?.error || e?.message || "Review unavailable.";
    if(e?.context?.json) { try { const body=await e.context.json(); if(body?.error) details=body.error; } catch {} }
    message(note,"Review not run: "+details,"error");
  } finally { button.disabled=false; }
}

async function loadBacktestEvaluations(userId) {
  const body = $("backtest-results-rows");
  if (!body) return;
  const symbol=$("backtest-symbol").value;
  const attempt=getBacktestAttempt(userId,symbol);
  const results=await Promise.all(BACKTEST_STRATEGIES.map(strategy_key=>supabase.from("strategy_evaluations")
    .select("symbol,strategy_key,status,sample_trades,metrics,created_at")
    .eq("user_id",userId).eq("symbol",symbol).eq("timeframe","M5").eq("strategy_key",strategy_key)
    .order("created_at",{ascending:false}).limit(1).maybeSingle()));
  body.replaceChildren();
  for(let index=0;index<BACKTEST_STRATEGIES.length;index++){
    const strategy=BACKTEST_STRATEGIES[index],{data:item,error}=results[index];
    const m=item?.metrics?.out_of_sample?.metrics||{};
    const versionOk=item?.metrics?.evaluator_version===BACKTEST_EVALUATOR_VERSION;
    const saved=item?.created_at?new Date(item.created_at).toLocaleString():"N/A";
    const validation=item?String(item.metrics?.status||item.status).replaceAll("_"," ")+(versionOk?"":" · legacy, rerun"):"N/A";
    const values=[symbol,strategy,validation,saved,error?"Could not load latest result":backtestFreshness(item,attempt,strategy),
      item?Number(item.sample_trades||0):"N/A",Number.isFinite(m.net_profit)?Number(m.net_profit).toFixed(2)+" USD":"N/A",
      Number.isFinite(m.max_drawdown_pct)?Number(m.max_drawdown_pct).toFixed(2)+"%":"N/A"];
    const tr=document.createElement("tr");
    for(const value of values){const td=document.createElement("td");td.textContent=String(value);tr.append(td);}
    if(!item){const td=document.createElement("td");td.textContent="N/A";tr.append(td);body.append(tr);continue;}
    const detailCell=document.createElement("td");
    const details=document.createElement("details");
    const summary=document.createElement("summary");summary.textContent="View windows & trades";details.append(summary);
    const method=document.createElement("p");method.textContent=item.metrics?.walk_forward_method || "Legacy single 70/30 split";details.append(method);
    const diagnostic=item.metrics?.diagnostics || {};
    const diagnosticLine=document.createElement("p");
    diagnosticLine.textContent="Signal diagnostics: "+Number(diagnostic.signals_detected||0)+" signals detected; "+Number(diagnostic.skipped_minimum_lot||0)+" skipped because the minimum lot exceeded the risk budget.";
    details.append(diagnosticLine);
    const folds=item.metrics?.folds || [];
    if(folds.length){
      const foldTable=document.createElement("table");
      const foldHead=document.createElement("tr");
      for(const label of ["Window","OOS window","Trades","Net (USD)","Drawdown"]){const th=document.createElement("th");th.textContent=label;foldHead.append(th);}
      foldTable.append(foldHead);
      for(const fold of folds){
        const row=document.createElement("tr"),fm=fold.out_of_sample?.metrics||{};
        for(const value of [fold.fold,(fold.out_of_sample?.from||"")+" → "+(fold.out_of_sample?.to||""),fm.trade_count??0,Number(fm.net_profit||0).toFixed(2),Number(fm.max_drawdown_pct||0).toFixed(2)+"%"]){
          const cell=document.createElement("td");cell.textContent=String(value);row.append(cell);
        }
        foldTable.append(row);
      }
      details.append(foldTable);
    }
    const trades=item.metrics?.out_of_sample?.trades || m.trades || [];
    const tradeLabel=document.createElement("p");tradeLabel.textContent="Out-of-sample trade log ("+trades.length+" trades)";details.append(tradeLabel);
    if(trades.length){
      const tradeTable=document.createElement("table"),thead=document.createElement("tr");
      for(const label of ["Side","Entry time","Exit time","Volume","Entry price","Exit price","Exit reason","Net USD"]){const th=document.createElement("th");th.textContent=label;thead.append(th);}
      tradeTable.append(thead);
      for(const trade of trades){
        const row=document.createElement("tr");
        for(const value of [String(trade.side||"").toUpperCase(),trade.entry_time||"",trade.exit_time||"",trade.volume??"",Number(trade.entry_price||0).toFixed(5),Number(trade.exit_price||0).toFixed(5),trade.exit_reason||"",Number(trade.net_pnl||0).toFixed(2)]){
          const cell=document.createElement("td");cell.textContent=String(value);row.append(cell);
        }
        tradeTable.append(row);
      }
      details.append(tradeTable);
    }
    detailCell.append(details);tr.append(detailCell);body.append(tr);
  }
}

async function runBacktestEvaluation() {
  const button=$("run-backtest-button"), note=$("backtest-run-message"), selector=$("backtest-strategy");
  if(backtestRunning||button.disabled)return;
  const symbol=$("backtest-symbol").value;
  const strategies=selector.value==="all"?BACKTEST_STRATEGIES:BACKTEST_STRATEGIES.filter(key=>key===selector.value);
  if(!strategies.length)return;
  backtestRunning=true;button.disabled=true;selector.disabled=true;
  let userId;
  try {
    const {data:{user}}=await supabase.auth.getUser();
    if(!user)throw new Error("Sign in again before running a backtest.");
    userId=user.id;
    const attempt={id:crypto.randomUUID(),strategies:Object.fromEntries(strategies.map(key=>[key,"pending"]))};
    const failures=[];
    let completed=0;
    for(const strategy_key of strategies) {
      attempt.strategies[strategy_key]="running";
      saveBacktestAttempt(userId,symbol,attempt);
      message(note,"Testing "+strategy_key+" ("+(completed+failures.length+1)+"/"+strategies.length+") in three historical windows…");
      try{
        const {data,error}=await supabase.functions.invoke("backtest-evaluate",{body:{symbol,strategy_key,run_id:attempt.id}});
        if(error)throw error;
        if(data?.error)throw new Error(data.error+(data.candles!==undefined?" ("+data.candles+" / "+(data.required||15000)+" candles)":""));
        const result=data?.results?.find(row=>row.strategy_key===strategy_key);
        if(result?.run_id!==attempt.id||result?.evaluator_version!==BACKTEST_EVALUATOR_VERSION)throw new Error("Unexpected evaluator response; refresh after deployment.");
        attempt.strategies[strategy_key]="saved";completed++;
      }catch(e){
        let details=e?.message||"Backtest could not run.";
        try{
          if(e?.context?.json){
            const body=await e.context.json();
            details=body?.error||body?.code||body?.message||details;
            if(body?.candles!==undefined)details+=" ("+body.candles+" / "+(body.required||15000)+" candles)";
          }
        }catch{}
        attempt.strategies[strategy_key]="failed";
        failures.push(strategy_key+": "+details);
      }
      saveBacktestAttempt(userId,symbol,attempt);
    }
    if(failures.length)message(note,"Partial/failed run: "+completed+"/"+strategies.length+" successful responses. "+failures.join("; ")+". Check saved rows below; select a failed strategy to retry. No orders were placed.","error");
    else message(note,"Completed "+completed+"/"+strategies.length+" three-window evaluations for "+symbol+". Review saved rows, window metrics and trade logs below. No orders were placed.","success");
  }catch(e){
    message(note,e?.message||"Backtest could not run.","error");
  }finally{
    backtestRunning=false;selector.disabled=false;
    if(userId){
      try{await loadBacktestEvaluations(userId);}catch{}
      try{await loadBacktestReadiness(userId);}catch{button.disabled=true;}
    }else button.disabled=false;
  }
}

async function saveBacktestCostProfile(event) {
  event.preventDefault();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return message($("backtest-cost-message"), "Please sign in again.", "error");
  const symbol = $("backtest-symbol").value;
  const commission = Number($("backtest-commission").value);
  const slippage = Number($("backtest-slippage").value);
  const swapLong = Number($("backtest-swap-long").value);
  const swapShort = Number($("backtest-swap-short").value);
  if (["backtest-commission","backtest-slippage","backtest-swap-long","backtest-swap-short"].some(id => $(id).value.trim() === "") ||
      ![commission,slippage,swapLong,swapShort].every(Number.isFinite) ||
      commission < 0 || slippage < 0) {
    return message($("backtest-cost-message"), "Enter all four cost values. You can save an unverified profile; backtesting stays locked until you verify the costs.", "error");
  }
  $("save-backtest-costs").disabled = true;
  message($("backtest-cost-message"), "Checking current demo contract specifications…");
  const [snapshotResult, brokerResult] = await Promise.all([
    supabase.from("market_symbol_snapshots")
      .select("point_size,tick_size,tick_value,volume_min,volume_max,volume_step")
      .eq("user_id", user.id).eq("symbol", symbol)
      .order("captured_at", { ascending: false }).limit(1).maybeSingle(),
    supabase.from("broker_connections").select("account_currency,broker_server,environment")
      .eq("user_id", user.id).eq("broker", "FBS").eq("platform", "MT5").maybeSingle()
  ]);
  const snapshot = snapshotResult.data, broker = brokerResult.data;
  if (snapshotResult.error || brokerResult.error || !snapshot || !broker ||
      broker.broker_server !== "FBS-Demo" || broker.environment !== "demo") {
    $("save-backtest-costs").disabled = false;
    return message($("backtest-cost-message"), "Cannot save: verified FBS-Demo account and current symbol specifications are required.", "error");
  }
  const row = {
    user_id: user.id, symbol, account_currency: broker.account_currency,
    point_size: snapshot.point_size, tick_size: snapshot.tick_size,
    tick_value_account_currency: snapshot.tick_value,
    volume_min: snapshot.volume_min, volume_max: snapshot.volume_max,
    volume_step: snapshot.volume_step,
    commission_per_lot_round_turn: commission,
    slippage_points_per_side: slippage,
    swap_long_per_lot_per_24h: swapLong,
    swap_short_per_lot_per_24h: swapShort,
    costs_confirmed: $("backtest-costs-confirmed").checked, updated_at: new Date().toISOString()
  };
  const { error } = await supabase.from("backtest_cost_profiles")
    .upsert(row, { onConflict: "user_id,symbol" });
  $("save-backtest-costs").disabled = false;
  if (error) return message($("backtest-cost-message"), error.message, "error");
  message($("backtest-cost-message"), $("backtest-costs-confirmed").checked
    ? "Verified cost profile saved for " + symbol + ". It is available for offline backtesting only."
    : "Cost profile saved for " + symbol + " as unverified. Backtesting remains locked until you verify the costs.", "success");
  await loadBacktestReadiness(user.id);
  await loadBacktestEvaluations(user.id);
}

async function loadCandleCoverage(userId) {
  const body = $("candle-coverage-rows");
  if (!body) return;
  const { data, error } = await supabase.from("market_candles")
    .select("symbol,candle_open")
    .eq("user_id", userId)
    .eq("timeframe", "M5")
    .order("candle_open", { ascending: false })
    .limit(1000);
  body.replaceChildren();
  if (error) {
    $("candle-coverage-status").textContent = "Candle feed unavailable";
    const tr=document.createElement("tr"), td=document.createElement("td");
    td.colSpan=4; td.textContent="Waiting for the MT5 bridge and EA candle update."; tr.append(td); body.append(tr);
    return;
  }
  const grouped = new Map();
  for (const item of data || []) {
    if (!grouped.has(item.symbol)) grouped.set(item.symbol, []);
    grouped.get(item.symbol).push(item.candle_open);
  }
  $("candle-coverage-status").textContent = (data?.length || 0) + " candles received (latest 1,000)";
  if (!data?.length) {
    const tr=document.createElement("tr"), td=document.createElement("td");
    td.colSpan=4; td.textContent="No historical candles yet. Install the updated read-only MT5 EA and bridge to begin collection."; tr.append(td); body.append(tr);
    return;
  }
  for (const [symbol, times] of [...grouped.entries()].sort((a,b)=>a[0].localeCompare(b[0]))) {
    const tr=document.createElement("tr");
    const values=[symbol,String(times.length),new Date(times[times.length-1]).toLocaleString(),new Date(times[0]).toLocaleString()];
    for(const value of values){const td=document.createElement("td");td.textContent=value;tr.append(td);}
    body.append(tr);
  }
}

function renderPairRecommendations(snapshots) {
  const body = $("pair-recommendation-rows");
  if (!body) return;
  body.replaceChildren();
  const supported = new Set(["EURUSD","GBPUSD","USDJPY","USDCHF","AUDUSD","NZDUSD","USDCAD","USDCNH","USDSEK"]);
  const rows = (snapshots || []).map(item => {
    const reasons = [];
    const symbol = String(item.symbol || "").toUpperCase();
    const bid = Number(item.bid), ask = Number(item.ask);
    const point = Number(item.point_size), spread = Number(item.spread_points);
    const digits = Number(item.digits);
    const captured = Date.parse(item.captured_at || "");
    const rawAge = (Date.now() - captured) / 1000;
    const age = Math.max(0, rawAge);
    const pipSize = point * ([3,5].includes(digits) ? 10 : 1);
    const spreadPips = point > 0 && pipSize > 0 ? point * spread / pipSize : NaN;
    if (!supported.has(symbol)) reasons.push("Not in supported FX watchlist");
    if (!(bid > 0 && ask >= bid)) reasons.push("Invalid quote");
    if (!(point > 0 && spread >= 0 && Number.isFinite(spreadPips))) reasons.push("Invalid spread metadata");
    if (!Number.isFinite(rawAge) || rawAge < -5) reasons.push("Quote timestamp in future");
    else if (age > 30) reasons.push("Quote stale");
    if (spreadPips > 2) reasons.push("Spread above 2.0 pips");
    if (Number(item.trade_mode) !== 4) reasons.push("Not full trade mode");
    return {symbol, spreadPips, age, reasons};
  });
  const eligible = rows.filter(x => x.reasons.length === 0)
    .sort((a,b) => a.age-b.age || a.spreadPips-b.spreadPips || a.symbol.localeCompare(b.symbol));
  const filtered = rows.filter(x => x.reasons.length > 0);
  $("pair-recommendation-status").textContent = eligible.length ? eligible.length + " pairs suitable to monitor" : "No suitable FX pairs";
  for (const item of eligible) {
    const tr=document.createElement("tr");
    for (const value of [item.symbol, item.spreadPips.toFixed(2) + " pips", item.age.toFixed(1) + "s", "Suitable to monitor"]) {
      const td=document.createElement("td"); td.textContent=value; tr.append(td);
    }
    body.append(tr);
  }
  for (const item of filtered) {
    const tr=document.createElement("tr");
    for (const value of [item.symbol, Number.isFinite(item.spreadPips) ? item.spreadPips.toFixed(2) + " pips" : "N/A", Number.isFinite(item.age) ? item.age.toFixed(1) + "s" : "N/A", "Filtered: " + item.reasons.join(", ")]) {
      const td=document.createElement("td"); td.textContent=value; tr.append(td);
    }
    body.append(tr);
  }
  if (!rows.length) {
    const tr=document.createElement("tr"), td=document.createElement("td");
    td.colSpan=4; td.textContent="Waiting for fresh MT5 FX quotes."; tr.append(td); body.append(tr);
  }
}
 
function startMarketPolling(userId) {
  if (marketTimer) clearInterval(marketTimer);
  loadMarketSnapshots(userId).catch(e=>console.error("Market snapshot load failed",e));
  marketTimer=setInterval(()=>loadMarketSnapshots(userId).catch(e=>console.error("Market snapshot refresh failed",e)),15000);
  loadCandleCoverage(userId).catch(e=>console.error("Candle coverage load failed",e));
  loadBacktestReadiness(userId).catch(e=>console.error("Backtest readiness load failed",e));
  loadBacktestCostEditor(userId).catch(e=>console.error("Backtest cost editor load failed",e));
  if (candleTimer) clearInterval(candleTimer);
  candleTimer=setInterval(()=>{
    loadCandleCoverage(userId).catch(e=>console.error("Candle coverage refresh failed",e));
    loadBacktestReadiness(userId).catch(e=>console.error("Backtest readiness refresh failed",e));
  },60000);
}

function startTelemetryPolling(userId) {
  if (telemetryTimer) clearInterval(telemetryTimer);
  if (orderTimer) clearInterval(orderTimer);
  loadBrokerTelemetry(userId).catch((e) => console.error("Broker telemetry load failed", e));
  loadDemoOrderHistory(userId).catch((e) => console.error("Demo order history load failed", e));
  loadTradePerformance(userId).catch((e) => console.error("Trade performance load failed", e));
  loadExperiment(userId).catch(e=>console.error("Experimental demo load failed",e));
  telemetryTimer = setInterval(() => {
    loadBrokerTelemetry(userId).catch((e) => console.error("Broker telemetry refresh failed", e));
  }, 15000);
  orderTimer = setInterval(() => {
    loadDemoOrderHistory(userId).catch((e) => console.error("Demo order history refresh failed", e));
  }, 5000);
  performanceTimer = setInterval(() => {
    loadTradePerformance(userId).catch((e) => console.error("Trade performance refresh failed", e));
    loadExperiment(userId).catch(e=>console.error("Experimental demo refresh failed",e));
  }, 30000);
  startMarketPolling(userId);
}

$("auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = $("email").value.trim();
  const password = $("password").value;
  $("signin-button").disabled = true;
  $("signup-button").disabled = true;
  message(authMessage, "Signing in…");
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  $("signin-button").disabled = false;
  $("signup-button").disabled = false;
  if (error) return message(authMessage, error.message, "error");
  showSession(data.session);
  try {
    await loadSettings(data.user.id);
    startTelemetryPolling(data.user.id);
    message(authMessage, "Signed in successfully.", "success");
  } catch (e) { message(authMessage, "Signed in, but settings could not load: " + e.message, "error"); }
});

$("signup-button").addEventListener("click", async () => {
  const email = $("email").value.trim();
  const password = $("password").value;
  if (!email || password.length < 8) return message(authMessage, "Enter a valid email and a password of at least 8 characters.", "error");
  $("signup-button").disabled = true;
  message(authMessage, "Creating your account…");
  const { data, error } = await supabase.auth.signUp({ email, password });
  $("signup-button").disabled = false;
  if (error) return message(authMessage, error.message, "error");
  if (!data.session) {
    return message(authMessage, "Account created. Check your email to confirm the address, then sign in here.", "success");
  }
  showSession(data.session);
  try {
    await loadSettings(data.user.id);
    startTelemetryPolling(data.user.id);
    message(authMessage, "Account created and demo preferences initialized.", "success");
  } catch (e) { message(authMessage, "Account created, but settings initialization failed: " + e.message, "error"); }
});

$("backtest-symbol").addEventListener("change", async () => {
  const { data: { user } } = await supabase.auth.getUser();
  if (user) loadBacktestCostEditor(user.id).catch(e=>message($("backtest-cost-message"), e.message, "error"));
});
$("backtest-cost-form").addEventListener("submit", saveBacktestCostProfile);
$("run-backtest-button").addEventListener("click", runBacktestEvaluation);
$("run-strategy-review").addEventListener("click", runStrategyReview);
$("backtest-symbol").addEventListener("change", async () => {
  const {data:{user}}=await supabase.auth.getUser();
  if(user){try{await loadBacktestCostEditor(user.id);await loadBacktestReadiness(user.id);await loadBacktestEvaluations(user.id);}catch(e){message($("backtest-cost-message"),e.message,"error");}}
});

$("demo-diagnostic-form").addEventListener("submit", queueDemoDiagnosticOrder);
$("start-experiment").addEventListener("click",()=>setExperimentArmed(true).catch(e=>message($("experiment-message"),e.message,"error")));
$("pause-experiment").addEventListener("click",()=>setExperimentArmed(false).catch(e=>message($("experiment-message"),e.message,"error")));

$("settings-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return message(settingsMessage, "Please sign in again.", "error");
  const mode = $("mode").value;
  const risk = Number($("risk").value);
  const dailyLoss = Number($("daily-loss").value);
  const maxPositions = Number($("max-positions").value);
  if (!(risk > 0 && risk <= 5) || !(dailyLoss > 0 && dailyLoss <= 20) ||
      !(maxPositions >= 1 && maxPositions <= 5 && Number.isInteger(maxPositions))) {
    return message(settingsMessage, "Check the risk, daily loss and position limits.", "error");
  }
  $("save-settings").disabled = true;
  message(settingsMessage, "Saving…");
  const { error } = await supabase.from("bot_settings").upsert({
    user_id: user.id, mode, risk_per_trade_pct: risk,
    daily_loss_limit_pct: dailyLoss, max_open_positions: maxPositions,
    daily_loss_auto: $("daily-loss-auto").checked,
    max_open_positions_auto: $("max-positions-auto").checked,
    auto_trading_enabled: false, live_trading_enabled: false,
    ...(mode!=="automatic"?{experimental_demo_enabled:false}:{}),
    environment: "demo", updated_at: new Date().toISOString()
  });
  $("save-settings").disabled = false;
  if (error) return message(settingsMessage, error.message, "error");
  updateDemoEquityDisplay();
  loadExperiment(user.id).catch(e=>console.error("Experimental demo load failed",e));
  message(settingsMessage, mode === "automatic" ? "Automatic demo preference saved. Use the separate experiment panel to start or pause experimental execution. Strategy-driven orders remain locked until validated and separately armed; manual diagnostics remain separate. Live trading remains disabled." : "Configuration saved. Auto limits recalculate from risk; manual limits remain as entered. Risk is calculated from verified demo equity.", "success");
});

$("risk").addEventListener("input", () => {
  updateRiskRecommendations();
  updateDemoEquityDisplay();
});
$("daily-loss").addEventListener("input", () => {
  $("daily-loss-auto").checked = false;
  $("daily-loss").disabled = false;
  updateRiskRecommendations();
});
$("max-positions").addEventListener("input", () => {
  $("max-positions-auto").checked = false;
  $("max-positions").disabled = false;
  updateRiskSummary();
});
$("daily-loss-auto").addEventListener("change", () => {
  $("daily-loss").disabled = $("daily-loss-auto").checked;
  updateRiskRecommendations();
});
$("max-positions-auto").addEventListener("change", () => {
  $("max-positions").disabled = $("max-positions-auto").checked;
  updateRiskRecommendations();
});

$("signout-button").addEventListener("click", async () => {
  const { error } = await supabase.auth.signOut();
  if (error) return message(settingsMessage, error.message, "error");
  showSession(null);
});

supabase.auth.onAuthStateChange((_event, session) => {
  showSession(session);
  if (session?.user) startTelemetryPolling(session.user.id);
});

const { data: { session } } = await supabase.auth.getSession();
showSession(session);
if (session?.user) {
  try {
    await loadSettings(session.user.id);
    await loadBacktestEvaluations(session.user.id);
    startTelemetryPolling(session.user.id);
  } catch (e) { message(settingsMessage, "Could not load your saved settings: " + e.message, "error"); }
}
