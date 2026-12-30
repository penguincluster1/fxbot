# Supabase data model

## Security model

Supabase Auth identifies the dashboard user. User-facing tables are expected to be scoped by `user_id` and protected by their row-level security policies. The browser uses only the publishable/anonymous key. Privileged ingestion and execution use server-side secrets in Edge Functions.

The bridge ingest token authenticates the MT5 host to the Edge Functions. The service-role key must never be exposed in browser code, committed to Git, or placed in ordinary dashboard settings.

The execution RPCs `claim_fxbot_demo_order(uuid,text)` and `report_fxbot_demo_order(...)` are security-definer functions with a fixed search path. Execute permission is revoked from `public`, `anon` and `authenticated`, and granted to `service_role`.

## Main tables and roles

The table names below are taken from current application/function/migration references. For exact columns, constraints, indexes, triggers and RLS policies, use the ordered SQL migrations in `supabase/migrations/` as the authoritative schema.

| Table | Responsibility |
|---|---|
| `bot_settings` | Per-user operating mode, environment, legacy allocation fields, risk limits, max positions and execution arming/live flags. |
| `broker_connections` | FBS MT5 account identity, server/environment/currency, terminal status, heartbeat and broker account metrics. |
| `equity_snapshots` | Time series of broker equity used for daily loss baseline and monitoring. |
| `market_symbol_snapshots` | Latest bid/ask, spread, symbol contract specifications, margin/trade mode and swap metadata. |
| `market_candles` | Historical/completed OHLC M5 bars, tick volume and spread. |
| `market_candle_coverage` | Coverage/readiness view used by the dashboard. |
| `backtest_cost_profiles` | Per-symbol commission, slippage, swap and confirmed broker specification assumptions. |
| `strategy_evaluations` | Saved strategy research result, sample size, tested range, metrics and validation status. |
| `trade_signals` | Strategy signal details, side, prices, risk, rationale, approval/status and expiry. |
| `trade_orders` | Requested order, idempotency key, execution status, broker ticket, lease and execution result. |
| `trade_positions` | Broker-reported/open position representation created after a reported fill. |
| `trade_execution_observations` | Execution observations/diagnostic records from the broker path. |
| `trade_deals` | Passive broker deal-history records ingested from MT5. |

Some schema elements are views or functions rather than base tables; verify the migrations before writing SQL against them.

## Diagnostic order metadata

`trade_orders.order_purpose` distinguishes `strategy` (the default for existing and strategy-generated orders) from `diagnostic` (one-time operator-confirmed demo execution checks). The diagnostic signal uses strategy key `manual_demo_diagnostic`; it is not counted as a validated strategy.

The `create_fxbot_demo_diagnostic_order(uuid,text,numeric,numeric)` function creates the signal and order atomically after validating the signed-in user's FBS-Demo account, settings, daily equity baseline, active-order/position limits, fresh EURUSD quote, spread, broker stop distance, volume step, risk budget and margin cap. It is executable only by `service_role`. The `demo-diagnostic-order` Edge Function validates the user's JWT and calls it server-side.

## Execution lease fields

Migration `202612180001_demo_execution_command_leases.sql` adds these fields to `trade_orders`:

- `claim_token`: per-claim UUID used to authenticate a result.
- `claim_expires_at`: short lease deadline (20 seconds at claim time).
- `claim_account_login`: exact MT5 login the command is assigned to.
- `execution_attempts`: claim attempt count.
- `execution_result`: structured broker acknowledgement/fill metadata.

The status constraint includes `queued`, `claimed`, `submitted`, `filled`, `partially_filled`, `rejected`, `cancelled` and `failed`.

## Execution RPCs

### `claim_fxbot_demo_order(p_user_id, p_account_login)`

Returns one eligible order as JSON or null. It checks mode/arming, demo identity, account login, current heartbeat, USD currency, equity, daily loss, open positions, approved signal, eligible strategy evaluation, fresh quote, spread, symbol specifications, SL/TP geometry, volume, risk and margin. It leases the order using `FOR UPDATE SKIP LOCKED`.

Expired claims are marked failed and require manual reconciliation. They are not automatically returned to the queue because the broker may have accepted the request before a connection failure.

### `report_fxbot_demo_order(...)`

Accepts only the recognized execution result statuses and requires a matching unexpired claim token and account login. On fill/partial fill it inserts a `trade_positions` row with conflict protection, updates the order and marks the signal executed. On reject/failure it stores an error.

## Migration discipline

