"""Cost-aware, chronological FX backtesting. Analysis only; never places orders."""
from datetime import datetime, timezone
from math import floor, isfinite
from collections.abc import Callable, Mapping, Sequence


MIN_TRAIN_CANDLES = 500
MIN_TEST_CANDLES = 200
MIN_TRADES_PER_SEGMENT = 30


class BacktestInputError(ValueError):
    """Raised when historical data or cost assumptions are unsafe/incomplete."""


def _num(value, name, *, minimum=None):
    try:
        result = float(value)
    except (TypeError, ValueError):
        raise BacktestInputError(f"invalid_{name}")
    if not isfinite(result) or (minimum is not None and result < minimum):
        raise BacktestInputError(f"invalid_{name}")
    return result


def _timestamp(value):
    try:
        if isinstance(value, datetime):
            result = value
        else:
            result = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if result.tzinfo is None:
            result = result.replace(tzinfo=timezone.utc)
        return result.astimezone(timezone.utc)
    except (TypeError, ValueError):
        raise BacktestInputError("invalid_candle_timestamp")


def validate_candles(candles):
    """Validate M5 OHLC rows and return a chronological copy."""
    if not isinstance(candles, Sequence) or isinstance(candles, (str, bytes)):
        raise BacktestInputError("candles_must_be_a_sequence")
    if len(candles) < 2:
        raise BacktestInputError("insufficient_candles")
    clean = []
    previous = None
    for row in candles:
        if not isinstance(row, Mapping):
            raise BacktestInputError("invalid_candle_row")
        if row.get("timeframe", "M5") != "M5":
            raise BacktestInputError("unsupported_timeframe")
        stamp = _timestamp(row.get("candle_open"))
        if stamp.second != 0 or stamp.microsecond != 0 or stamp.minute % 5:
            raise BacktestInputError("candle_not_aligned_to_m5")
        if previous is not None and stamp <= previous:
            raise BacktestInputError("candles_not_strictly_chronological")
        previous = stamp
        o = _num(row.get("open"), "open", minimum=0)
        h = _num(row.get("high"), "high", minimum=0)
        low = _num(row.get("low"), "low", minimum=0)
        c = _num(row.get("close"), "close", minimum=0)
        spread = _num(row.get("spread_points"), "spread_points", minimum=0)
        volume = _num(row.get("tick_volume", 0), "tick_volume", minimum=0)
        if min(o, h, low, c) <= 0 or h < max(o, c, low) or low > min(o, c, h):
            raise BacktestInputError("invalid_ohlc_relationship")
        clean.append({
            "candle_open": stamp, "open": o, "high": h, "low": low,
            "close": c, "spread_points": spread, "tick_volume": volume,
        })
    return clean


def chronological_split(candles, train_fraction=0.7):
    clean = validate_candles(candles)
    fraction = _num(train_fraction, "train_fraction")
    if not 0.5 <= fraction <= 0.85:
        raise BacktestInputError("train_fraction_out_of_range")
    cut = int(len(clean) * fraction)
    train, test = clean[:cut], clean[cut:]
    if len(train) < MIN_TRAIN_CANDLES or len(test) < MIN_TEST_CANDLES:
        raise BacktestInputError("insufficient_history_for_walk_forward")
    return train, test


def validate_cost_model(costs):
    """All costs are mandatory inputs; zero is allowed only when explicitly supplied."""
    if not isinstance(costs, Mapping):
        raise BacktestInputError("cost_model_required")
    required = (
        "point_size", "tick_size", "tick_value_account_currency",
        "volume_min", "volume_max", "volume_step",
        "commission_per_lot_round_turn", "slippage_points_per_side",
        "swap_long_per_lot_per_24h", "swap_short_per_lot_per_24h",
    )
    values = {key: _num(costs.get(key), key) for key in required}
    for key in ("point_size", "tick_size", "tick_value_account_currency",
                "volume_min", "volume_max", "volume_step"):
        if values[key] <= 0:
            raise BacktestInputError(f"invalid_{key}")
    for key in ("commission_per_lot_round_turn", "slippage_points_per_side"):
        if values[key] < 0:
            raise BacktestInputError(f"invalid_{key}")
    if values["volume_max"] < values["volume_min"]:
        raise BacktestInputError("invalid_volume_limits")
    return values


