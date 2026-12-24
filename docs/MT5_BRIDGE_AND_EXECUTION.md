# MT5 bridge and demo execution

## Scope

The current adapter consists of:

- `mt5/FXBotBridge.mq5` — MT5 Expert Advisor, telemetry producer and guarded demo order submitter.
- `server/bridge.py` — loopback-only HTTP receiver/proxy.
- `server/fxbot-bridge.service` — systemd unit.
- `supabase/functions/mt5-telemetry` — telemetry ingestion.
- `supabase/functions/mt5-execution` — command generation, polling and result handling.
- `claim_fxbot_demo_order` and `report_fxbot_demo_order` — SQL lease/report functions.

This is one execution path. Do not add a parallel order queue or second MT5 adapter for diagnostics.

## Demo account restriction

The EA's `IsExpectedDemo()` requires both:

- MT5 account trade mode = demo.
- MT5 server name = `FBS-Demo`.

The Python bridge independently rejects non-demo or wrong-server heartbeat, command polls and execution results. The backend also checks the stored FBS/MT5 demo connection and exact account login. The current SQL claim function requires USD account/allocation currency and `live_trading_enabled=false`.

## EA telemetry schedule

The EA timer runs every five seconds. Its inputs include:

| Input | Default | Purpose |
|---|---:|---|
| `BridgeBaseUrl` | `http://127.0.0.1:8788` | Local bridge address |
| `HeartbeatSeconds` | 15 | Heartbeat input (the timer invokes heartbeat on each timer cycle in current source) |
| `MarketSeconds` | 5 | Market snapshot cadence |
| `MaxSymbolsPerBatch` | 12 | Maximum symbols per market batch |
| `CandleBatchSeconds` | 15 | Candle update cadence |
| `ExecutionPollSeconds` | 5 | Execution command poll cadence |

The EA collects account heartbeat, symbol quotes/specifications, completed M5 candles, and passive deal-history batches. EURUSD M5 history is backfilled in batches of up to 24 completed bars; the currently forming candle is excluded. Market snapshots include bid/ask, spread, tick/point values, volume limits, stop level, trade mode, margin and swap details.

## Local bridge

The Python server binds to `127.0.0.1` (default port 8788). It exposes:

| Method/path | Purpose |
|---|---|
| `GET /health` | Local process health |
| `GET /mt5/status` | Last heartbeat plus local freshness calculation |
| `GET /mt5/commands` | Poll execution service for a command after verifying recent FBS-Demo heartbeat |
| `POST /mt5/heartbeat` | Accept and persist FBS-Demo heartbeat |
| `POST /mt5/market` | Validate and queue market telemetry for forwarding |
| `POST /mt5/candles` | Validate and queue candle telemetry |
| `POST /mt5/deals` | Validate and queue deal-history telemetry |
| `POST /mt5/execution-result` | Validate account/claim result identity and forward it |

The status file defaults to `/home/fxbot/data/mt5-status.json`. The service runs as the restricted `fxbot` user, restarts on failure, and is configured with a read-only system area and a writable data directory.

## MT5 installation/configuration checklist

1. Install/open MT5 on the designated host and sign in to the FBS demo account on server `FBS-Demo`.
2. Compile `mt5/FXBotBridge.mq5` in MetaEditor. Confirm there are no compiler errors; the source file alone does not prove the EA binary is current.
3. Attach the EA to a chart and enable Algo Trading for the demo terminal.
4. In MT5 Expert Advisors settings, allow WebRequest to `http://127.0.0.1:8788`.
5. Ensure the Python bridge service is installed and active, with its environment file containing the telemetry/execution URLs and ingest token. Keep secrets outside the repository and outside browser storage.
6. Verify `http://127.0.0.1:8788/health` locally, then `/mt5/status` shows a fresh connected heartbeat.
7. Confirm Supabase receives broker connection, market snapshots and candles before relying on strategy review.

Do not expose port 8788 publicly. The bridge is designed for loopback access from MT5 on the same host.

## Execution lifecycle

The Edge Function only generates a strategy-driven demo order when all its preconditions pass. It checks automatic mode and the arming flag, FBS-Demo identity, heartbeat, account currency, equity, daily equity baseline/loss, open positions, active orders, quote age, spread, symbol trade mode/specifications, completed M5 data and a recent qualifying strategy evaluation. The current function scans the implemented candidate strategies and uses the risk budget to size the order.