- Add schema changes as new ordered SQL migration files.
- Keep RLS and grants explicit; never solve an access issue by exposing service-role credentials.
- Keep dashboard, Edge Function, SQL RPC and EA contracts aligned in one implementation change.
- Document any new columns/statuses/RPCs here and add tests for security, idempotency and state transitions.
- Do not modify production schema manually without a corresponding migration in the repository.


## Broker deal observations and closed-trade reconciliation

`trade_execution_observations` stores passive MT5 deal-history facts, including deal ticket, order ticket, entry/exit type, volume, price, profit, commission, swap, fee, account currency and broker deal time. It is not itself the dashboard's closed-trade ledger.

MT5 may assign a different order ticket to the closing deal than to the opening deal (for example, a stop-loss exit). Reconciliation must use MT5 `DEAL_POSITION_ID` (persisted as a dedicated position identifier) to group entry and exit deals. Net realised result is the sum of profit, commission, swap and fee across the position's deals. Reconciliation must be idempotent by broker/account/deal ticket and must never fabricate a close from account balance changes alone.


## Position identifier and performance view

Migration `202612240001_trade_performance_reconciliation.sql` adds nullable `position_identifier` to `trade_execution_observations`, indexes it, and creates `fxbot_trade_performance` with `security_invoker=true`. The view groups deals by user/account/position identifier and computes weighted entry/exit prices and net realised P/L (profit + commission + swap + fee). RLS on the source observations table continues to scope authenticated reads by `user_id`.

A null position identifier means the observation predates the updated EA payload; do not infer the association from order tickets. The EA resends recent deal history and the telemetry upsert fills the identifier on subsequent batches. Partial exits and INOUT reversals have explicit non-closed/review statuses.


## Experimental demo forward trading

- `bot_settings.experimental_demo_enabled`: explicit, default-off separate arming switch.
- `fxbot_experiment_reviews`: one assessment per user/completed M5 candle; own-row read access via RLS, service-role writes only.
- `trade_orders.order_purpose='experiment'` and `trade_signals.strategy_key='experimental_trend_confirmation_v1'`: separate experimental orders and provenance.
- `create_fxbot_experiment_order`: service-role-only atomic queue RPC; existing `claim_fxbot_demo_order` locks/rechecks the arming switch and all safety gates before issuing the backward-compatible EA command payload.
- `fxbot_experiment_performance`: security-invoker view scoped by existing RLS; reconciles the exact reported entry order ticket and broker login to a position identifier and broker-reported deals. Includes realised costs and adverse entry slippage; exit classification is estimated.

Migration `202612290001_configurable_demo_position_capacity.sql` adds service-ingested execution protocol, account hedging capability, exposure validity/timestamp, aggregate open stop risk/volume, account margin and pending-order count to `broker_connections`. Only authenticated owner reads are permitted. Legacy heartbeats clear v2 exposure. Service-role-only `fxbot_experiment_capacity` is called by the queue and claim validators and limits new orders to the saved cap for a verified hedging account, otherwise one for legacy/netting with valid exposure. The lease includes the effective cap and remaining portfolio budgets for local revalidation.

## Adaptive demo learning

Migration `202612290002_demo_exit_feedback.sql` adds security-invoker, owner-scoped read-only views `fxbot_learning_observations` and `fxbot_learning_summary`. Each matched fully closed experimental order contributes net broker P/L and net R using its recorded estimated sizing risk. Summary aggregates the latest 200 observations overall and by side, separating historical baseline from contemporaneous forward comparison. Each new eligible candle records its learning policy, selected exit arm, evidence and phase in the existing review features. No service credentials, live activation or risk-setting mutations are introduced.

Migration `202612300001_demo_entry_feedback.sql` adds three security-invoker read-only views: `fxbot_entry_learning_observations` (one per assigned opportunity from the existing review and reconciled performance views), `fxbot_entry_learning_summary` (recent 90-day BUY/SELL/arm counts and results), and `fxbot_entry_learning_evidence` (paired complete-day comparison statistics). No new writes or order RPCs are required. Entry assignment, both candidate flags, side, phase and comparison membership are recorded in existing review features; existing closed historical trades are available in the exit ledger, not misrepresented as randomized entry observations.

Migration `202612300002_demo_stop_feedback.sql` adds read-only, owner-scoped security-invoker views `fxbot_stop_learning_observations`, `fxbot_stop_learning_summary` and `fxbot_stop_learning_evidence`. Each assigned initial stop request records its arm, ATR multiplier, requested point distance and comparison phase in the existing candle-review features. The views reconcile actual broker outcomes and actual stop geometry, separately display blocked/unresolved and inferred stop exits, and compute paired-day evidence and drawdown. No order RPC, settings table or bridge payload changes.
