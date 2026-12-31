# Risk controls and strategy research

## Risk model

The current account configuration and broker state are separate:

- Risk capital: verified FBS-Demo account equity, without a separate allocation cap.
- Broker balance/equity/free margin: values reported by the FBS MT5 terminal.
- Account currency: current execution SQL requires a verified FBS-Demo USD account.

For a trade candidate, the risk engine uses verified broker equity as risk capital. The per-trade cash budget is:

`risk budget = risk capital × risk_per_trade_pct / 100`

The stop-loss exposure estimate is based on stop distance, tick size, tick value and volume. Volume is rounded down to the broker's volume step. If the minimum allowed lot exceeds the budget, the candidate is rejected; risk is not increased to force a minimum-lot trade.

Margin must fit both available free margin and verified broker equity. The daily loss lockout compares the current equity against the day's baseline and configured percentage. Open-position limits are checked before an order can be claimed.

## Fail-closed rules

- Require demo environment and exact `FBS-Demo` server.
- Require live trading disabled.
- Reject stale heartbeat and stale quote.
- Reject unsupported symbol/order type or unavailable symbol specifications.
- Enforce spread ceiling, volume min/max/step and broker stop distance.
- Require valid stop loss and take profit geometry.
- Enforce risk budget, daily loss limit, max open positions and margin cap.
- Never use martingale, grid, averaging down or recovery sizing.
- Do not automatically requeue an expired execution lease. Broker state must be reconciled first.

The Python `server/risk_engine.py` is a fail-closed candidate calculator and explicitly does not submit or modify orders. The final execution controls also exist in SQL, the Edge Function and the EA; the layers are intentionally redundant.

## Research universe and rules

Current research and order generation are focused on EURUSD M5. Strategy-review currently evaluates four rules:

- `sma_10_30_atr`: 10/30 simple moving-average cross with ATR-based stop/target distances.
- `ema_8_21_atr`: 8/21 exponential moving-average cross with ATR-based stop/target distances.
- `rsi_14_reentry`: RSI(14) re-entry across oversold/overbought thresholds with ATR-based stop/target distances.
- `ema_rsi_pullback_atr`: EMA20/EMA50 trend alignment plus RSI re-entry pullback.

The execution function's candidate generation currently scans EMA 8/21, RSI re-entry and SMA 10/30; the EMA20/50 pullback is present in strategy review/backtest but is not in that execution candidate list. This distinction is intentional to document rather than imply all reviewed rules are execution candidates.

## Backtesting method

The backtest function uses completed M5 OHLC bars, next-bar entries, broker spread, configured slippage, commission and swap assumptions. The evaluator now requires 15,000 completed candles and splits them into three non-overlapping 5,000-candle windows. Each window uses 500 candles as indicator warm-up and 4,500 candles for out-of-sample evaluation. Equity resets between windows. Each window is evaluated separately under historical and stressed costs.

The stress scenario adds 0.5 pip to historical spread and 2 points per side of slippage. The current validation gate requires at least 30 out-of-sample trades in every window, positive net profit, profit factor above 1, drawdown within the configured limit, and the stressed-cost scenario to pass independently in every window. The evaluator records `eligible_for_demo_forward_test`, `not_validated`, or `insufficient_trade_sample`; it does not rank strategies automatically or place orders.

Cost assumptions are not facts about future fills. Commission, swap and slippage must be checked against current broker terms and measured execution data where possible.

## Known research limitations

- A backtest is a model of historical data, not a guarantee of future results.
- Strategy rules are fixed; the current evaluator is not an optimizer.
- The available instrument/research scope is narrower than the telemetry symbol list.
- The current SQL claim gate requires a qualifying evaluation. It must not be weakened simply to produce more trades.
- A losing or non-validated strategy should remain blocked from automatic strategy execution. Demo execution diagnostics should test the adapter separately through a specifically approved, audited path that preserves risk and broker checks.


## Historical strategy recheck: 2026-12-24

The latest saved EURUSD M5 evaluation covered 5,000 candles (500-candle warm-up and a 4,500-candle contiguous out-of-sample run). All four existing rules remained `not_validated`:

