"""Fail-closed position sizing and risk validation for demo FX candidates.

This module calculates a proposed volume only. It never submits or modifies orders.
All monetary instrument values must already be expressed in the MT5 account currency.
"""
from decimal import Decimal, InvalidOperation, ROUND_FLOOR


def _d(value, name):
    try:
        result = Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError):
        raise ValueError(f"invalid_{name}")
    if not result.is_finite():
        raise ValueError(f"invalid_{name}")
    return result


def _reject(reason):
    return {"status": "rejected", "reason": reason, "execution_enabled": False}


def evaluate_order_candidate(account, settings, signal, symbol):
    """Validate a candidate and calculate a volume without placing an order.

    The configured allocation is a hard risk/margin budget cap. When its currency
    differs from the broker account currency, the candidate is rejected until a
    trusted FX conversion is supplied by a later, separately tested component.
    """
    try:
        if account.get("environment") != "demo":
            return _reject("demo_account_required")
        if account.get("server") != "FBS-Demo":
            return _reject("expected_FBS_Demo_server")
        if account.get("terminal_connected") is not True:
            return _reject("terminal_disconnected")
        if _d(account.get("heartbeat_age_seconds"), "heartbeat_age") > 45:
            return _reject("stale_heartbeat")
        if settings.get("live_trading_enabled") is not False:
            return _reject("live_trading_must_remain_disabled")
        if symbol.get("trade_allowed") is not True:
            return _reject("symbol_trading_not_allowed")

        account_currency = str(account.get("currency", "")).upper()
        allocation_currency = str(settings.get("starting_balance_currency", "")).upper()
        if len(account_currency) != 3 or allocation_currency != account_currency:
            return _reject("allocation_currency_mismatch")

        equity = _d(account.get("equity"), "equity")
        allocation = _d(settings.get("starting_balance_amount"), "starting_balance")
        risk_pct = _d(settings.get("risk_per_trade_pct"), "risk_pct")
        daily_limit_pct = _d(settings.get("daily_loss_limit_pct"), "daily_loss_limit")
        day_start_equity = _d(account.get("day_start_equity"), "day_start_equity")
        free_margin = _d(account.get("free_margin"), "free_margin")
        if min(equity, allocation, day_start_equity) <= 0 or free_margin < 0:
            return _reject("invalid_account_amounts")
        max_positions = int(settings.get("max_open_positions", 0))
        if (risk_pct <= 0 or risk_pct > 5 or daily_limit_pct <= 0 or daily_limit_pct > 20
                or max_positions < 1 or max_positions > 5):
            return _reject("risk_settings_out_of_range")

        risk_capital = min(equity, allocation)
        daily_loss = max(Decimal("0"), day_start_equity - equity)
        daily_loss_limit = risk_capital * daily_limit_pct / Decimal("100")
        if daily_loss >= daily_loss_limit:
            return _reject("daily_loss_lockout")
        if int(account.get("open_positions", -1)) >= max_positions:
            return _reject("maximum_open_positions_reached")

        if _d(signal.get("quote_age_seconds"), "quote_age") > 5:
            return _reject("stale_quote")
        if _d(signal.get("spread_points"), "spread") > _d(signal.get("max_spread_points"), "max_spread"):
            return _reject("spread_too_wide")

        side = signal.get("side")
        entry = _d(signal.get("entry_price"), "entry")
        stop = _d(signal.get("stop_loss"), "stop_loss")
        target = _d(signal.get("take_profit"), "take_profit")
        if side == "buy" and not (stop < entry < target):
            return _reject("invalid_buy_stop_or_target")
        if side == "sell" and not (target < entry < stop):
            return _reject("invalid_sell_stop_or_target")
        if side not in ("buy", "sell"):
            return _reject("invalid_side")

        tick_size = _d(symbol.get("tick_size"), "tick_size")
        tick_value = _d(symbol.get("tick_value_account_currency"), "tick_value")
        volume_min = _d(symbol.get("volume_min"), "volume_min")
        volume_max = _d(symbol.get("volume_max"), "volume_max")
        volume_step = _d(symbol.get("volume_step"), "volume_step")
        margin_per_lot = _d(symbol.get("margin_per_lot"), "margin_per_lot")
        if min(tick_size, tick_value, volume_min, volume_max, volume_step, margin_per_lot) <= 0:
            return _reject("invalid_symbol_contract_specification")
        if volume_max < volume_min:
            return _reject("invalid_volume_limits")

        stop_distance = abs(entry - stop)
        loss_per_lot = (stop_distance / tick_size) * tick_value
        if loss_per_lot <= 0:
            return _reject("invalid_stop_distance")

        risk_budget = risk_capital * risk_pct / Decimal("100")
        raw_volume = risk_budget / loss_per_lot
        steps = (raw_volume / volume_step).to_integral_value(rounding=ROUND_FLOOR)
        volume = steps * volume_step
        if volume > volume_max:
            volume = (volume_max / volume_step).to_integral_value(rounding=ROUND_FLOOR) * volume_step
        if volume < volume_min:
            return {
                **_reject("minimum_lot_exceeds_risk_budget"),
                "risk_budget": float(risk_budget),
                "risk_currency": account_currency,
                "calculated_volume": float(volume),
            }

        estimated_loss = volume * loss_per_lot
        required_margin = volume * margin_per_lot
        # The configured allocation also caps margin committed to this position.
        if required_margin > min(free_margin, risk_capital):
            return _reject("margin_exceeds_available_allocation")

        return {
            "status": "risk_check_passed",
            "reason": "candidate_within_demo_risk_limits",
            "execution_enabled": False,
            "symbol": str(signal.get("symbol", "")),
            "side": side,
            "volume": float(volume),
            "risk_budget": float(risk_budget),
            "estimated_stop_loss": float(estimated_loss),
            "estimated_margin": float(required_margin),
            "risk_currency": account_currency,
            "risk_capital": float(risk_capital),
            "daily_loss": float(daily_loss),
            "daily_loss_limit": float(daily_loss_limit),
        }
    except (ValueError, TypeError, KeyError):
        return _reject("incomplete_or_invalid_candidate_data")
