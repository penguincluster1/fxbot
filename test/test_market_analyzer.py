import unittest
from datetime import datetime, timedelta, timezone
from server.market_analyzer import evaluate_market_symbol, recommend_fx_pairs


class MarketAnalyzerTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 12, 4, 15, 45, tzinfo=timezone.utc)
        self.snapshot = {
            "symbol": "EURUSD", "bid": 1.08308, "ask": 1.08317,
            "point_size": 0.00001, "digits": 5, "spread_points": 9,
            "trade_mode": 4,
            "captured_at": (self.now - timedelta(seconds=2)).isoformat(),
            # Broker quote_time is deliberately not used for freshness.
            "quote_time": "2026-12-04T17:45:00+00:00",
        }

    def test_fresh_low_spread_fx_is_monitoring_candidate_not_trade_signal(self):
        result = evaluate_market_symbol(self.snapshot, now=self.now)
        self.assertTrue(result["eligible"])
        self.assertEqual(result["status"], "suitable_to_monitor")
        self.assertAlmostEqual(result["spread_pips"], 0.9)
        self.assertIsNone(result["directional_signal"])
        self.assertFalse(result["execution_enabled"])

    def test_rejects_stale_quote_using_capture_time(self):
        self.snapshot["captured_at"] = (self.now - timedelta(seconds=31)).isoformat()
        result = evaluate_market_symbol(self.snapshot, now=self.now)
        self.assertFalse(result["eligible"])
        self.assertIn("quote_stale", result["reasons"])

    def test_rejects_wide_usdsek_spread(self):
        self.snapshot.update(symbol="USDSEK", point_size=0.00001, digits=5, spread_points=546)
        result = evaluate_market_symbol(self.snapshot, now=self.now)
        self.assertFalse(result["eligible"])
        self.assertIn("spread_above_2_pips", result["reasons"])

    def test_rejects_gold_and_equities_from_fx_pair_list(self):
        self.snapshot["symbol"] = "XAUUSD"
        result = evaluate_market_symbol(self.snapshot, now=self.now)
        self.assertFalse(result["eligible"])
        self.assertIn("not_in_supported_FX_watchlist", result["reasons"])

    def test_rejects_non_full_trade_mode(self):
        self.snapshot["trade_mode"] = 1
        result = evaluate_market_symbol(self.snapshot, now=self.now)
        self.assertIn("symbol_not_full_trade_mode", result["reasons"])

    def test_ranks_candidates_by_freshness_then_spread_and_discloses_no_strategy(self):
        wider = dict(self.snapshot, symbol="GBPUSD", spread_points=12)
        result = recommend_fx_pairs([wider, self.snapshot], now=self.now)
        self.assertEqual([x["symbol"] for x in result["candidates"]], ["EURUSD", "GBPUSD"])
        self.assertEqual(result["strategy_status"], "insufficient_historical_data")
        self.assertFalse(result["execution_enabled"])


if __name__ == "__main__":
    unittest.main()