| Strategy | OOS trades | Net P/L (USD) | Profit factor | Win rate | Max drawdown |
|---|---:|---:|---:|---:|---:|
| `rsi_14_reentry` | 178 | -10.40 | 0.724 | 37.6% | 5.29% |
| `ema_rsi_pullback_atr` | 114 | -13.83 | 0.478 | 22.8% | 5.78% |
| `sma_10_30_atr` | 94 | -15.50 | 0.401 | 22.3% | 6.42% |
| `ema_8_21_atr` | 117 | -20.80 | 0.348 | 19.7% | 8.52% |

The stressed-cost results were also negative for every rule. The RSI re-entry rule was the least weak of the four, but it was not profitable and did not pass the stress gate.

### Research-only RSI parameter sensitivity

A separate offline sensitivity check used three adjacent 5,000-candle historical windows, each with a 500-candle warm-up and 4,500-candle out-of-sample segment. It retained the confirmed EURUSD cost profile, $250 allocation cap and 0.25% risk setting. This was exploratory research, not a production evaluation or an execution signal.

The existing RSI 30/70, 1.25 ATR stop / 1.5 ATR target rule lost in all three windows:

| Window | Net P/L | Profit factor | Stressed net P/L |
|---|---:|---:|---:|
| Latest | -$11.05 | 0.70 | -$22.62 |
| Previous | -$16.89 | 0.61 | -$26.50 |
| Earlier | -$23.78 | 0.45 | -$26.17 |

A stricter RSI 25-to-30 buy / 75-to-70 sell re-entry with a 1.25 ATR stop and 2.5 ATR target looked positive in the latest window (+$18.94, PF 2.81; stressed +$3.64, PF 1.34), but lost in the previous (-$3.04; stressed -$5.83) and earlier (-$7.05; stressed -$7.38) windows. It is therefore regime-dependent and must not be promoted or added to the execution candidate list.

**Decision:** keep all strategy-driven execution blocked. Do not loosen validation, increase risk, or select parameters from the latest window alone. The dashboard invokes one strategy per Edge Function request while retaining all three historical windows and both cost scenarios. A subsequent 546 resource-limit failure exposed an accidental `slice(-0)` bug that prepended all 500 warm-up bars when the local signal window was full. The `bounded-history-v2` evaluator corrects this to at most 250 contiguous bars, computes RSI over only the required 14 changes, reuses EMA previous/current calculations and shares identical price signals between normal and stressed runs. Existing results are tagged legacy in the dashboard and should be regenerated before comparison. Strategy thresholds, costs, position sizing and validation rules are unchanged. Next, test genuinely new entry logic across separate historical regimes before any strategy is considered for demo forward testing. The existing one-time diagnostic order path remains separate and unchanged.


## Automatic demo forward experiment

The separate `experimental_demo_enabled` setting arms the research hypothesis `experimental_trend_confirmation_v1` only when the saved preference is Automatic, the verified demo account currency is USD, and the existing broker connection is FBS-Demo. It is not a qualifying strategy evaluation and does not enable the validated strategy flag or live trading. The existing MT5 poll calls the same execution endpoint, lease and report path. No EA or VM update is required for the currently deployed adapter.

The hypothesis uses the most recent 64 contiguous, completed M5 candles, EMA12/36 separation and slope, ATR volatility, a recent pullback and a directional previous-candle break with a confirming body. Sessions are recorded in UTC; entries are excluded on weekends and from 21:00 to 23:59 UTC. These are initial research rules, not claimed optimal parameters. Only one assessment/queued order is possible per candle. No orders are manufactured to meet a trade quota.

The database recomputes the order from the latest verified demo quote. It retains per-trade risk, remaining daily loss, broker volume, stops, spread, margin, and the saved maximum open positions (effective only after a compatible hedging-terminal exposure snapshot; legacy or netting remains one). It reserves the EA's 10-point execution deviation plus estimated spread, additional exit slippage and commission. Orders that exceed the risk budget at minimum volume are blocked. Only service-role RPCs create or claim experiment orders; pausing blocks new leases, but does not retroactively cancel a leased or open position. An unresolved or ambiguous broker outcome blocks further experimental queueing.

The dashboard monitors completed-candle decisions and exact entry-order-ticket/position-identifier matched broker outcomes. It reports closed-trade net P/L, win rate, realised drawdown (USD), net costs and average adverse entry slippage over the latest 100 experimental orders. Exit category is inferred from exit price relative to recorded stop/target; it is not a broker-confirmed exit reason. Results should guide human-directed strategy changes, not autonomous risk increases or claims of profitability.