def _metrics(trades, initial_capital):
    equity = float(initial_capital)
    peak = equity
    max_dd = 0.0
    gross_profit = 0.0
    gross_loss = 0.0
    net_values = []
    for trade in trades:
        net = trade["net_pnl"]
        equity += net
        peak = max(peak, equity)
        if peak > 0:
            max_dd = max(max_dd, (peak - equity) / peak * 100)
        if net > 0:
            gross_profit += net
        elif net < 0:
            gross_loss += abs(net)
        net_values.append(net)
    count = len(trades)
    return {
        "trade_count": count,
        "win_rate_pct": round(sum(1 for x in net_values if x > 0) / count * 100, 2) if count else 0.0,
        "net_profit": round(sum(net_values), 8),
        "ending_equity": round(equity, 8),
        "profit_factor": round(gross_profit / gross_loss, 4) if gross_loss else (None if not gross_profit else None),
        "expectancy_per_trade": round(sum(net_values) / count, 8) if count else 0.0,
        "max_drawdown_pct": round(max_dd, 4),
        "gross_profit": round(gross_profit, 8),
        "gross_loss": round(gross_loss, 8),
        "commission_paid": round(sum(x["commission"] for x in trades), 8),
        "spread_cost_estimate": round(sum(x["spread_cost_estimate"] for x in trades), 8),
        "slippage_cost_estimate": round(sum(x["slippage_cost_estimate"] for x in trades), 8),
        "swap_net": round(sum(x["swap"] for x in trades), 8),
    }


