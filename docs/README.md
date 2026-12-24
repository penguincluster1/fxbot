# FXBot documentation

This directory describes the **implemented repository as it exists today**. It is not a promise that every planned feature is complete. When a capability is not present in code, it is marked **not implemented** or **not verified**.

## Read in this order

1. [System architecture](SYSTEM_ARCHITECTURE.md) — components and data flow.
2. [Dashboard guide](DASHBOARD_USER_GUIDE.md) — what the current web interface does.
3. [MT5 bridge and execution](MT5_BRIDGE_AND_EXECUTION.md) — terminal setup, telemetry, command lifecycle and execution gates.
4. [Risk and strategy research](RISK_AND_STRATEGY.md) — sizing, safeguards, strategies and research limitations.
5. [Data model](DATA_MODEL.md) — Supabase tables, responsibilities and security boundaries.
6. [Deployment and operations](DEPLOYMENT_AND_OPERATIONS.md) — Cloudflare, GitHub Actions, Supabase and VM operations.
7. [Troubleshooting](TROUBLESHOOTING.md) — common symptoms and safe diagnostic steps.

## Current system snapshot

| Area | Implemented state |
|---|---|
| Web app | Static HTML/CSS/JavaScript in `public/`; copied to `dist/` by `scripts/build.mjs`. |
| Hosting pipeline | GitHub Actions tests/builds and deploys the static output to Cloudflare when deployment secrets are present. |
| Backend | Supabase Auth, Postgres and Edge Functions. |
| Broker adapter | MT5 Expert Advisor `mt5/FXBotBridge.mq5` plus a loopback-only Python bridge on the MT5 host. |
| Market data | FBS-Demo heartbeat, symbol snapshots, completed M5 candles and passive deal-history batches. |
| Research | Strategy review and offline walk-forward backtesting for EURUSD M5. |
| Order execution | A guarded demo command path exists in the EA, bridge, Edge Function and SQL lease/report functions. It is not the same as saying an order has been placed. |
| Live trading | Explicitly forbidden by the current EA and backend execution gates. |

## Important operating truth

A dashboard setting of `mode=automatic` is only a preference. Actual order creation and execution require additional gates, including `auto_trading_enabled=true`, an eligible strategy evaluation, a current approved signal, a fresh FBS-Demo heartbeat and quote, valid risk/margin, and local EA checks. A candidate or a strategy-review result does not place an order.

The configured allocation is a risk/margin cap; it is not the broker's account balance. The broker's account currency and server remain authoritative.

## Source of truth

The repository code and Supabase migrations are authoritative. If this documentation conflicts with the implementation, treat the code/migrations as current and update this documentation in the same change as the implementation.

- Repository: [penguincluster1/fxbot](https://github.com/penguincluster1/fxbot)
- Main dashboard: `public/`
- MT5 EA: `mt5/FXBotBridge.mq5`
- Python bridge: `server/bridge.py`
- Edge Functions: `supabase/functions/`
- Database migrations: `supabase/migrations/`
- CI/deploy workflow: `.github/workflows/ci-deploy.yml`
