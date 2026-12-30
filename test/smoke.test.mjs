import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("dashboard explains minimum-lot affordability without relaxing risk controls", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(html, /minimum-lot-affordability/);
  assert.match(app, /renderMinimumLotAffordability/);
  assert.match(app, /spread_points,volume_min/);
  assert.match(app, /estimated demo equity needed at this risk setting/);
  assert.match(app, /The bot will skip oversized minimum lots/);
});

test("dashboard is demo-only, supports Supabase auth and broker demo equity", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(html, /FXBot/);
  assert.match(html, /DEMO ONLY/);
  assert.match(html, /Create account/);
  assert.match(html, /Awaiting first heartbeat/);
  assert.match(html, /live trading is disabled/i);
  assert.match(html, /value="automatic"/i);
  assert.match(app, /auto_trading_enabled: false, live_trading_enabled: false/);
  assert.match(app, /Strategy-driven orders remain locked/);
  assert.doesNotMatch(html, /id="starting-currency"/);
  assert.doesNotMatch(html, /id="starting-balance"/);
  assert.match(html, /max="5" step="0.05"/);
  assert.match(html, /daily-loss-auto/);
  assert.match(html, /max-positions-auto/);
  assert.match(app, /recommendedDailyLoss/);
  assert.match(app, /recommendedMaxPositions/);
  assert.match(app, /risk <= 5/);
  assert.match(app, /daily_loss_auto/);
  assert.match(app, /sb_publishable_/);
  assert.match(app, /signInWithPassword/);
  assert.match(app, /signUp/);
  assert.match(app, /verifiedDemoEquity/);
  assert.doesNotMatch(app, /starting_balance_currency/);
  assert.match(app, /live_trading_enabled: false/);
});

test("MT5 demo executor and local command relay are restricted to the verified FBS demo account", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const ea = await readFile(new URL("../mt5/FXBotBridge.mq5", import.meta.url), "utf8");
  const bridge = await readFile(new URL("../server/bridge.py", import.meta.url), "utf8");
  const migration = await readFile(new URL("../supabase/migrations/202612180001_demo_execution_command_leases.sql", import.meta.url), "utf8");
  assert.match(html, /FBS-Demo/);
  assert.match(ea, /FBS-Demo/);
  assert.match(ea, /server-issued, risk-checked demo commands/);
  assert.doesNotMatch(ea, /OrderSend\s*\(/);
  assert.match(ea, /127\.0\.0\.1:8788/);
  assert.match(bridge, /HOST = "127.0.0.1"/);
  assert.match(bridge, /ALLOWED_SERVER = "FBS-Demo"/);
  assert.match(bridge, /payload\["is_demo"\] is not True/);
  assert.match(bridge, /payload\["server"\]\s*!=\s*ALLOWED_SERVER/);
  assert.match(bridge, /market_batch/);
  assert.match(bridge, /SUPABASE_TELEMETRY_URL/);
  assert.match(bridge, /SUPABASE_EXECUTION_URL/);
  assert.match(bridge, /self\.path=="\/mt5\/commands"/);
  assert.match(bridge, /self\.path=="\/mt5\/execution-result"/);
  assert.match(bridge, /execution_result_account_mismatch/);
  assert.match(bridge, /stale_or_disconnected_mt5/);
  assert.match(ea, /PollExecutionCommand\(\)/);
  assert.match(ea, /g_trade\.Buy/);
  assert.match(ea, /g_trade\.Sell/);
  assert.match(ea, /OrderCalcProfit/);
  assert.match(ea, /OrderCalcMargin/);
  assert.match(ea, /risk_budget/);
  assert.match(ea, /TERMINAL_TRADE_ALLOWED/);
  assert.match(ea, /TRADE_RETCODE_PLACED/);
  assert.match(ea, /ReportExecution\(order_id,claim_token,"submitted"/);
  assert.match(ea, /EURUSD/);
  assert.match(migration, /'submitted','filled'/);
  const executor = await readFile(new URL("../supabase/functions/mt5-execution/index.ts", import.meta.url), "utf8");
  assert.match(executor, /produceDemoOrder/);
  assert.match(executor, /auto_trading_enabled!==true/);
  assert.match(executor, /live_trading_enabled!==false/);
  assert.match(executor, /eligible_for_demo_forward_test/);
  assert.match(executor, /sample_trades\)<30/);
  assert.match(executor, /riskBudget/);
  assert.match(executor, /no_eligible_strategy_signal/);
  assert.match(migration, /bc\.broker_server='FBS-Demo'/);
  assert.match(migration, /e\.sample_trades>=30/);
});

