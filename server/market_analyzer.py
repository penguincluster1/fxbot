"""Explainable market-watch suitability filters; no directional signals or orders."""
from datetime import datetime, timezone

FX_SYMBOLS = {
    "EURUSD", "GBPUSD", "USDJPY", "USDCHF", "AUDUSD",
    "NZDUSD", "USDCAD", "USDCNH", "USDSEK",
}
MAX_QUOTE_AGE_SECONDS = 30
MAX_FX_SPREAD_PIPS = 2.0


def _number(value):
    try:
        number = float(value)
        return number if number == number and abs(number) != float("inf") else None
    except (TypeError, ValueError):
        return None


def evaluate_market_symbol(snapshot, now=None):
    """Return a transparent suitability classification using current quote metadata.

    captured_at is the bridge receive timestamp; quote_time is intentionally not
    used because broker server clocks can differ from UTC.
    """
    now = now or datetime.now(timezone.utc)
    symbol = str(snapshot.get("symbol", "")).upper()
    reasons = []
    bid, ask = _number(snapshot.get("bid")), _number(snapshot.get("ask"))
    point = _number(snapshot.get("point_size"))
    spread_points = _number(snapshot.get("spread_points"))
    captured = snapshot.get("captured_at")
    try:
        captured_at = datetime.fromisoformat(str(captured).replace("Z", "+00:00"))
        if captured_at.tzinfo is None:
            captured_at = captured_at.replace(tzinfo=timezone.utc)
        age = max(0.0, (now - captured_at.astimezone(timezone.utc)).total_seconds())
    except (TypeError, ValueError):
        age = None

    if symbol not in FX_SYMBOLS:
        reasons.append("not_in_supported_FX_watchlist")
    if bid is None or ask is None or bid <= 0 or ask < bid:
        reasons.append("invalid_bid_ask")
    if point is None or point <= 0 or spread_points is None or spread_points < 0:
        reasons.append("invalid_spread_metadata")
    if age is None:
        reasons.append("missing_or_invalid_capture_time")
    elif age > MAX_QUOTE_AGE_SECONDS:
        reasons.append("quote_stale")

    spread_price = point * spread_points if point is not None and spread_points is not None else None
    digits = int(_number(snapshot.get("digits")) or 0)
    pip_size = point * 10 if digits in (3, 5) else point
    spread_pips = spread_price / pip_size if spread_price is not None and pip_size else None
    if symbol in FX_SYMBOLS and spread_pips is not None and spread_pips > MAX_FX_SPREAD_PIPS:
        reasons.append("spread_above_2_pips")

    trade_mode = _number(snapshot.get("trade_mode"))
    if trade_mode is None or int(trade_mode) != 4:
        reasons.append("symbol_not_full_trade_mode")

    eligible = not reasons
    return {
        "symbol": symbol,
        "status": "suitable_to_monitor" if eligible else "filtered_out",
        "eligible": eligible,
        "spread_pips": round(spread_pips, 2) if spread_pips is not None else None,
        "quote_age_seconds": round(age, 1) if age is not None else None,
        "reasons": reasons,
        "directional_signal": None,
        "execution_enabled": False,
    }


def recommend_fx_pairs(snapshots, now=None):
    """Rank supported FX symbols by quote freshness then spread; never invent a side."""
    evaluated = [evaluate_market_symbol(item, now=now) for item in snapshots]
    eligible = [item for item in evaluated if item["eligible"]]
    eligible.sort(key=lambda item: (item["quote_age_seconds"], item["spread_pips"], item["symbol"]))
    return {
        "status": "monitoring_candidates_available" if eligible else "no_suitable_pairs",
        "candidates": eligible,
        "filtered": [item for item in evaluated if not item["eligible"]],
        "basis": "Fresh MT5 quote, full trade mode, supported FX symbol, spread <= 2.0 pips",
        "strategy_status": "insufficient_historical_data",
        "strategy_note": "Directional strategies remain unranked until validated historical OHLC candles and out-of-sample backtests are available.",
        "execution_enabled": False,
    }