The SQL claim function independently checks:

- automatic mode, demo environment and `auto_trading_enabled=true`;
- `live_trading_enabled=false`;
- FBS MT5, FBS-Demo, exact account login, connected terminal and heartbeat younger than 45 seconds;
- USD account/allocation currency and positive equity;
- daily loss and max-position gates;
- approved, unexpired signal and queued EURUSD market order;
- complete, recent strategy evaluation with at least 30 sample trades and `eligible_for_demo_forward_test`;
- positive out-of-sample net profit, profit factor above 1 and drawdown below 20%;
- fresh quote (under five seconds), full trade mode, spread no more than 20 points, valid symbol specs, volume limits/step, SL/TP geometry, risk budget and margin cap.

A successful claim receives a 20-second lease and claim token. Expired claims are marked failed for manual reconciliation; they are not silently requeued because broker acceptance may be uncertain.

The EA then performs local checks before using `CTrade`. These include account/server identity, command validity/expiry, supported symbol/order type, account/terminal trade permission, no conflicting position/order, fresh quote, spread, lot constraints, stop/target and broker stop distance, risk budget and available margin. The EA reports submitted/filled/partial/rejected/failed outcomes with broker ticket and fill information when available.

## Status meanings

- `queued`: persisted in FXBot, not yet claimed by MT5.
- `claimed`: leased to a specific account login; not proof of broker acceptance.
- `submitted`: broker acknowledged a request/ticket; reconcile to deals/positions.
- `filled` / `partially_filled`: fill details reported and position record inserted idempotently.
- `rejected`: broker/local guard rejected the command.
- `failed`: transport, lease or execution failure; reconcile broker state before retrying.
- `cancelled`: no longer eligible for execution.

## One-time manual diagnostic orders

A one-time diagnostic order is now supported through the dashboard and uses the **same** execution path as strategy orders:

1. The signed-in dashboard calls the authenticated `demo-diagnostic-order` Edge Function.
2. The function validates the user's Supabase session, then calls the service-role-only `create_fxbot_demo_diagnostic_order` SQL function.
3. SQL creates an approved `manual_demo_diagnostic` signal and a `trade_orders` row marked `order_purpose='diagnostic'`. It calculates volume from the configured allocation/risk budget and broker contract specifications.
4. The existing `mt5-execution` poller calls the same `claim_fxbot_demo_order` lease function. The diagnostic branch skips only the strategy-evaluation eligibility join; it still requires the approved diagnostic signal and every account, heartbeat, quote, daily-loss, position, spread, symbol-specification, SL/TP, risk and margin check.
5. The existing EA validates the command and uses the same `CTrade` submission and result-reporting code.

The diagnostic RPC is not executable by `anon` or `authenticated`; only the server-side `service_role` can call it. The Edge Function verifies the signed-in user's JWT and supplies that user's ID. This avoids granting browser clients direct insert/update access to trading tables. It also requires the authenticated user ID to match the configured `FXBOT_USER_ID` used by the MT5 execution service, so a different signed-in account cannot enqueue an order that the bridge will never poll.

The dashboard confirmation is an explicit order request, not a guaranteed fill. The EA polls approximately every five seconds. If the queue remains unresolved, the dashboard blocks a second order. If a lease expires, reconcile MT5 positions/deals before retrying.

The diagnostic order is limited to EURUSD, FBS-Demo, USD account/allocation, one outstanding order, and stop/target distances within the server-validated bounds. It does not enable automatic strategy trading and does not weaken the strategy validation gate.

## Remaining limitations

- No arbitrary multi-symbol or pending-order diagnostic interface.
- No live trading path.
- Broker execution still depends on the EA being compiled, attached, online and allowed to make loopback WebRequests.
- Strategy-driven orders remain blocked when no strategy evaluation is marked `eligible_for_demo_forward_test`.

The current SQL claim path requires a strategy evaluation marked `eligible_for_demo_forward_test`. If every evaluation is `not_validated`, strategy-driven orders will not be claimed. The separate `auto_trading_enabled` flag must also be true. A saved Automatic mode preference alone cannot create a trade.

A manual demo diagnostic order flow is **not documented as available** because no such operator-facing flow has been verified in the current dashboard. Any future diagnostic mode must be explicitly designed into the existing order schema and keep the same demo identity, risk, stop-loss, margin, lease and reporting protections.
