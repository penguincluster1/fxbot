import unittest
from datetime import datetime, timedelta, timezone

from server.strategy_candidates import strategy_candidates


class StrategyCandidateTests(unittest.TestCase):
    def setUp(self):
        start = datetime(2026, 1, 1, tzinfo=timezone.utc)
        self.history = []
        price = 1.1000
        for i in range(120):
            price += (0.00008 if i < 60 else -0.00003) + (0.00002 if i % 3 else -0.00001)
            self.history.append({
                "candle_open": start + timedelta(minutes=5*i),
                "open": price - 0.00002, "high": price + 0.00010,
                "low": price - 0.00010, "close": price,
                "spread_points": 10, "tick_volume": 100,
            })

    def test_registry_contains_three_named_hypotheses(self):
        candidates = strategy_candidates(0.00001)
        self.assertEqual(set(candidates), {"sma_10_30_atr", "ema_8_21_atr", "rsi_14_reentry"})

    def test_candidates_return_only_valid_signal_shapes_or_none(self):
        for candidate in strategy_candidates(0.00001).values():
            result = candidate(tuple(self.history))
            if result is not None:
                self.assertIn(result["side"], ("buy", "sell"))
                self.assertGreater(result["stop_points"], 0)
                self.assertGreater(result["target_points"], 0)

    def test_short_history_never_signals(self):
        for candidate in strategy_candidates(0.00001).values():
            self.assertIsNone(candidate(tuple(self.history[:10])))

    def test_invalid_point_size_rejected(self):
        for value in (0, -1, float("nan")):
            with self.assertRaises(ValueError):
                strategy_candidates(value)


if __name__ == "__main__":
    unittest.main()