For multiple experimental positions, both queue and claim reserve aggregate risk from the live MT5 position snapshot. Total risk including the next position must fit the lesser of demo equity times risk-per-trade times effective position cap and remaining daily loss. Existing open risk uses the larger stop loss from entry or current executable price with an adverse exit reserve and configured costs; existing margin is deducted from demo equity. The EA repeats portfolio checks immediately before sending. Unknown/missing stops, outside positions, stale or post-fill-unconfirmed exposure, and pending orders prevent further entries. Risk estimates cannot guarantee stops will fill at their requested prices.

## Bounded adaptive demo exits

The engine compares the existing 1.9× ATR target against a fixed 1.6× ATR challenger, leaving entry rules, initial stop, risk capital, lot sizing and all position/risk gates unchanged. A deterministic per-candle assignment preserves a 60% randomized comparison stream (roughly 30% per arm); the remaining 40% follows the baseline or evidence-supported winner. Only fully closed, matched broker deals with positive estimated entry risk participate in the forward comparison; historical baseline results remain visible, separate from the comparative cohort. The policy favors one arm only with at least 20 comparable closed trades per arm and a net-R difference of at least 0.10 exceeding a conservative 1.96 standard-error threshold; otherwise it continues gathering evidence. It uses the recent 200 closed outcomes overall or by side where sufficient, and retains 30% of assignments to the other arm after a preference emerges. Only the fixed comparison stream informs the preference. This is a bounded heuristic, not proof of independent samples or guaranteed improvement; it does not automatically rewrite rules or increase risk.

Known excluded rollover gaps (missing slots exclusively 21:00 to 23:59 UTC, at most 3 hours) are handled using actual observed bars, not synthetic candles. The last four bars must be consecutive for entry confirmation, and any active-session gap blocks a signal.

## Bounded independent entry learning

The current v2 entry policy compares two directional arms separately for BUY and SELL: baseline breakout and an active challenger combining pullback reclaim with trend continuation. Continuation requires the same EMA trend and slope, a directional close beyond the previous high/low, body at least 45% of range, and a close within 1.5× ATR of the fast EMA; it does not require a new pullback. Volatility, session, completed candle and broker/risk guards still apply. Each reviewed setup identifies its subtype. A fixed 40% comparison stream (20% per arm) retains deliberate WAIT decisions and fixed comparison exits; the remaining 60% follows an evidence-supported arm or an available setup before preference. Prior v1 observations are retained in historical reviews and excluded from the v2 comparison. A qualifying candle can retry while fresh if capacity temporarily blocks it, but can queue at most once. All five slots remain subject to exposure, risk and margin checks.

Evidence uses paired, completed UTC days over the last 90 days, with no unresolved comparison opportunities on included days. Confirmed blocked/no-fill and intentional WAIT observations score zero actual P/L; unresolved or unverified outcomes are not assumed zero. Compare equal-weight daily net R per opportunity, with at least 20 closed comparison trades per arm, five paired days, advantage at least 0.05 R/opportunity exceeding a 1.96 standard-error heuristic, and positive mean for the preferred arm. BUY and SELL never pool evidence. Keep collecting fixed comparison observations after a preference; revert to the available setup when support disappears. This is a bounded forward-learning heuristic, not a guarantee or independent statistical proof, and it does not change position limits, stops, or risk settings.

## Adaptive initial stop-loss placement

The stop policy independently compares 1.0×, 1.25× (baseline), and 1.5× ATR initial stops by BUY/SELL. All assignments are new demo entry requests only; no stop of an open trade is modified. The existing atomic queue, claim and MT5 local guards recompute lot size, broker minimum geometry, transaction costs, per-trade and aggregate risk, and remaining margin. If the minimum lot is too large, the trade is skipped. Stop distances are requested values, and may be adjusted to broker minimums. No settings or risk-budget values are written by learning.

Entry comparison assignments retain both baseline stop and target. Of the remaining eligible signals, a separate fixed 45% stop comparison stream (15% per arm) uses baseline target; other signals continue existing exit learning. Exit comparison assignments keep baseline stops. Only noncomparison opportunities can combine evidence-supported stop and exit preferences. This reduces sample throughput in exchange for interpretable comparisons.

