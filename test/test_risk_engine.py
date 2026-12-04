import unittest
from server.risk_engine import evaluate_order_candidate


class RiskEngineTests(unittest.TestCase):
    def setUp(self):
        self.account = {
            "environment": "demo", "server": "FBS-Demo",
            "terminal_connected": True, "heartbeat_age_seconds": 3,
            "currency": "USD", "equity": 20000, "day_start_equity": 20000,
            "free_margin": 10000, "open_positions": 0,
        }
        self.settings = {
            "live_trading_enabled": False, "starting_balance_amount": 10,
            "starting_balance_currency": "USD", "risk_per_trade_pct": 1,
            "daily_loss_limit_pct": 2, "max_open_positions": 2,
        }
        self.signal = {
            "symbol": "EURUSD", "side": "buy", "entry_price": 1.1,
            "stop_loss": 1.0999, "take_profit": 1.102,
            "spread_points": 10, "max_spread_points": 25,
            "quote_age_seconds": 1,
        }
        self.symbol = {
            "trade_allowed": True, "tick_size": 0.00001,
            "tick_value_account_currency": 1, "volume_min": 0.01,
            "volume_max": 100, "volume_step": 0.01,
            "margin_per_lot": 100,
        }

    def test_sizes_from_ten_dollar_allocation_not_twenty_thousand_account_equity(self):
        result = evaluate_order_candidate(self.account, self.settings, self.signal, self.symbol)
        self.assertEqual(result["status"], "risk_check_passed")
        self.assertEqual(result["risk_budget"], 0.1)
        self.assertEqual(result["risk_capital"], 10.0)
        self.assertEqual(result["volume"], 0.01)
        self.assertFalse(result["execution_enabled"])

    def test_accepts_risk_above_one_percent(self):
        self.settings["risk_per_trade_pct"] = 2
        result = evaluate_order_candidate(self.account, self.settings, self.signal, self.symbol)
        self.assertEqual(result["status"], "risk_check_passed")
        self.assertEqual(result["risk_budget"], 0.2)
        self.assertEqual(result["volume"], 0.02)
        self.assertFalse(result["execution_enabled"])

    def test_accepts_five_percent_risk_ceiling(self):
        self.settings["risk_per_trade_pct"] = 5
        self.settings["daily_loss_limit_pct"] = 20
        result = evaluate_order_candidate(self.account, self.settings, self.signal, self.symbol)
        self.assertEqual(result["status"], "risk_check_passed")
        self.assertEqual(result["risk_budget"], 0.5)

    def test_rejects_risk_above_five_percent(self):
        self.settings["risk_per_trade_pct"] = 5.01
        self.assertEqual(evaluate_order_candidate(self.account, self.settings, self.signal, self.symbol)["reason"], "risk_settings_out_of_range")

    def test_rejects_minimum_lot_that_exceeds_risk_budget(self):
        self.signal["stop_loss"] = 1.099
        result = evaluate_order_candidate(self.account, self.settings, self.signal, self.symbol)
        self.assertEqual(result["reason"], "minimum_lot_exceeds_risk_budget")

    def test_rejects_non_demo_account(self):
        self.account["environment"] = "live"
        self.assertEqual(evaluate_order_candidate(self.account, self.settings, self.signal, self.symbol)["reason"], "demo_account_required")

    def test_rejects_stale_heartbeat(self):
        self.account["heartbeat_age_seconds"] = 46
        self.assertEqual(evaluate_order_candidate(self.account, self.settings, self.signal, self.symbol)["reason"], "stale_heartbeat")

    def test_rejects_currency_mismatch_without_conversion(self):
        self.settings["starting_balance_currency"] = "NGN"
        self.assertEqual(evaluate_order_candidate(self.account, self.settings, self.signal, self.symbol)["reason"], "allocation_currency_mismatch")

    def test_enforces_daily_loss_cap_against_allocation(self):
        self.account["equity"] = 9.79
        self.account["day_start_equity"] = 10
        self.assertEqual(evaluate_order_candidate(self.account, self.settings, self.signal, self.symbol)["reason"], "daily_loss_lockout")

    def test_enforces_open_position_limit(self):
        self.account["open_positions"] = 2
        self.assertEqual(evaluate_order_candidate(self.account, self.settings, self.signal, self.symbol)["reason"], "maximum_open_positions_reached")

    def test_rejects_bad_stop_loss_direction(self):
        self.signal["stop_loss"] = 1.1001
        self.assertEqual(evaluate_order_candidate(self.account, self.settings, self.signal, self.symbol)["reason"], "invalid_buy_stop_or_target")

    def test_margin_is_capped_by_configured_allocation(self):
        self.symbol["margin_per_lot"] = 100000
        self.assertEqual(evaluate_order_candidate(self.account, self.settings, self.signal, self.symbol)["reason"], "margin_exceeds_available_allocation")


if __name__ == "__main__":
    unittest.main()
