# Risk controls and strategy research

## Risk model

The current account configuration and broker state are separate:

- Configured allocation: an operator-defined cap.
- Broker balance/equity/free margin: values reported by the FBS MT5 terminal.
- Account currency: must match the allocation currency for the current risk/execution path; current execution SQL specifically requires USD.

For a trade candidate, the risk engine uses the lesser of broker equity and configured allocation as risk capital. The per-trade cash budget is:

`risk budget = risk capital × risk_per_trade_pct / 100`

The stop-loss exposure estimate is based on stop distance, tick size, tick value and volume. Volume is rounded down to the broker's volume step. If the minimum allowed lot exceeds the budget, the candidate is rejected; risk is not increased to force a minimum-lot trade.

Margin must fit both available free margin and the configured allocation cap. The daily loss lockout compares the current equity against the day's baseline and configured percentage. Open-position limits are checked before an order can be claimed.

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

The backtest function uses completed M5 OHLC bars, next-bar entries, broker spread, configured slippage, commission and swap assumptions. It uses a 500-candle training warm-up and evaluates one contiguous out-of-sample simulation after warm-up. Diagnostic 100-candle fold slices are reported, but equity/trades are not reset at fold boundaries. The current evaluation uses up to 5,000 recent candles.

The stress scenario adds 0.5 pip to historical spread and 2 points per side of slippage. The current validation gate requires at least 30 out-of-sample trades, positive net profit, profit factor above 1, drawdown within the configured limit, and the stress scenario to pass. The evaluator records `eligible_for_demo_forward_test` or `not_validated`; it does not rank strategies automatically or place orders.

Cost assumptions are not facts about future fills. Commission, swap and slippage must be checked against current broker terms and measured execution data where possible.

## Known research limitations

- A backtest is a model of historical data, not a guarantee of future results.
- Strategy rules are fixed; the current evaluator is not an optimizer.
- The available instrument/research scope is narrower than the telemetry symbol list.
- The current SQL claim gate requires a qualifying evaluation. It must not be weakened simply to produce more trades.
- A losing or non-validated strategy should remain blocked from automatic strategy execution. Demo execution diagnostics should test the adapter separately through a specifically approved, audited path that preserves risk and broker checks.
