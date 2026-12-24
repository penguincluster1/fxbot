# Dashboard user guide

## Sign-in

Open the deployed FXBot dashboard and sign in or create an account using Supabase Auth. Email confirmation may be required by the Supabase project configuration. Dashboard data is scoped to the signed-in user.

## Account overview

The dashboard separates:

- **Configured demo allocation** — the operator-defined cap used for risk sizing/margin checks.
- **FBS demo balance/equity** — broker-reported account values in the account's actual currency.
- **Open positions** — latest MT5 telemetry count.
- **Broker connection** — FBS MT5 server, account identity, terminal handshake and heartbeat freshness.

Do not treat the configured allocation as a deposit into the FBS account. The broker balance can be much larger or smaller; risk sizing uses the lesser of configured allocation and broker equity where the execution SQL does so.

## Trading configuration

The current interface exposes preferred mode, configured allocation and currency, risk per trade, daily loss lockout and maximum open positions, including automatic limit options where shown.

Saving a preferred mode does not, by itself, arm execution. The execution backend also checks the separate `auto_trading_enabled` flag and other safeguards. Never infer that a dashboard label of “Automatic” means an order will be sent.

The current system is demo-only. Live trading must remain disabled.

## Broker and market panels

- **Broker connection** shows the last received MT5 heartbeat and whether the terminal is connected.
- **MT5 Market Watch** shows quote and broker contract information received from the EA.
- **Pairs to monitor** is a data-quality/suitability watchlist based on supported FX symbols, quote freshness, trade mode and spread. It is not a buy/sell recommendation.
- **M5 candle collection** shows stored candle coverage. The EA backfills completed EURUSD M5 candles and continues updating closed bars.

A stale quote or missing broker specification should be treated as unavailable data, not as permission to trade.

## Strategy review

Use **Review current market** to evaluate the latest completed EURUSD M5 candles. The output can be:

- Candidate signal — strategy conditions triggered on the latest completed bar.
- No trigger — data is usable but the rule did not trigger.
- Filtered — data or market conditions failed a prerequisite.

This is a research view only. The dashboard explicitly reports that no order was placed by this action.

## Broker cost profile and offline backtest

The cost profile records broker symbol specifications and operator-confirmed commission, slippage and swap assumptions. Slippage is a research assumption unless measured from actual fills. A profile may be saved unverified; the backtest remains locked until the operator confirms it.

The current EURUSD testing readiness requires at least 600 M5 candles and a confirmed cost profile. The backtest evaluates the selected research rules offline. Results include out-of-sample metrics, diagnostic folds and trade-by-trade records. No MT5 order is placed by a backtest.

## What the dashboard does not currently provide

The current HTML interface is not a full broker terminal. Do not assume it has controls for arbitrary manual orders, charting, editing open MT5 positions, deposits/withdrawals or live trading. Those capabilities must be verified in code before being documented as available.

## Safe interpretation

- “Connected” means telemetry/heartbeat is current; it is not a guarantee that every order will be accepted.
- “Candidate” is not an order.
- “Queued” is not a broker submission.
- “Submitted” is not a confirmed fill.
- “Filled” must still be reconciled against broker deals and positions.
- A strategy evaluation marked not validated is not eligible for automatic strategy-driven demo orders.
