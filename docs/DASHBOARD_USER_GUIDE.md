# Dashboard user guide

## Sign-in

Open the deployed FXBot dashboard and sign in or create an account using Supabase Auth. Email confirmation may be required by the Supabase project configuration. Dashboard data is scoped to the signed-in user.

## Account overview

The dashboard separates:

- **Configured demo allocation** — the operator-defined cap used for risk sizing/margin checks.
- **FBS demo balance/equity** — broker-reported account values in the account's actual currency.
- **Open positions** — latest MT5 telemetry count.
- **Broker connection** — FBS MT5 server, account identity, terminal handshake and heartbeat freshness.

Do not treat the configured allocation as a deposit into the FBS account. The broker balance can be much larger or smaller; risk sizing uses the lesser of configured allocation and broker equity where the execution SQL does so.

## Trading configuration

The current interface exposes preferred mode, configured allocation and currency, risk per trade, daily loss lockout and maximum open positions, including automatic limit options where shown.

Saving a preferred mode does not, by itself, arm execution. The execution backend also checks the separate `auto_trading_enabled` flag and other safeguards. Never infer that a dashboard label of “Automatic” means an order will be sent.

The current system is demo-only. Live trading must remain disabled.

## Broker and market panels

- **Broker connection** shows the last received MT5 heartbeat and whether the terminal is connected.
- **MT5 Market Watch** shows quote and broker contract information received from the EA.
- **Pairs to monitor** is a data-quality/suitability watchlist based on supported FX symbols, quote freshness, trade mode and spread. It is not a buy/sell recommendation.
- **M5 candle collection** shows stored candle coverage. The EA backfills completed EURUSD M5 candles and continues updating closed bars.

A stale quote or missing broker specification should be treated as unavailable data, not as permission to trade.

## One-time demo diagnostic order

The **One-time demo order** control is a deliberate, operator-initiated execution test. It is not a strategy signal and does not arm automatic trading.

- Available only to a signed-in user with a fresh, connected FBS-Demo MT5 account in USD.
- EURUSD market orders only.
- The operator selects Buy/Sell and stop-loss / take-profit distances in pips.
- The backend calculates volume from the saved allocation and per-trade risk, rounds down to broker volume step, and refuses the order if minimum lot risk or margin exceeds the configured budget.
- A confirmation checkbox is required. The submit action creates one queued order; the EA must still claim it within its lease and pass all local MT5/broker checks.
- Only one unresolved queued/claimed/submitted order is allowed at a time.
- Recent order status is refreshed in the dashboard. Queued or claimed does not mean filled; reconcile filled trades against broker deals/positions.

This control intentionally bypasses strategy-performance eligibility only for a single operator-confirmed diagnostic order. It does **not** bypass FBS-Demo identity, live-trading-off, fresh heartbeat/quote, daily-loss, max-position, spread, stop-distance, lot-size, risk or margin checks. It does not enable `auto_trading_enabled`.

## Strategy review

Use **Review current market** to evaluate the latest completed EURUSD M5 candles. The output can be:

- Candidate signal — strategy conditions triggered on the latest completed bar.
- No trigger — data is usable but the rule did not trigger.
- Filtered — data or market conditions failed a prerequisite.

This is a research view only. The dashboard explicitly reports that no order was placed by this action.

## Broker cost profile and offline backtest

The cost profile records broker symbol specifications and operator-confirmed commission, slippage and swap assumptions. Slippage is a research assumption unless measured from actual fills. A profile may be saved unverified; the backtest remains locked until the operator confirms it.

The EURUSD testing gate requires 15,000 completed M5 candles and a confirmed cost profile. In **Strategy test results**, choose all four strategies or a single strategy and click **Run backtest for selected pair**. A failed strategy does not stop the remaining requests; select it individually to retry. Results include out-of-sample metrics, window breakdowns and trade-by-trade records. `Last saved` is the database creation timestamp, and `Latest attempt (this browser)` distinguishes confirmed results by server-persisted run ID from failed, pending or unrequested strategies. The latest attempt is retained in browser storage when available. Older evaluator results are labelled legacy and need rerunning before comparisons with the corrected history window. No MT5 order is placed by a backtest.

## What the dashboard does not currently provide

The current HTML interface is not a full broker terminal. Do not assume it has controls for arbitrary manual orders, charting, editing open MT5 positions, deposits/withdrawals or live trading. Those capabilities must be verified in code before being documented as available.

## Safe interpretation

- “Connected” means telemetry/heartbeat is current; it is not a guarantee that every order will be accepted.
- “Candidate” is not an order.
- “Queued” is not a broker submission.
- “Submitted” is not a confirmed fill.
- “Filled” must still be reconciled against broker deals and positions.
- A strategy evaluation marked not validated is not eligible for automatic strategy-driven demo orders.


## Trade performance

The dashboard's **Trade performance** panel reads the `fxbot_trade_performance` view and refreshes every 30 seconds. It shows closed-trade count, win rate, net realised P/L, and per-position entry/exit details. Net P/L includes broker-reported profit, commission, swap and fee.

For the panel to populate, compile the latest `mt5/FXBotBridge.mq5` in MetaEditor and attach/reload that EA in the FBS-Demo MT5 terminal. The EA sends the broker's position identifier with deal history. Existing observations are backfilled when the EA resends recent history. A missing/blank performance table before this EA update is expected; do not manually edit trade results.


## Automatic demo experiment

Select and save Automatic (demo only) and USD in Trading configuration, then use **Automatic demo experiment** → **Start demo experiment** or **Pause experiment**. The experiment is a distinct mode, not a validated strategy. It runs server-side when the existing MT5 host polls, even if the dashboard is closed. The panel tracks whether it is armed, the last 25 M5 decisions, and the latest 100 experimental orders with actual reconciled trade outcomes. Pausing prevents new leases; existing positions retain their stops and targets. The panel shows the saved and effective position limits plus the broker open count. With FXBotBridge v0.120 and a verified hedging account, the saved maximum (1–5) applies automatically. Legacy or netting terminals remain limited to one; invalid or stale portfolio exposure blocks new orders. Changing the saved maximum does not close existing positions. Manual diagnostics and validated strategies remain separate.

The **Adaptive exit learning** section displays broker-confirmed outcomes for both fixed ATR exit variants, and forward comparison sample sizes. The bot uses bounded automatic selection between these two exits only; all dashboard allocations and risk settings remain user-controlled. The comparison is experimental and may not improve results.

The **Adaptive BUY / SELL entry learning** section tracks baseline breakout versus pullback reclaim separately by direction, including intentional WAIT, blocked/no-fill, unresolved, closed outcomes and paired-day comparison sample. The rule preference may change automatically only with sufficient evidence; no manual backtest or change to existing allocation, risk or position settings is required.

**Adaptive stop-loss learning** displays BUY/SELL stop variants, comparison sample, actual closed results, estimated stop exits, realised drawdown and blocked/no-fill counts. Learning sizes each new trade through the existing risk guards and never modifies the stop of an already open trade. The dashboard allocation, loss, risk and maximum-position settings remain user-controlled.
