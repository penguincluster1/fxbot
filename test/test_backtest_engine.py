import unittest
from datetime import datetime, timezone, timedelta
from server.backtest_engine import (
    BacktestInputError, validate_candles, chronological_split,
    validate_cost_model, run_backtest, evaluate_walk_forward,
)


def bars(count):
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    result = []
    price = 1.1
    for i in range(count):
        stamp = start + timedelta(minutes=5 * i)
        # A stable, bounded sequence that can exercise deterministic test strategies.
        close = price + (0.0002 if i % 2 == 0 else -0.0001)
        result.append({
            "timeframe": "M5", "candle_open": stamp.isoformat(),
            "open": price, "high": max(price, close) + 0.0001,
            "low": min(price, close) - 0.0001, "close": close,
            "spread_points": 10, "tick_volume": 100,
        })
        price = close
    return result


COSTS = {
    "point_size": 0.00001, "tick_size": 0.00001,
    "tick_value_account_currency": 1.0,
    "volume_min": 0.01, "volume_max": 10, "volume_step": 0.01,
    "commission_per_lot_round_turn": 7.0,
    "slippage_points_per_side": 1,
    "swap_long_per_lot_per_24h": -2.0,
    "swap_short_per_lot_per_24h": -1.0,
}
RISK = {
    "initial_capital": 1000, "allocation_capital": 1000,
    "risk_per_trade_pct": 1, "max_drawdown_pct": 20,
}


def always_buy(history):
    return {"side": "buy", "stop_points": 100, "target_points": 100}


class BacktestEngineTests(unittest.TestCase):
    def test_rejects_duplicate_or_out_of_order_bars(self):
        sample = bars(3)
        sample[2]["candle_open"] = sample[1]["candle_open"]
        with self.assertRaisesRegex(BacktestInputError, "strictly_chronological"):
            validate_candles(sample)

    def test_rejects_invalid_ohlc(self):
        sample = bars(3)
        sample[1]["high"] = sample[1]["low"] - 1
        with self.assertRaisesRegex(BacktestInputError, "ohlc_relationship"):
            validate_candles(sample)

    def test_walk_forward_split_is_chronological_and_requires_enough_data(self):
        train, test = chronological_split(bars(1000))
        self.assertEqual(len(train), 700)
        self.assertEqual(len(test), 300)
        self.assertLess(train[-1]["candle_open"], test[0]["candle_open"])
        with self.assertRaisesRegex(BacktestInputError, "insufficient_history"):
            chronological_split(bars(79))

    def test_missing_commission_or_swap_is_rejected(self):
        incomplete = dict(COSTS)
        del incomplete["commission_per_lot_round_turn"]
        with self.assertRaisesRegex(BacktestInputError, "invalid_commission"):
            validate_cost_model(incomplete)

    def test_cost_values_must_be_explicit_even_when_zero(self):
        explicit_zero = dict(COSTS, commission_per_lot_round_turn=0,
                             slippage_points_per_side=0,
                             swap_long_per_lot_per_24h=0,
                             swap_short_per_lot_per_24h=0)
        self.assertEqual(validate_cost_model(explicit_zero)["commission_per_lot_round_turn"], 0)
        missing = dict(explicit_zero)
        del missing["swap_short_per_lot_per_24h"]
        with self.assertRaisesRegex(BacktestInputError, "invalid_swap_short"):
            validate_cost_model(missing)

    def test_strategy_signal_enters_only_on_next_bar_and_never_executes(self):
        calls = []
        def strategy(history):
            calls.append(history[-1]["candle_open"])
            return {"side": "buy", "stop_points": 100, "target_points": 100}
        result = run_backtest(bars(8), strategy, COSTS, RISK)
        self.assertFalse(result["execution_enabled"])
        if result["trades"]:
            self.assertGreater(result["trades"][0]["entry_time"], calls[0].isoformat())
        self.assertTrue(result["cost_model_complete"])

    def test_missing_cost_model_fails_closed(self):
        with self.assertRaisesRegex(BacktestInputError, "cost_model_required"):
            run_backtest(bars(8), always_buy, None, RISK)

    def test_walk_forward_does_not_rank_small_current_history(self):
        result = evaluate_walk_forward(bars(79), always_buy, COSTS, RISK)
        with self.assertRaisesRegex(BacktestInputError, "insufficient_history"):
            evaluate_walk_forward(bars(79), always_buy, COSTS, RISK)

    def test_backtest_metrics_include_costs_and_keep_execution_disabled(self):
        result = run_backtest(bars(30), always_buy, COSTS, RISK)
        self.assertFalse(result["execution_enabled"])
        self.assertIn("commission_paid", result["metrics"])
        self.assertIn("max_drawdown_pct", result["metrics"])
        self.assertGreater(result["metrics"]["commission_paid"], 0)
        self.assertGreater(result["metrics"]["spread_cost_estimate"], 0)
        self.assertGreater(result["metrics"]["slippage_cost_estimate"], 0)
        self.assertGreater(result["metrics"]["trade_count"], 0)


if __name__ == "__main__":
    unittest.main()
