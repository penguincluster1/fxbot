# System architecture

## At a glance

FXBot is a single repository and one connected system. Do not introduce a parallel execution service, second order database, or replacement dashboard for work that belongs in the existing components.

```mermaid
flowchart TD
  U[Operator] --> UI[Static dashboard<br/>public/]
  UI -->|Supabase Auth + client queries| SB[(Supabase Auth / Postgres)]
  UI -->|invoke| SR[strategy-review]
  UI -->|invoke| BT[backtest-evaluate]
  SR --> SB
  BT --> SB
  EA[MT5 Expert Advisor<br/>FBS-Demo terminal] <-->|HTTP localhost| PY[Python bridge<br/>127.0.0.1:8788]
  PY -->|authenticated HTTPS| TEL[mt5-telemetry]
  PY -->|poll / report| EX[mt5-execution]
  TEL --> SB
  EX --> SB
  EX -->|claim/report RPC| DB[Postgres functions]
  DB --> SB
  EX -->|command response| PY
  PY -->|localhost response| EA
  EA -->|CTrade on demo terminal| FBS[FBS-Demo]
```

## Components and responsibilities

### 1. Browser dashboard — `public/`

- `index.html` contains the dashboard structure and labels.
- `styles.css` supplies responsive presentation.
- `app.js` uses the Supabase JavaScript client for authentication, user settings, market data, cost profiles, strategy reviews and saved evaluation results.
- `scripts/build.mjs` copies `public/` into `dist/`. This is a static site; the repository does not currently use the proposed Next.js application described in the original README.

The browser uses a Supabase publishable/anonymous key. Service-role credentials and broker passwords must never be placed in browser code.

### 2. Supabase

Supabase provides authentication, Postgres storage, access policies and Edge Functions. The main functions are:

- `mt5-telemetry`: authenticates the bridge ingest token and writes broker telemetry, symbol snapshots, M5 candles and deal-history data.
- `strategy-review`: evaluates the latest completed EURUSD M5 bars against the research rules and returns candidate/no-trigger/filter results. It does not create orders.
- `backtest-evaluate`: runs offline walk-forward research, records strategy evaluations and does not place orders.
- `mt5-execution`: authenticates the bridge, may create a demo order from a qualifying strategy candidate, and serves/report commands through the database lease/report functions.
- `demo-diagnostic-order`: authenticates a signed-in dashboard user and creates a one-time, risk-sized diagnostic order through the service-role-only SQL function.

The service-role key is used only by server-side functions. Execution RPC functions are revoked from public/anonymous/authenticated roles and granted to `service_role`.

### 3. MT5 host

The MT5 terminal runs the MQL5 Expert Advisor. The EA sends telemetry to the Python bridge over loopback HTTP. The Python process binds to `127.0.0.1`, writes a local heartbeat status file, forwards telemetry, and proxies execution polling/results to the Supabase execution function.

The Python bridge is **not** a second trading engine. Its documented role is transport, local account verification and telemetry forwarding. Broker order placement is performed by the EA through MQL5 `CTrade`.

### 4. Broker

The current execution adapter is deliberately restricted to an FBS demo account on server `FBS-Demo`. The EA checks the actual terminal account type/server before telemetry and execution. Backend gates independently check the saved broker connection identity.

## Main data flows

### Telemetry

1. EA checks the connected terminal/account.
2. EA posts heartbeat, market snapshots, completed M5 candles and deal-history batches to the local bridge.
3. Bridge validates demo identity and payload shape.
4. Bridge forwards telemetry with a server-side ingest token.
5. `mt5-telemetry` validates the token and writes to Supabase.
6. Dashboard reads the latest broker and market records.

### Research

1. Dashboard invokes `strategy-review` or `backtest-evaluate` using the signed-in user's session.
2. The function validates the session and reads the user's broker/settings/data.
3. Results are displayed and persisted as evaluation records.
4. Neither research function submits an MT5 order.

### Demo execution

1. Execution function checks automatic-mode arming, account identity, current telemetry, daily loss, open positions, market data, strategy evaluation and signal conditions.
2. A qualifying signal and queued order are written to the existing `trade_signals` and `trade_orders` tables.
3. EA polls through the local bridge. The SQL claim function rechecks execution gates and leases one order to the exact account login.
4. EA validates the command locally and submits through `CTrade` only on FBS-Demo.
5. EA reports the broker result through the bridge. The SQL report function validates the lease token and updates the order/position records.
6. Passive deal-history telemetry provides a second source for later reconciliation.

A queued order is not a fill. A submitted status is not proof that the position remains open. Use broker state and subsequent telemetry to reconcile.

## Explicit non-features / boundaries

- No live trading path is supported by the current implementation.
- No guaranteed trade frequency, profitability or returns.
- No chart-reading requirement is imposed on the operator; the dashboard presents structured market and strategy summaries.
- No separate standalone test executor should be added. New demo diagnostics must reuse the existing tables, Edge Function, claim/report RPCs and EA.
- The current strategy universe and research pipeline are narrower than the telemetry symbol universe: EURUSD M5 is the implemented research/execution focus.