Use actual reconciled closed outcomes, stop-exit estimates and confirmed blocked/no-fill opportunities separately. Compare each stop challenger against baseline on complete UTC days within the same direction and entry arm, excluding unresolved comparison strata. Prefer a challenger only with >=20 closed comparison trades per arm, >=5 paired days, positive net R per settled opportunity, advantage >=0.05R exceeding a conservative 2.24 standard-error hurdle, and paired daily-path drawdown no greater than baseline. Both comparison arms continue after preference; baseline is used if evidence is insufficient. The heuristic does not establish guaranteed results, and execution slippage can exceed estimates.

## Demo entry quality and sampled movement

The queue reserves 5% of the available risk and margin budgets before lot rounding. Saved percentages and the position ceiling are unchanged. Further positions in the same direction require matched open trades at least ten minutes old and currently favorable executable prices. Entry requires body/range >= 50% and spread/ATR <= 40%. For a direction and session with at least 20 settled trades on at least five completed UTC close dates in the rolling 90 days, use 65% and 30% if mean daily net R plus 1.96 standard errors is below -0.05. This is a heuristic. Missing session evidence keeps standard filters.

While demo positions are reported open, EURUSD quotes are sampled by quote timestamp, with opportunistic cleanup after 91 days. Only quotes strictly inside the matched trade interval count. MFE and MAE include exit price and use bid for buys and ask for sells. Historical trades without samples show N/A. Sampling misses intratick movement and may miss short trades. The first heartbeat after opening can delay sampling. The dashboard shows the latest 25 closed trades.

Fixed comparison assignments remain unchanged. A learned tight stop needs at least ten same-side baseline stop comparison wins with ten samples each, fewer than 25% reaching 80% of stop distance adversely. A learned short target requires ten sampled baseline target comparison wins and ten losses, at least 20% of losses reaching 1.6/1.9 of target distance favorably. These checks use up to 500 recent same-side outcomes. Existing net return and drawdown requirements still apply. No open stop or target is edited.

## Session context and shadow research

New experimental entries require aligned M15 and H1 directions from the latest three completed UTC buckets per timeframe. All underlying M5 timestamps must be present. A candle range above twice ATR or a 12-bar directional efficiency below 0.20 blocks entry. Breakouts and continuation need a close at least 0.05 ATR beyond the preceding three-bar extreme and a rejection wick no longer than 30% of the candle. Three consecutive closed experiment losses block new entries for 30 minutes after the latest loss. Open broker orders and saved settings are unchanged.

Shadow results are read-only comparisons over the past 30 days. Each qualifying review with entry_feedback_v2 and a recorded direction uses the first full M5 bar after review and 12 contiguous bars. Assumed EURUSD bid OHLC, per-bar spread, current configured slippage per side, no commission or swap. Stops take precedence on ambiguous bars. Stops use 1.25 ATR and targets 1.9 ATR unless varied. The protect simulation raises the stop for the next bar to lock 25% of the favorable close once 60% of target is reached. It never sends a stop modification to MT5. Delay and confirmation start on bar two, confirmation requires a directional first bar. At least 30 paired observations across five UTC dates, positive average and a paired gain above 2.6 standard errors flag a review candidate only. Overlapping windows and historical replays are not independent validation. Results can change if cost assumptions change.

## December 31 demo protection revision

The queue uses consecutive closed experiment losses, capped at seven for counting. Starting from the latest loss, 3/5/7 losses pause new entries for 30/120/240 minutes. A setup and direction pause until 48 hours after their latest included close when 20 or more trades on at least five completed UTC dates over 30 days show daily mean net R plus 2.6 standard errors below -0.05. A supported confirmation simulation tightens spread/ATR to 30% and minimum body fraction to 65% for that direction. This is a conservative proxy for confirmation, not literal delayed execution. Other shadow variants remain research only.

Bridge 0.131 needs compilation and attachment on MT5. On a USD FBS-Demo hedging account it checks matching experiment tickets every timer cycle, including while entries are paused. At 60% of the entry-to-target distance it requests a tighter stop securing the larger of 25% of the current favorable move or the gain minus 35% of the original target distance. It keeps TP unchanged, checks broker restrictions and never loosens the stop. This supersedes earlier fixed-stop descriptions. The local trailing rule differs from the bar-close simulation. Slippage, sampling delays and rejected modifications can prevent protection. Broker outcomes after activation mix initial exit and trailing effects.