def run_backtest(candles, strategy: Callable, costs, risk, *, warmup_candles=()):
    """Run one non-overlapping strategy simulation.

    Strategy is called only with fully closed bars and returns None or
    {side: buy|sell, stop_points: positive, target_points: positive}.
    A signal from bar N can first enter at bar N+1 open. If both SL and TP
    touch in one bar, SL is assumed first (conservative). OHLC are MT5 bid bars.
    """
    bars = validate_candles(candles)
    warmup = validate_candles(warmup_candles) if warmup_candles else []
    model = validate_cost_model(costs)
    if not callable(strategy):
        raise BacktestInputError("strategy_callable_required")
    if not isinstance(risk, Mapping):
        raise BacktestInputError("risk_config_required")
    initial = _num(risk.get("initial_capital"), "initial_capital", minimum=0)
    allocation = _num(risk.get("allocation_capital"), "allocation_capital", minimum=0)
    risk_pct = _num(risk.get("risk_per_trade_pct"), "risk_per_trade_pct", minimum=0)
    if initial <= 0 or allocation <= 0 or risk_pct <= 0 or risk_pct > 5:
        raise BacktestInputError("invalid_risk_configuration")
    equity = initial
    trades = []
    i = 0
    slip = model["slippage_points_per_side"] * model["point_size"]
    while i < len(bars) - 1:
        history = warmup + bars[:i + 1]
        signal = strategy(tuple(history))
        if signal is None:
            i += 1
            continue
        if not isinstance(signal, Mapping) or signal.get("side") not in ("buy", "sell"):
            raise BacktestInputError("strategy_returned_invalid_signal")
        side = signal["side"]
        stop_points = _num(signal.get("stop_points"), "stop_points", minimum=0)
        target_points = _num(signal.get("target_points"), "target_points", minimum=0)
        if stop_points <= 0 or target_points <= 0:
            raise BacktestInputError("invalid_strategy_stop_or_target")
        entry_bar = bars[i + 1]
        spread_price = entry_bar["spread_points"] * model["point_size"]
        entry = (entry_bar["open"] + spread_price + slip) if side == "buy" else (entry_bar["open"] - slip)
        stop_distance = stop_points * model["point_size"]
        target_distance = target_points * model["point_size"]
        stop = entry - stop_distance if side == "buy" else entry + stop_distance
        target = entry + target_distance if side == "buy" else entry - target_distance
        budget = min(equity, allocation) * risk_pct / 100
        spread_and_slip_ticks = (
            (entry_bar["spread_points"] + 2 * model["slippage_points_per_side"])
            * model["point_size"] / model["tick_size"]
        )
        risk_per_lot = (
            stop_distance / model["tick_size"] * model["tick_value_account_currency"]
            + spread_and_slip_ticks * model["tick_value_account_currency"]
            + model["commission_per_lot_round_turn"]
        )
        raw_volume = budget / risk_per_lot if risk_per_lot > 0 else 0
        volume = floor((raw_volume + 1e-12) / model["volume_step"]) * model["volume_step"]
        volume = min(volume, model["volume_max"])
        if volume + 1e-12 < model["volume_min"]:
            i += 1
            continue

        exit_index = None
        exit_price = None
        exit_reason = None
        for j in range(i + 1, len(bars)):
            bar = bars[j]
            bar_spread = bar["spread_points"] * model["point_size"]
            ask_open, ask_high, ask_low = bar["open"] + bar_spread, bar["high"] + bar_spread, bar["low"] + bar_spread
            if side == "buy":
                stop_hit = bar["low"] <= stop
                target_hit = bar["high"] >= target
                if stop_hit:
                    exit_price = min(stop, bar["open"]) - slip
                    exit_reason = "stop_loss"
                elif target_hit:
                    exit_price = max(target, bar["open"]) - slip
                    exit_reason = "take_profit"
            else:
                stop_hit = ask_high >= stop
                target_hit = ask_low <= target
                if stop_hit:
                    exit_price = max(stop, ask_open) + slip
                    exit_reason = "stop_loss"
                elif target_hit:
                    exit_price = min(target, ask_open) + slip
                    exit_reason = "take_profit"
            if exit_reason:
                exit_index = j
                break
        if exit_index is None:
            last = bars[-1]
            last_spread = last["spread_points"] * model["point_size"]
            exit_price = (last["close"] - slip) if side == "buy" else (last["close"] + last_spread + slip)
            exit_index = len(bars) - 1
            exit_reason = "end_of_test"

        price_move = exit_price - entry if side == "buy" else entry - exit_price
        gross = price_move / model["tick_size"] * model["tick_value_account_currency"] * volume
        commission = model["commission_per_lot_round_turn"] * volume
        elapsed = (bars[exit_index]["candle_open"] - entry_bar["candle_open"]).total_seconds()
        holding_days = int(elapsed // 86400)
        swap_rate = model["swap_long_per_lot_per_24h"] if side == "buy" else model["swap_short_per_lot_per_24h"]
        swap = swap_rate * volume * holding_days
        net = gross - commission + swap
        trades.append({
            "side": side, "entry_time": entry_bar["candle_open"].isoformat(),
            "exit_time": bars[exit_index]["candle_open"].isoformat(),
            "entry_price": round(entry, 10), "exit_price": round(exit_price, 10),
            "stop_loss": round(stop, 10), "take_profit": round(target, 10),
            "volume": round(volume, 8), "exit_reason": exit_reason,
            "gross_pnl": round(gross, 8), "commission": round(commission, 8),
            "spread_cost_estimate": round((entry_bar["spread_points"] if side == "buy" else bars[exit_index]["spread_points"]) * model["point_size"] / model["tick_size"] * model["tick_value_account_currency"] * volume, 8),
            "slippage_cost_estimate": round(2 * model["slippage_points_per_side"] * model["point_size"] / model["tick_size"] * model["tick_value_account_currency"] * volume, 8),
            "swap": round(swap, 8), "net_pnl": round(net, 8),
        })
        equity += net
        i = exit_index + 1

    return {
        "status": "completed" if trades else "no_trades",
        "execution_enabled": False,
        "cost_model_complete": True,
        "metrics": _metrics(trades, initial),
        "trades": trades,
    }


def evaluate_walk_forward(candles, strategy: Callable, costs, risk, train_fraction=0.7):
    """Evaluate the same frozen strategy on chronological in-sample and OOS windows."""
    train, test = chronological_split(candles, train_fraction)
    in_sample = run_backtest(train, strategy, costs, risk)
    out_sample = run_backtest(test, strategy, costs, risk, warmup_candles=train)
    enough_trades = (
        in_sample["metrics"]["trade_count"] >= MIN_TRADES_PER_SEGMENT
        and out_sample["metrics"]["trade_count"] >= MIN_TRADES_PER_SEGMENT
    )
    oos = out_sample["metrics"]
    profit_factor_pass = (oos["profit_factor"] is None and oos["gross_profit"] > 0) or (oos["profit_factor"] is not None and oos["profit_factor"] > 1)
    profitable_oos = oos["net_profit"] > 0 and profit_factor_pass
    drawdown_ok = oos["max_drawdown_pct"] <= _num(risk.get("max_drawdown_pct", 20), "max_drawdown_pct", minimum=0)
    if not enough_trades:
        status = "insufficient_trade_sample"
    elif profitable_oos and drawdown_ok:
        status = "eligible_for_demo_forward_test"
    else:
        status = "not_validated"
    return {
        "status": status,
        "execution_enabled": False,
        "strategy_ranked": False,
        "validation_rules": {
            "minimum_candles_train": MIN_TRAIN_CANDLES,
            "minimum_candles_out_of_sample": MIN_TEST_CANDLES,
            "minimum_trades_each_segment": MIN_TRADES_PER_SEGMENT,
            "out_of_sample_profit_factor_above": 1,
            "out_of_sample_net_profit_positive": True,
            "out_of_sample_drawdown_within_configured_limit": True,
        },
        "train": {"candles": len(train), "metrics": in_sample["metrics"]},
        "out_of_sample": {"candles": len(test), "metrics": oos},
    }
