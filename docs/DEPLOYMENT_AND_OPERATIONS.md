# Deployment and operations

## Repository and build

Repository: `penguincluster1/fxbot`, branch `main`.

The static dashboard source is in `public/`. `scripts/build.mjs` clears and recreates `dist/`, then copies the public assets into it.

The GitHub Actions workflow `.github/workflows/ci-deploy.yml`:

1. Runs on pushes to `main` except Markdown/documentation-only changes, or by manual workflow dispatch.
2. Installs locked Node dependencies.
3. Runs `npm test`.
4. Compiles the Python bridge for syntax.
5. Runs Python risk-engine unit tests.
6. Builds `dist/`.
7. If `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` GitHub Actions secrets are present, deploys the static build to Cloudflare Workers.
8. Creates release notes after a successful deployment; documentation-only commits are excluded from release-note change listings.

A documentation-only commit under `docs/` or a Markdown file does not trigger the normal push build/deploy workflow because of `paths-ignore`. This is intentional.

## Cloudflare

Cloudflare hosts the static dashboard build. It is not the MT5 runtime and does not run the persistent Python bridge or terminal. The deployed output is `dist/`.

Do not assume a commit deployed merely because it reached GitHub. Check the corresponding Actions run and Cloudflare deployment result.

## Supabase

Supabase hosts Auth, Postgres, migrations and Edge Functions. The current Edge Function source directories are:

- `supabase/functions/mt5-telemetry/`
- `supabase/functions/mt5-execution/`
- `supabase/functions/demo-diagnostic-order/`
- `supabase/functions/strategy-review/`
- `supabase/functions/backtest-evaluate/`

Deployments and secrets are managed separately from the static dashboard pipeline. Keep `SUPABASE_SERVICE_ROLE_KEY`, `FXBOT_INGEST_TOKEN`, `FXBOT_USER_ID`, Supabase URL and anon key configuration aligned with the function code and bridge environment. Do not paste secrets into commits, issues or dashboard code.

## MT5 host and systemd bridge

The service unit runs `/usr/bin/python3 /home/fxbot/app/server/bridge.py` as user/group `fxbot`. It reads optional environment settings from `/etc/fxbot-bridge.env`, writes status under `/home/fxbot/data`, restarts on failure and binds only to loopback.

Useful host checks:

```bash
sudo systemctl status fxbot-bridge --no-pager
sudo journalctl -u fxbot-bridge -n 100 --no-pager
curl -sS http://127.0.0.1:8788/health
curl -sS http://127.0.0.1:8788/mt5/status
```

The bridge should not be exposed to the public internet. MT5 WebRequest allowlisting should point to `http://127.0.0.1:8788`.

## Operational safety

- Verify the broker account is FBS-Demo before troubleshooting execution.
- Confirm heartbeat freshness and account login/server match.
- Confirm the EA is compiled, attached and allowed to make local WebRequest calls.
- Do not toggle `auto_trading_enabled` just to test whether a trade appears.
- Do not manually requeue an expired claim until broker state has been reconciled.
- Never enable live trading.
- Before any code change, inspect the existing source and migrations and extend the existing path rather than creating a duplicate system.


## Closed-trade performance reporting deployment

The position identifier reporting change is split across:
- MT5 EA source: `mt5/FXBotBridge.mq5` sends `DEAL_POSITION_ID` on each demo deal.
- Supabase migration: `202612240001_trade_performance_reconciliation.sql` adds the nullable position identifier and the RLS-respecting `fxbot_trade_performance` view.
- Supabase Edge Function: `mt5-telemetry` accepts and upserts the optional position identifier.
- Dashboard: a Trade performance panel queries the view and refreshes every 30 seconds.

The GitHub Actions workflow tests/builds and deploys application changes from `main`. The EA is not built by that web workflow: compile the updated EA in MetaEditor, then attach/reload it on the FBS-Demo terminal. The current telemetry Edge Function deployment remains authenticated by its existing ingest-token check (`verify_jwt=false`); do not remove that check or expose the ingest token.
