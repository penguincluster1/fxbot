# FXBot

FXBot is a demo-first, risk-controlled MetaTrader 5 research and execution system with a static web dashboard, Supabase backend and an MT5-hosted Expert Advisor.

**Current implementation and operating instructions:** see the [documentation index](docs/README.md).

## Current architecture

- **Dashboard:** static HTML/CSS/JavaScript in `public/`, built by `scripts/build.mjs` into `dist/`.
- **Hosting:** GitHub Actions builds/tests and can deploy the static dashboard to Cloudflare Workers.
- **Backend:** Supabase Auth, Postgres, SQL migrations and Edge Functions.
- **MT5 adapter:** `mt5/FXBotBridge.mq5` runs in the FBS MT5 terminal.
- **Local transport:** `server/bridge.py` receives MT5 requests on loopback and forwards telemetry / execution requests to Supabase.
- **Research:** EURUSD M5 strategy review and offline walk-forward backtesting.
- **Execution:** guarded demo command polling and reporting through the existing Edge Function, SQL lease/report functions and EA `CTrade` path. A one-time, operator-confirmed EURUSD diagnostic order is available through the authenticated dashboard flow; it reuses that same path and does not arm automatic strategy trading.

This repository is not the originally proposed Next.js application. The current dashboard is a static site.

## Safety and execution status

- The supported broker execution environment is FBS MT5 demo on server `FBS-Demo`.
- Live trading is forbidden by the current execution path and must remain disabled.
- The configured allocation is a risk/margin cap, separate from the broker's actual balance/equity.
- Risk sizing must respect broker minimum volume, volume step, stop-loss distance, daily loss, maximum positions and margin limits.
- If the minimum lot exceeds the risk budget, skip the candidate; never increase risk to force a trade.
- No martingale, grid, averaging down or loss-recovery sizing.
- A saved `automatic` mode preference does not arm order execution. The separate arming flag and server/EA safety gates must also pass.
- A strategy-review candidate or backtest result does not itself place an order.
- An expired execution lease requires broker reconciliation; it must not be blindly requeued.

The existence of an execution path does not mean an order has been placed or that automatic trading is currently armed. Check current settings, strategy eligibility, broker heartbeat, logs and order records before drawing conclusions.

## Research scope

The current strategy research/execution focus is EURUSD M5. The market telemetry layer can collect additional supported FX symbols, but that does not mean each symbol is enabled for strategy execution. Strategy evaluation includes out-of-sample and stressed-cost gates; no strategy is guaranteed profitable and no trade quota is promised.

## Repository layout

```text
public/                         Static dashboard
scripts/build.mjs               Static build
mt5/FXBotBridge.mq5             MT5 EA
server/bridge.py                Loopback telemetry/execution bridge
server/risk_engine.py           Fail-closed candidate risk calculator
supabase/functions/             Supabase Edge Functions (including demo diagnostics)
supabase/migrations/            Database schema and RPC migrations
docs/                           System, operations and troubleshooting docs
.github/workflows/ci-deploy.yml CI/build/Cloudflare deployment
```

## Development

The GitHub Actions workflow runs the Node test suite, Python bridge syntax check, Python risk-engine tests and static build. Markdown-only and `docs/**` changes are excluded from the normal push build/deploy trigger.

Never commit broker passwords, Supabase service-role keys, ingest tokens, API tokens or other secrets. Store them only in the appropriate server-side secret store.

## Documentation

Start at [docs/README.md](docs/README.md). It describes the implemented system, dashboard, MT5 bridge, execution gates, risk/research, data model, deployment and troubleshooting. Where documentation and implementation disagree, source code and ordered migrations are authoritative; update both in the same change.