test("risk engine never enables order execution", async () => {
  const engine = await readFile(new URL("../server/risk_engine.py", import.meta.url), "utf8");
  assert.match(engine, /execution_enabled": False/);
  assert.match(engine, /minimum_lot_exceeds_risk_budget/);
  assert.match(engine, /allocation_currency_mismatch/);
});

test("dashboard exposes transparent FX pair suitability and historical-data gating", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const analyzer = await readFile(new URL("../server/market_analyzer.py", import.meta.url), "utf8");
  assert.match(html, /PAIR SUITABILITY/);
  assert.match(html, /Pairs to monitor/);
  assert.match(html, /M5 candle collection/);
  assert.match(app, /renderPairRecommendations/);
  assert.match(app, /spread above 2\.0 pips/i);
  assert.match(analyzer, /MAX_FX_SPREAD_PIPS = 2\.0/);
  assert.match(analyzer, /insufficient_historical_data/);
  assert.match(analyzer, /execution_enabled": False/);
});

test("M5 historical candle collection remains demo-only and read-only", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const ea = await readFile(new URL("../mt5/FXBotBridge.mq5", import.meta.url), "utf8");
  const bridge = await readFile(new URL("../server/bridge.py", import.meta.url), "utf8");
  assert.match(html, /M5 candle collection/);
  assert.match(html, /No strategy is ranked from incomplete data/);
  assert.match(app, /from\("market_candles"\)/);
  assert.match(app, /loadCandleCoverage/);
  assert.match(ea, /CopyRates\(symbol,PERIOD_M5,1,2,rates\)/);
  assert.match(ea, /PostJson\("\/mt5\/candles"/);
  assert.match(ea, /IsExpectedDemo\(\)/);
  assert.doesNotMatch(ea, /OrderSend\s*\(/);
  assert.match(bridge, /"\/mt5\/candles"/);
  assert.match(bridge, /"candle_batch"/);
  assert.match(bridge, /invalid_candle_ohlc/);
});


test("telemetry bridge exposes downstream HTTP validation details and handles candle epoch timestamps", async () => {
  const bridge = await readFile(new URL("../server/bridge.py", import.meta.url), "utf8");
  const edge = await readFile(new URL("../supabase/functions/mt5-telemetry/index.ts", import.meta.url), "utf8");
  assert.match(bridge, /exc\.read\(400\)/);
  assert.match(bridge, /type=\{payload\.get\('type'/);
  assert.match(edge, /typeof c\.candle_open===\"number\"/);
  assert.match(edge, /c\.candle_open\*1000/);
  assert.match(edge, /Math\.floor\(candleOpenMs\/300000\)\*300000/);
  assert.match(edge, /new Date\(normalizedCandleOpenMs\)\.toISOString\(\)/);
  assert.match(edge, /invalid_candle_open/);
});

test("backtest dashboard requires explicit costs and three independent 5,000-candle windows", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const migration = await readFile(new URL("../supabase/migrations/202612060001_add_backtest_cost_profiles_and_coverage.sql", import.meta.url), "utf8");
  assert.match(html, /BACKTEST READINESS/);
  assert.match(html, /backtest-cost-form/);
  assert.match(html, /backtest-costs-confirmed/);
  assert.match(html, /15,000 completed M5 candles/);
  assert.match(app, /count >= 15000/);
  assert.match(app, /View windows & trades/);
  assert.match(app, /select\("candle_open", \{ count: "exact", head: true \}\)/);
  assert.match(app, /backtest_cost_profiles/);
  assert.match(app, /costs_confirmed: \$\("backtest-costs-confirmed"\)\.checked/);
  assert.match(app, /Cost profile saved for .* as unverified/);
  assert.match(app, /value\.trim\(\) === ""/);
  assert.match(app, /broker\.broker_server !== "FBS-Demo"/);
  assert.match(migration, /enable row level security/i);
  assert.match(migration, /security_invoker = true/i);
  assert.match(migration, /auth\.uid\(\)/);
});


test("offline backtest runner is authenticated, cost-gated and never executes orders", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const runner = await readFile(new URL("../supabase/functions/backtest-evaluate/index.ts", import.meta.url), "utf8");
  assert.match(html, /run-backtest-button/);
  assert.match(html, /backtest-results-rows/);
  assert.match(html, /backtest-strategy/);
  assert.match(html, /Last saved/);
  assert.match(app, /Failed · previous result retained/);
  assert.match(app, /item\?\.metrics\?\.run_id===attempt\.id/);
  assert.match(runner, /evaluator_version:EVALUATOR_VERSION,run_id:runId/);
  assert.match(app, /functions\.invoke\("backtest-evaluate"/);
  assert.match(app, /for\(const strategy_key of strategies\)/);
  assert.match(runner, /requestedStrategy\?\[requestedStrategy\]:allowedStrategies/);
  assert.match(app, /loadBacktestEvaluations/);
  assert.match(runner, /auth\/v1\/user/);
  assert.match(runner, /costs_confirmed!==true/);
  assert.match(runner, /insufficient_history/);
  assert.match(runner, /execution_enabled:false/);
  assert.match(runner, /strategy_ranked:false/);
  assert.match(runner, /WINDOW_COUNT = 3/);
  assert.match(runner, /REQUIRED_BARS = WINDOW_SIZE \* WINDOW_COUNT/);
  assert.match(runner, /trades:oos\.trades/);
  assert.match(runner, /order=candle_open\.desc&limit=1000&offset=/);
  assert.match(runner, /for\(let offset=0;offset<REQUIRED_BARS;offset\+=1000\)/);
  assert.match(runner, /if\(page\.length<1000\)break/);
  assert.match(runner, /candleRows\.reverse\(\)/);
  assert.match(runner, /minimum_trades_per_window:MIN_TRADES/);
  assert.match(runner, /signals_detected:signalsDetected/);
  assert.match(runner, /skipped_minimum_lot:minimumLotSkips/);
  assert.match(runner, /ema_rsi_pullback_atr/);
  assert.match(runner, /\[fast,prevFast\]=emaPair/);
  assert.match(runner, /\[slow,prevSlow\]=emaPair/);
  assert.match(runner, /prev<40&&now>=40/);
  assert.match(runner, /prev>60&&now<=60/);

  assert.match(runner, /diagnostics,\s*walk_forward_method/);
  assert.match(app, /Signal diagnostics:/);
  assert.match(app, /skipped because the minimum lot exceeded the risk budget/);
  assert.match(runner, /out_of_sample:\{candles:\(WINDOW_SIZE-MIN_TRAIN\)\*WINDOW_COUNT,metrics:oos,trades:oos\.trades\}/);
  assert.match(runner, /const oosRun=runSegment\(test,train,name,cost,risk,lookup\)/);
  assert.match(runner, /MAX_SIGNAL_HISTORY = 250/);
  assert.match(runner, /start=Math\.max\(0,end\+1-MAX_SIGNAL_HISTORY\)/);
  assert.match(runner, /Three non-overlapping 5,000-candle historical windows/);
  assert.match(runner, /Equity resets between windows/);
  assert.match(runner, /historical spread \+ 0\.5 pip and slippage \+ 2 points per side/);
  assert.match(runner, /const pass=oosPass&&stressPass/);
  assert.doesNotMatch(runner, /WALK_FORWARD_FOLDS/);
  assert.match(runner, /entry_price:entry,exit_price:exitPrice/);
  assert.doesNotMatch(runner, /OrderSend|trade\/orders/i);
});


test("demo execution observations are read-only, demo-scoped and deduplicated", async () => {
  const ea = await readFile(new URL("../mt5/FXBotBridge.mq5", import.meta.url), "utf8");
  const bridge = await readFile(new URL("../server/bridge.py", import.meta.url), "utf8");
  const edge = await readFile(new URL("../supabase/functions/mt5-telemetry/index.ts", import.meta.url), "utf8");
  const migration = await readFile(new URL("../supabase/migrations/202612070001_add_demo_execution_observations.sql", import.meta.url), "utf8");
  assert.match(ea, /void SendDealBatch\(\)/);
  assert.match(ea, /HistoryDealsTotal\(\)/);
  assert.match(ea, /PostJson\("\/mt5\/deals"/);
  assert.match(ea, /if\(!IsExpectedDemo\(\)/);
  assert.doesNotMatch(ea, /OrderSend\s*\(/);
  assert.match(bridge, /"\/mt5\/deals"/);
  assert.match(bridge, /"deal_batch"/);
  assert.match(edge, /p\.type==="deal_batch"/);
  assert.match(edge, /demo_deal_validation_failed/);
  assert.match(edge, /trade_execution_observations\?on_conflict=user_id,deal_ticket/);
  assert.match(migration, /unique \(user_id, deal_ticket\)/);
  assert.match(migration, /enable row level security/i);
  assert.match(migration, /Users read own demo execution observations/);
});

test("strategy review is authenticated, completed-candle only and never executes orders", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const review = await readFile(new URL("../supabase/functions/strategy-review/index.ts", import.meta.url), "utf8");
  assert.match(html, /strategy-review-rows/);
  assert.match(app, /functions\.invoke\("strategy-review"/);
  assert.match(review, /auth\/v1\/user/);
  assert.match(review, /broker_server!=="FBS-Demo"/);
  assert.match(review, /timeframe=eq\.M5/);
  assert.match(review, /execution_enabled:false/);
  assert.match(review, /orders_placed:false/);
  assert.doesNotMatch(review, /OrderSend|trade\/orders/i);
});


test("MT5 bridge backfills EURUSD M5 history in bounded read-only batches", async () => {
  const ea = await readFile(new URL("../mt5/FXBotBridge.mq5", import.meta.url), "utf8");
  const telemetry = await readFile(new URL("../supabase/functions/mt5-telemetry/index.ts", import.meta.url), "utf8");
  assert.match(ea, /g_eurusd_backfill_before=0/);
  assert.match(ea, /CopyRates\("EURUSD",PERIOD_M5,shift,requested,rates\)/);
  assert.match(ea, /g_eurusd_backfill_before=oldest/);
  assert.match(ea, /CandleBatchSeconds = 15/);
  assert.match(telemetry, /p\.candles\.length>24/);
  assert.doesNotMatch(ea, /OrderSend\s*\(/);
});

test("demo execution command queue is leased, risk-gated and disabled until auto mode is explicitly enabled", async () => {
  const migration = await readFile(new URL("../supabase/migrations/202612180001_demo_execution_command_leases.sql", import.meta.url), "utf8");
  const endpoint = await readFile(new URL("../supabase/functions/mt5-execution/index.ts", import.meta.url), "utf8");
  const telemetry = await readFile(new URL("../supabase/functions/mt5-telemetry/index.ts", import.meta.url), "utf8");
  assert.match(migration, /bs\.mode='automatic'/);
  assert.match(migration, /bs\.auto_trading_enabled=true/);
  assert.match(migration, /bs\.live_trading_enabled=false/);
  assert.match(migration, /bc\.broker_server='FBS-Demo'/);
  assert.match(migration, /e\.sample_trades>=30/);
  assert.match(migration, /eligible_for_demo_forward_test/);
  assert.match(migration, /e\.tested_to>now\(\)-interval '24 hours'/);
  assert.match(migration, /risk_budget/);
  assert.match(migration, /o\.symbol='EURUSD'/);
  assert.match(migration, /ms\.captured_at>now\(\)-interval '5 seconds'/);
  assert.match(migration, /claim_token/);
  assert.match(migration, /Execution lease expired; broker state requires manual reconciliation/);
  assert.match(migration, /minimum_lot_exceeds_risk_budget|v_risk_amount/);
  assert.match(endpoint, /FXBOT_INGEST_TOKEN/);
  assert.match(endpoint, /claim_fxbot_demo_order/);
  assert.match(endpoint, /report_fxbot_demo_order/);
  assert.match(endpoint, /verified_fbs_demo_identity_required/);
  assert.match(telemetry, /equity_snapshots/);
});


test("one-time demo diagnostics use the existing leased MT5 execution path without arming automatic trading", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const edge = await readFile(new URL("../supabase/functions/demo-diagnostic-order/index.ts", import.meta.url), "utf8");
  const migration = await readFile(new URL("../supabase/migrations/202612240002_secure_demo_diagnostic_order_rpc.sql", import.meta.url), "utf8");
  const claim = await readFile(new URL("../supabase/migrations/202612240001_demo_diagnostic_order_path.sql", import.meta.url), "utf8");
  const lease = await readFile(new URL("../supabase/migrations/202612180001_demo_execution_command_leases.sql", import.meta.url), "utf8");
  assert.match(html, /DEMO EXECUTION DIAGNOSTIC/);
  assert.match(html, /real FBS-Demo market order/i);
  assert.match(html, /diagnostic-confirm/);
  assert.match(html, /diagnostic-stop-pips/);
  assert.match(html, /diagnostic-target-pips/);
  assert.match(app, /functions\.invoke\("demo-diagnostic-order"/);
  assert.match(app, /loadDemoOrderHistory/);
  assert.match(html, /No order will be queued automatically/);
  assert.match(edge, /auth\/v1\/user/);
  assert.match(edge, /create_fxbot_demo_diagnostic_order/);
  assert.match(edge, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(edge, /FXBOT_USER_ID/);
  assert.match(migration, /revoke all .* from public,anon,authenticated/i);
  assert.match(migration, /to service_role/i);
  assert.match(migration, /authentication_required|user_required/);
  assert.match(migration, /minimum_lot_exceeds_risk_budget/);
  assert.match(migration, /daily_loss_limit_reached/);
  assert.match(migration, /FBS-Demo/);
  assert.match(claim, /o\.order_purpose='diagnostic'/);
  assert.match(claim, /v_mode='automatic' and v_auto_enabled=true/);
  assert.match(claim, /claim_token/);
  assert.match(lease, /report_fxbot_demo_order/);
  assert.match(app, /auto_trading_enabled: false, live_trading_enabled: false/);
});


test("MT5 market snapshots use a live conservative margin calculation instead of static initial margin", async () => {
  const ea = await readFile(new URL("../mt5/FXBotBridge.mq5", import.meta.url), "utf8");
  assert.match(ea, /OrderCalcMargin\(ORDER_TYPE_BUY,symbol,1\.0,tick\.ask,margin_buy\)/);
  assert.match(ea, /OrderCalcMargin\(ORDER_TYPE_SELL,symbol,1\.0,tick\.bid,margin_sell\)/);
  assert.match(ea, /MathMax\(margin_buy,margin_sell\)/);
  assert.match(ea, /margin<=0\) continue/);
  assert.doesNotMatch(ea, /double margin=SymbolInfoDouble\(symbol,SYMBOL_MARGIN_INITIAL\)/);
});

test("dashboard avoids long dashes but retains decorative typography", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  for (const source of [html, app]) {
    assert.doesNotMatch(source, /[—–]/);
    assert.doesNotMatch(source, /&(?:mdash|ndash);/i);
  }
  assert.match(html, /·/);
  assert.match(html, /…/);
  assert.match(html, /×/);
  assert.match(html, /÷/);
  assert.ok(app.includes('"••••" + String(data.account_login).slice(-4)'));
  assert.match(app, /→/);
});
