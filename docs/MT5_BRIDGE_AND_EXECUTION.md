# MT5 bridge and demo execution

## Scope

The current adapter consists of:

- `mt5/FXBotBridge.mq5`: MT5 Expert Advisor, telemetry producer and guarded demo order submitter.
- `server/bridge.py`: loopback-only HTTP receiver/proxy.
- `server/fxbot-bridge.service`: systemd unit.
- `supabase/functions/mt5-telemetry`: telemetry ingestion.
- `supabase/functions/mt5-execution`: command generation, polling and result handling.
- `claim_fxbot_demo_order` and `report_fxbot_demo_order`: SQL lease/report functions.

This is one execution path. Do not add a parallel order queue or second MT5 adapter for diagnostics.

## Demo account restriction

The EA's `IsExpectedDemo()` requires both:

- MT5 account trade mode = demo.
- MT5 server name = `FBS-Demo`.

The Python bridge independently rejects non-demo or wrong-server heartbeat, command polls and execution results. The backend also checks the stored FBS/MT5 demo connection and exact account login. The current SQL claim function requires USD demo account currency and `live_trading_enabled=false`.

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
- USD demo account currency and positive equity;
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

The diagnostic order is limited to EURUSD, FBS-Demo, USD demo account, one outstanding order, and stop/target distances within the server-validated bounds. It does not enable automatic strategy trading and does not weaken the strategy validation gate.

## Remaining limitations

- No arbitrary multi-symbol or pending-order diagnostic interface.
- No live trading path.
- Broker execution still depends on the EA being compiled, attached, online and allowed to make loopback WebRequests.
- Strategy-driven orders remain blocked when no strategy evaluation is marked `eligible_for_demo_forward_test`.


## Verified demo execution record: 2026-12-24

The first confirmed diagnostic execution on the connected FBS-Demo account completed end-to-end:

| Field | Observed value |
|---|---|
| Symbol / direction / size | EURUSD BUY / 0.01 lot |
| Entry order ticket | 2233843990 |
| Entry deal ticket | 1983707498 |
| Entry price | 1.07081 |
| Exit deal ticket | 1983713731 |
| Exit order ticket | 2233850722 |
| Exit type | OUT (stop-loss exit) |
| Exit price | 1.07032 |
| Broker-reported deal profit | -$0.49 USD |
| Exit time | 2026-12-24 20:33:26 UTC |
| Latest account heartbeat | 0 open positions; balance/equity $19,999.51 |

The entry and exit order tickets differ because the closing stop-loss order generated a separate order ticket. The deal-history records are the broker evidence for the realised result; the account balance movement agrees with the -$0.49 deal profit. No additional commission, swap or fee was reported for these two deals.

### Deal-history reconciliation limitation

The EA already sends passive MT5 deal history every 60 seconds to `/mt5/deals`. The telemetry Edge Function stores these rows in `trade_execution_observations`. This is currently an observation ledger, not a realised-trade reporting pipeline: the payload does not include MT5 `DEAL_POSITION_ID`, the exit order ticket differs from the entry order ticket, and the dashboard does not yet present a reconciled closed-trade/performance view.

Do not infer a closed trade by matching the entry order ticket to the exit order ticket. The next implementation should include the MT5 position identifier on every deal, persist it with a migration, reconcile entry and exit deals idempotently, update the matching `trade_positions` row to closed, and expose realised net P/L (profit + commission + swap + fee) in the existing dashboard. Preserve the existing FBS-Demo-only path and all execution safeguards.

The one-time diagnostic flow described above is supported and uses the existing execution path. It does not arm strategy trading.


## Position-based closed-trade reconciliation (2026-12-24)

The EA deal batch now includes MT5 `DEAL_POSITION_ID` as the string field `position_identifier`. The telemetry Edge Function accepts this optional field for backward compatibility and stores it in `trade_execution_observations.position_identifier`. The field is a string over the wire to avoid JavaScript numeric precision loss.

The `fxbot_trade_performance` view groups deal observations by user, FBS-Demo account and position identifier. It reports volume-weighted entry/exit prices, entry/exit volumes, and net realised P/L as the sum of profit, commission, swap and fee. The view uses `security_invoker=true`, and authenticated access remains constrained by the underlying observations table's RLS policy.

Important reconciliation behaviour:
- Existing observations with a null position identifier are not guessed or matched by order ticket.
- The EA resends recent history batches; after the updated EA is compiled and attached, upserts refresh those historical rows with their position identifiers.
- Partial exits remain open until total exit volume reaches entry volume.
- INOUT reversals are marked `review_required` rather than being misreported as ordinary closed trades.
- This is a demo performance ledger; it does not arm strategy execution.

The updated source is `mt5/FXBotBridge.mq5`. It must be compiled in MetaEditor and the resulting EA attached/reloaded in the FBS-Demo MT5 terminal. Updating the repository source does not update an already compiled EA binary in the terminal.


## Experimental orders

When explicitly armed, the existing MT5 execution polling endpoint evaluates a separate EURUSD M5 research strategy and queues orders with purpose `experiment`. The existing broker identity, lease, local EA stop-loss/target, deviation, margin and permission checks remain in place. The experimental queue is idempotent by candle and does not set the validated strategy arming flag. It permits additional positions up to the saved dashboard limit only with fresh v2 exposure telemetry, a hedging account, no unresolved/pending order, and verified stop-risk and margin capacity. Old EA versions and netting accounts remain single-position. A pause or signal expiry cancels unclaimed experimental orders. An expired or ambiguous claim must be reconciled, not retried. The extended command payload is backward compatible. To enable multiple positions, compile FXBotBridge v0.120 in MetaEditor and reattach only one EA to the existing chart; the Python bridge already forwards heartbeat fields unchanged, and needs no restart. The dashboard reports readiness once the new EA sends verified exposure. Manual diagnostics and validated strategies remain single-position.

## v0.130 live candle repair

Every candle cycle uploads the latest 24 completed EURUSD bars before older backfill, then rotates through up to 96 older recent bars in bounded batches, repairing temporary transport gaps by idempotent upsert. Older backfill uses a broker-time anchor instead of a moving shift. Broker clock offset is rounded to a plausible quarter-hour within 90 seconds; unreliable offsets pause ingestion. As with earlier versions, old historical timestamps across broker DST changes may require separate reconciliation; no bar is synthesized. Compile and reattach v0.130 in the existing terminal. The execution protocol and local Python bridge are unchanged.

## EA 0.132 reporting

The EA reports its own version and terminal readiness on the existing demo heartbeat. A legacy heartbeat clears these fields. Up to 24 recent attempts are retransmitted for 120 seconds from memory and deduplicated per account, ticket and UTC second. Terminal restarts, bursts or extended outages can cause gaps. A verified change requires a successful request, MT5 retcode 10009 and immediate readback of the requested stop from the same position. Missing or mismatched readback remains unconfirmed. Successive verified tighter stops for one ticket demonstrate trailing. The dashboard shows the last 20 attempts. Readiness alone does not prove execution.
