"""Pre-registered M5 strategy hypotheses for offline walk-forward evaluation.

These are candidates, not recommendations or proven profitable strategies.
Every signal uses completed candles only; execution is never enabled here.
"""
from math import isfinite


def _closes(history):
    return [float(x["close"]) for x in history]


def _atr_points(history, point_size, period=14):
    if len(history) < period + 1:
        return None
    ranges = []
    previous = None
    for bar in history[-period:]:
        high, low = float(bar["high"]), float(bar["low"])
        close = float(bar["close"])
        ranges.append(high - low if previous is None else max(high-low, abs(high-previous), abs(low-previous)))
        previous = close
    value = sum(ranges) / len(ranges) / point_size
    return value if isfinite(value) and value > 0 else None


def _signal(side, atr_points, stop_atr=1.5, target_atr=2.0):
    if not atr_points or atr_points <= 0:
        return None
    return {
        "side": side,
        "stop_points": max(1.0, atr_points * stop_atr),
        "target_points": max(1.0, atr_points * target_atr),
    }


def _ema(values, period):
    if len(values) < period:
        return None
    alpha = 2.0 / (period + 1)
    value = sum(values[:period]) / period
    for item in values[period:]:
        value = alpha * item + (1-alpha) * value
    return value


def sma_crossover(point_size):
    """10/30 simple moving-average cross with ATR-based exits."""
    def strategy(history):
        if len(history) < 32:
            return None
        closes = _closes(history)
        fast_now = sum(closes[-10:]) / 10
        slow_now = sum(closes[-30:]) / 30
        fast_prev = sum(closes[-11:-1]) / 10
        slow_prev = sum(closes[-31:-1]) / 30
        atr = _atr_points(history, point_size)
        if fast_prev <= slow_prev and fast_now > slow_now:
            return _signal("buy", atr)
        if fast_prev >= slow_prev and fast_now < slow_now:
            return _signal("sell", atr)
        return None
    return strategy


def ema_crossover(point_size):
    """8/21 exponential moving-average cross with ATR-based exits."""
    def strategy(history):
        if len(history) < 36:
            return None
        closes = _closes(history)
        fast_now, slow_now = _ema(closes, 8), _ema(closes, 21)
        fast_prev, slow_prev = _ema(closes[:-1], 8), _ema(closes[:-1], 21)
        atr = _atr_points(history, point_size)
        if fast_prev <= slow_prev and fast_now > slow_now:
            return _signal("buy", atr)
        if fast_prev >= slow_prev and fast_now < slow_now:
            return _signal("sell", atr)
        return None
    return strategy


def rsi_reversion(point_size):
    """RSI(14) re-entry from an extreme; ATR-based exits."""
    def rsi(values):
        changes = [values[i] - values[i-1] for i in range(1, len(values))]
        if len(changes) < 14:
            return None
        window = changes[-14:]
        gains = sum(max(x, 0) for x in window) / 14
        losses = sum(max(-x, 0) for x in window) / 14
        if losses == 0:
            return 100.0
        return 100 - 100 / (1 + gains / losses)

    def strategy(history):
        if len(history) < 17:
            return None
        closes = _closes(history)
        current, previous = rsi(closes), rsi(closes[:-1])
        atr = _atr_points(history, point_size)
        if previous is None or current is None:
            return None
        if previous < 30 and current >= 30:
            return _signal("buy", atr, 1.25, 1.5)
        if previous > 70 and current <= 70:
            return _signal("sell", atr, 1.25, 1.5)
        return None
    return strategy


def strategy_candidates(point_size):
    if not isfinite(float(point_size)) or float(point_size) <= 0:
        raise ValueError("invalid_point_size")
    return {
        "sma_10_30_atr": sma_crossover(float(point_size)),
        "ema_8_21_atr": ema_crossover(float(point_size)),
        "rsi_14_reentry": rsi_reversion(float(point_size)),
    }
