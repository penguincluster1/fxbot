# FXBot

A demo-first, risk-controlled MetaTrader 5 automation platform with a responsive web dashboard.

## Product goals
- Start on an FBS MT5 demo account with a configured virtual balance of NGN 10,000 (the broker's actual account deposit currency and conversion rules remain authoritative).
- Provide dashboard-switchable manual, approval-required, and automatic execution modes.
- Rank eligible symbols and recommend pairs using spread, volatility, session suitability, and historical out-of-sample results.
- Test multiple strategies and select only those that pass validation. Target several valid micro-trade opportunities per day, but never force trades to meet a quota.
- Show broker-sourced balance, equity, margin, free margin, positions, orders, and trade history.
- Make risk, lot sizing, SL/TP, exposure, daily loss limits, and emergency stop explicit and configurable.
- Keep the trading agent independent of the user's personal computer.

## Safety defaults
- Demo-only; live execution disabled in the initial release.
- Approval-required mode by default.
- Initial risk budget: 0.25% of equity per trade, subject to broker minimum-volume constraints.
- Daily loss lockout and maximum open-position limits enabled.
- No martingale, grid, averaging down, or loss-recovery sizing.
- Reject orders without a valid broker-accepted stop loss.
- Validate contract size, min/max/step volume, tick value, margin, spread, commission, swap, and account currency before sizing.
- If minimum lot size makes the risk budget impossible, skip the trade.
- Use idempotent order submission, broker reconciliation, heartbeat monitoring, and fail-closed behavior.
- Never store broker passwords in source control or browser storage. Use server-side secrets only.

## Proposed architecture
- Frontend: Next.js/TypeScript dashboard on Cloudflare Pages/Workers free tier where limits permit.
- Backend/data: existing Supabase project for Auth, Postgres, Realtime, settings, audit events, signals, orders, and history. Apply RLS to all exposed tables.
- Broker execution: MT5 Expert Advisor (MQL5) is the preferred broker-native adapter. A conventional Python MetaTrader5 bridge requires a continuously running Windows MT5 terminal and is not assumed to run on Cloudflare Workers.
- Hosting constraint: Cloudflare Workers and Supabase do not themselves provide a persistent Windows MT5 terminal. A truly always-on free Windows VPS is not assumed available. Investigate FBS-sponsored VPS eligibility and MetaTrader/MQL5 virtual hosting before promising unattended cloud execution.
- GitHub repository: penguincluster1/fxbot.

## Delivery phases
1. Verify broker/account capabilities, symbol specifications, and risk model.
2. Design Supabase schema with RLS, audit log, and dashboard read models.
3. Build dashboard shell and simulated/demo controls.
4. Build MT5 EA adapter with heartbeat, reconciliation, and safe order handling.
5. Build backtesting with realistic spread, commission, slippage, and out-of-sample validation.
6. Demo forward-test and fault-inject reconnects, duplicate requests, and broker rejections.
7. Deploy unattended execution only after a supported always-on MT5 hosting route is verified.
8. Keep live trading disabled until a separate explicit opt-in and adequate demo evidence.

## Non-goals
- No guaranteed returns or guaranteed number of trades.
- No requirement for the operator to read charts; show explainable signal and risk summaries.
- No live trading or real-money credentials in the initial build.

## Secrets
Never commit broker credentials, API keys, access tokens, or service-role keys. Configure secrets only in the appropriate server-side secret store.
