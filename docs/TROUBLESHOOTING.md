# Troubleshooting

Use read-only diagnostics first. Do not clear queues, requeue orders, loosen eligibility gates or enable execution as a diagnostic shortcut.

| Symptom | Likely cause | Safe checks |
|---|---|---|
| Dashboard says not connected | EA not running, terminal disconnected, bridge unavailable, or heartbeat older than 45 seconds | Check MT5 Experts/Journal, systemd status/logs and local `/mt5/status`. |
| Local `/health` works but no Supabase data | Bridge environment/token/URL incorrect, Edge Function secret mismatch, or telemetry validation failure | Inspect bridge journal and Supabase function logs; confirm token names/URLs without printing secret values. |
| Market data missing | EA symbol selection/quotes/specifications unavailable, WebRequest blocked, or telemetry rejected | Check EA market diagnostics in heartbeat, MT5 WebRequest allowlist and `mt5-telemetry` logs. |
| Candle history too short | EA backfill incomplete, broker terminal has limited history, or candle ingestion failed | Confirm EURUSD M5 history is downloaded in MT5; inspect candle rows/coverage and bridge logs. |
| Strategy review is filtered | Quote stale, spread over 2 pips, non-full trade mode, invalid bid/ask or fewer than 36 completed bars | Check latest market snapshot and candle coverage; wait for fresh valid data. |
| No strategy trigger | Current completed candle did not meet the fixed rule | This is a normal research result; it is not a bridge failure. |
| Backtest locked | Fewer than 15,000 completed M5 bars or cost profile not confirmed | Check EURUSD coverage and all cost inputs/confirmation. |
| Backtest 546 / WORKER_RESOURCE_LIMIT | Hosted Edge Function resource budget exceeded | Check `backtest-evaluate` logs. Select only the failed strategy and retry after the corrected evaluator is deployed. Compare last-saved timestamps, run IDs and evaluator versions; retain old rows as history, not new results. |
| Strategy not validated | Out-of-sample metrics or stress-cost gate failed, or trade sample is insufficient | Inspect saved evaluation metrics and diagnostic folds. Do not lower the validation threshold just to allow trades. |
| Automatic mode saved but no order | `auto_trading_enabled` is false, no eligible evaluation, no current signal, or a broker/risk/market gate failed | Inspect settings, evaluations, current signals/orders and execution-function logs. Automatic preference alone does not arm execution. |
| Order queued but not claimed | SQL claim gates failed or the EA is not polling | Check heartbeat age, exact login/server, quote freshness, spread, open positions, signal expiry and evaluation eligibility. |
| Claim expired / order failed | EA did not report within lease, network interruption, or broker outcome uncertain | Reconcile MT5 positions and deal history before any retry. Do not auto-requeue. |
| Order rejected | EA local safety check or broker rejected the request | Read the exact rejection reason, broker retcode and Experts log; verify stop level, volume step, spread, margin and trade permissions. |
| Filled order absent from current position list | Position may have closed quickly, partial fill, reporting issue, or stale telemetry | Compare broker History/Deals, order ticket and Supabase deal/position records. |

## Evidence to collect for an execution incident

Capture timestamps and redacted identifiers for:

1. Latest `/mt5/status` output (do not share account passwords/tokens).
2. MT5 Experts and Journal lines around the event.
3. Bridge journal lines for the matching poll/result.
4. Edge Function logs for `mt5-execution`.
5. Relevant `trade_orders`, `trade_signals`, `trade_positions`, `trade_deals` and execution-observation rows.
6. Broker History/Deals and current positions to establish whether the broker accepted or filled the request.

Do not post account login numbers, access tokens, passwords or service-role keys in public issues.


| Closed trade missing from dashboard / position stays open in FXBot | Deal history is ingested only as passive observations; entry and exit order tickets may differ and position ID is not yet persisted/reconciled | Check `trade_execution_observations` for entry and exit deals, compare broker History, and use MT5 position identifier for reconciliation. Do not mark a position closed by guessing from a balance change. |
