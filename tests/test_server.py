import json
import math
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import server
from market_data import AkShareProvider, MarketDataError, TushareProvider, _records, run_backtest


class WatchlistDatabaseTests(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.database_path_patch = patch.object(
            server, "DB_PATH", Path(self.temporary_directory.name) / "watchlist.sqlite3"
        )
        self.database_path_patch.start()
        server.initialize_database()
        self.http_server = server.ThreadingHTTPServer(("127.0.0.1", 0), server.RequestHandler)
        self.thread = threading.Thread(target=self.http_server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.http_server.server_port}/api/watchlist"

    def tearDown(self):
        self.http_server.shutdown()
        self.http_server.server_close()
        self.thread.join(timeout=2)
        self.database_path_patch.stop()
        self.temporary_directory.cleanup()

    def request(self, method="GET", body=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        request = urllib.request.Request(
            self.url,
            data=data,
            method=method,
            headers={"Content-Type": "application/json"} if data is not None else {},
        )
        with urllib.request.urlopen(request) as response:
            return response.status, json.loads(response.read().decode("utf-8"))

    def request_market(self, path):
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.http_server.server_port}{path}"
        )
        with urllib.request.urlopen(request) as response:
            return response.status, json.loads(response.read().decode("utf-8"))

    def test_seeded_watchlist_is_read_in_position_order(self):
        status, items = self.request()

        self.assertEqual(status, 200)
        self.assertTrue(items["seeded"])
        self.assertEqual(
            [item["code"] for item in items["items"]],
            [item[0] for item in server.DEFAULT_WATCHLIST],
        )

    def test_saved_watchlist_survives_database_reinitialization(self):
        replacement = [{"code": "000001.SZ", "name": "平安银行"}]

        status, result = self.request("PUT", replacement)
        server.initialize_database()
        get_status, items = self.request()

        self.assertEqual((status, result), (200, {"saved": 1}))
        self.assertEqual(get_status, 200)
        self.assertEqual(items, {"items": replacement, "seeded": False})

    def test_invalid_watchlist_is_rejected_without_changing_database(self):
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request("PUT", [{"code": "bad-code", "name": "invalid"}])

        self.assertEqual(error.exception.code, 400)
        error.exception.close()
        _, items = self.request()
        self.assertEqual(len(items["items"]), len(server.DEFAULT_WATCHLIST))

    def test_empty_watchlist_stays_empty_after_restart(self):
        self.request("PUT", [])
        server.initialize_database()

        _, items = self.request()

        self.assertEqual(items, {"items": [], "seeded": False})

    def test_market_routes_use_configured_provider(self):
        class FakeProvider:
            name = "Fake"
            is_realtime = False

            def quotes(self, codes):
                return {"provider": self.name, "realtime": self.is_realtime, "quotes": codes}

            def search(self, query):
                return [{"code": query}]

            def history(self, code, period):
                if period == "5Y":
                    prices = [100 - index for index in range(15)] + list(range(86, 111))
                    return {
                        "series": [
                            {"label": str(index), "close": price, "value": price}
                            for index, price in enumerate(prices)
                        ]
                    }
                return {"code": code, "period": period}

            def fundamentals(self, code):
                return {"code": code, "pe": 12.5, "pb": 1.8}

            def market_activity(self):
                return {"provider": self.name, "industry_heat": {"available": True, "data": []}}

        with patch.object(server, "get_market_provider", return_value=FakeProvider()):
            quote_status, quotes = self.request_market("/api/market/quotes?codes=000001.SH")
            search_status, search = self.request_market("/api/market/search?q=600519")
            history_status, history = self.request_market(
                "/api/market/history?code=600519.SH&range=1M"
            )
            fundamentals_status, fundamentals = self.request_market(
                "/api/market/fundamentals?codes=600519.SH"
            )
            activity_status, activity = self.request_market("/api/market/activity")
            provider_status, provider = self.request_market("/api/market/provider")
            backtest_status, backtest = self.request_market(
                "/api/market/backtest?code=600519.SH&entry=rsi14&exit=rsi14&entry_value=30&exit_value=70&cost_bps=10"
            )

        self.assertEqual(quote_status, 200)
        self.assertEqual(quotes["quotes"], ["000001.SH"])
        self.assertEqual(search_status, 200)
        self.assertEqual(search["results"], [{"code": "600519"}])
        self.assertEqual(history_status, 200)
        self.assertEqual(history, {"code": "600519.SH", "period": "1M"})
        self.assertEqual(fundamentals_status, 200)
        self.assertTrue(fundamentals["items"][0]["available"])
        self.assertEqual(fundamentals["items"][0]["pe"], 12.5)
        self.assertEqual(activity_status, 200)
        self.assertEqual(activity["provider"], "Fake")
        self.assertEqual(provider_status, 200)
        self.assertEqual(provider, {"provider": "Fake", "realtime": False})
        self.assertEqual(backtest_status, 200)
        self.assertGreater(backtest["trades"], 0)
        self.assertGreater(backtest["total_return"], 0)
        self.assertIn("收盘信号", backtest["assumption"])

    def test_invalid_provider_configuration_returns_json_error(self):
        with patch.object(
            server, "get_market_provider", side_effect=server.MarketDataError("invalid provider")
        ):
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.request_market("/api/market/provider")

        self.assertEqual(error.exception.code, 502)
        self.assertEqual(
            json.loads(error.exception.read().decode("utf-8")),
            {"error": "invalid provider"},
        )
        error.exception.close()


class MarketDataNormalizationTests(unittest.TestCase):
    class FakeFrame:
        def __init__(self, rows):
            self.rows = rows

        def to_dict(self, orient):
            if orient != "records":
                raise AssertionError("Expected records orientation")
            return self.rows

    def make_provider(self, ak):
        provider = AkShareProvider.__new__(AkShareProvider)
        provider.ak = ak
        provider._cache = {}
        provider._lock = threading.Lock()
        provider._key_locks = {}
        provider._activity_workers = {}
        return provider

    def test_provider_records_convert_missing_values_before_json_encoding(self):
        class FakeFrame:
            def to_dict(self, orient):
                self.orient = orient
                return [{"value": 4, "missing": math.nan}]

        self.assertEqual(_records(FakeFrame()), [{"value": 4, "missing": None}])

    def test_akshare_cache_allows_independent_provider_requests_in_parallel(self):
        provider = self.make_provider(SimpleNamespace())
        barrier = threading.Barrier(2)

        def loader():
            barrier.wait(timeout=2)
            return "loaded"

        with ThreadPoolExecutor(max_workers=2) as executor:
            results = [
                executor.submit(provider._cached, key, loader)
                for key in ("first", "second")
            ]
            self.assertEqual([result.result(timeout=3) for result in results], ["loaded", "loaded"])

    def test_akshare_quotes_use_per_stock_snapshot_and_watchlist_turnover(self):
        class FakeAk:
            @staticmethod
            def index_zh_spot_em(symbol):
                return MarketDataNormalizationTests.FakeFrame([{
                    "代码": "000001",
                    "最新价": 3000,
                    "涨跌额": 5,
                    "涨跌幅": 0.1,
                    "成交额": 999999,
                }])

            @staticmethod
            def stock_bid_ask_em(symbol):
                return MarketDataNormalizationTests.FakeFrame([
                    {"item": "最新", "value": "1500"},
                    {"item": "涨跌", "value": "1"},
                    {"item": "涨幅", "value": "0.1"},
                    {"item": "金额", "value": "123456"},
                    {"item": "总手", "value": "100"},
                ])

            @staticmethod
            def stock_zh_a_hist_em(**kwargs):
                return MarketDataNormalizationTests.FakeFrame([
                    {"日期": "2025-01-03"},
                    {"日期": "2025-01-02"},
                ])

        result = self.make_provider(FakeAk()).quotes(["000001.SH", "600519.SH"])

        self.assertEqual(result["market_turnover"], 123456)
        self.assertEqual(result["market_date"], "2025-01-03")
        stock_quote = next(item for item in result["quotes"] if item["code"] == "600519.SH")
        self.assertEqual(stock_quote["volume"], 10000)
        self.assertEqual(stock_quote["amount"], 123456)

    def test_akshare_search_matches_pinyin_initials(self):
        provider = self.make_provider(SimpleNamespace())
        provider._stock_directory = lambda: self.FakeFrame([
            {"code": "600519", "name": "贵州茅台"},
        ])

        self.assertEqual(provider.search("gzmt")[0]["code"], "600519")

    def test_akshare_history_normalizes_volume_to_shares(self):
        class FakeAk:
            @staticmethod
            def stock_zh_a_hist_em(**kwargs):
                return MarketDataNormalizationTests.FakeFrame([
                    {
                        "日期": "2025-01-02",
                        "开盘": 10,
                        "最高": 11,
                        "最低": 9,
                        "收盘": 10.5,
                        "成交量": 100,
                    },
                ])

        result = self.make_provider(FakeAk()).history("600519.SH", "1M")

        self.assertEqual(result["series"][0]["volume"], 10000)

    def test_akshare_fundamentals_normalize_latest_and_annual_rows(self):
        calls = {}

        class FakeAk:
            @staticmethod
            def stock_value_em(symbol):
                calls["valuation_symbol"] = symbol
                return MarketDataNormalizationTests.FakeFrame([
                    {"数据日期": "2024-01-01", "PE(TTM)": 20, "市净率": 2},
                    {"数据日期": "2025-01-01", "PE(TTM)": 12.5, "市净率": 1.8},
                ])

            @staticmethod
            def stock_financial_analysis_indicator_em(symbol, indicator):
                calls["financial_symbol"] = symbol
                calls["indicator"] = indicator
                return MarketDataNormalizationTests.FakeFrame([
                    {"REPORT_DATE": "2025-06-30 00:00:00", "ROEJQ": 10.1, "TOTALOPERATEREVETZ": 18},
                    {"REPORT_DATE": "2024-12-31 00:00:00", "ROEJQ": 11},
                    {"REPORT_DATE": "2023-12-31 00:00:00", "ROE_DILUTED": 10},
                ])

            @staticmethod
            def stock_balance_sheet_by_report_em(symbol):
                calls["balance_symbol"] = symbol
                return MarketDataNormalizationTests.FakeFrame([
                    {"REPORT_DATE": "2025-06-30 00:00:00", "TOTAL_ASSETS": 400, "TOTAL_LIABILITIES": 100},
                ])

            @staticmethod
            def stock_dividend_cninfo(symbol):
                return MarketDataNormalizationTests.FakeFrame([
                    {"实施方案公告日期": "2023-01-01"},
                    {"实施方案公告日期": "2024-01-01"},
                ])

        result = self.make_provider(FakeAk()).fundamentals("600519.SH")

        self.assertEqual(calls, {
            "valuation_symbol": "600519",
            "financial_symbol": "600519.SH",
            "indicator": "按报告期",
            "balance_symbol": "SH600519",
        })
        self.assertEqual(result["pe"], 12.5)
        self.assertEqual(result["pb"], 1.8)
        self.assertEqual(result["roe"], 10.1)
        self.assertEqual(result["revenue_growth"], 18)
        self.assertEqual(result["debt_ratio"], 25)
        self.assertEqual(result["annual_roe"], [
            {"year": "2024", "roe": 11.0},
            {"year": "2023", "roe": 10.0},
        ])
        self.assertEqual(result["dividends"][0]["实施方案公告日期"], "2024-01-01")

    def test_akshare_activity_limits_northbound_history_and_surfaces_feed_errors(self):
        class FakeAk:
            @staticmethod
            def stock_board_industry_name_em():
                return MarketDataNormalizationTests.FakeFrame([])

            @staticmethod
            def stock_fund_flow_industry_ths(symbol):
                raise RuntimeError("upstream unavailable")

            @staticmethod
            def stock_hsgt_hist_em(symbol):
                return MarketDataNormalizationTests.FakeFrame([
                    {"日期": f"2025-01-{index:02}", "当日成交净买额": index}
                    for index in range(1, 101)
                ])

            @staticmethod
            def stock_lhb_detail_em(start_date, end_date):
                return MarketDataNormalizationTests.FakeFrame([
                    {"上榜日": "2025-01-01"},
                    {"上榜日": "2025-01-03"},
                ])

        result = self.make_provider(FakeAk()).market_activity()

        self.assertEqual(len(result["northbound"]["data"]), 60)
        self.assertEqual(result["northbound"]["data"][-1]["当日成交净买额"], 100)
        self.assertFalse(result["industry_flow"]["available"])
        self.assertIn("upstream unavailable", result["industry_flow"]["error"])
        self.assertEqual(result["dragon_tiger"]["data"][0]["上榜日"], "2025-01-03")

    def test_akshare_quote_uses_normalized_market_fields(self):
        quote = AkShareProvider._format_quote(
            "600519.SH",
            "贵州茅台",
            {
                "最新价": "1500.5",
                "涨跌额": "-2.5",
                "涨跌幅": "-0.17",
                "成交额": "123456789",
                "今开": "1502",
                "最高": "1510",
                "最低": "1495",
                "昨收": "1503",
            },
            123,
        )

        self.assertEqual(
            quote,
            {
                "code": "600519.SH",
                "name": "贵州茅台",
                "price": 1500.5,
                "change": -2.5,
                "pct_change": -0.17,
                "amount": 123456789.0,
                "volume": None,
                "turnover_rate": None,
                "open": 1502.0,
                "high": 1510.0,
                "low": 1495.0,
                "prev_close": 1503.0,
                "timestamp": 123,
            },
        )

    def test_tushare_quote_converts_amount_to_yuan(self):
        quote = TushareProvider._format_quote(
            "600519.SH",
            "贵州茅台",
            {
                "close": 1500.5,
                "change": -2.5,
                "pct_chg": -0.17,
                "amount": 123456.789,
                "open": 1502,
                "high": 1510,
                "low": 1495,
                "pre_close": 1503,
            },
            "20251127",
        )

        self.assertEqual(quote["code"], "600519.SH")
        self.assertEqual(quote["price"], 1500.5)
        self.assertEqual(quote["pct_change"], -0.17)
        self.assertEqual(quote["amount"], 123456789.0)
        self.assertEqual(quote["timestamp"], 1764237600)

    def test_rsi_backtest_executes_on_following_bar_and_returns_metrics(self):
        prices = [100 - index for index in range(15)] + list(range(86, 111))
        bars = [
            {"label": str(index), "close": price, "value": price}
            for index, price in enumerate(prices)
        ]

        result = run_backtest(bars, "rsi14", "rsi14", 30, 70, 10)

        self.assertGreater(result["trades"], 0)
        self.assertGreater(result["total_return"], 0)
        self.assertGreater(result["benchmark_return"], 0)
        self.assertEqual(len(result["series"]), len(bars))
        self.assertIn("下一交易日收盘", result["assumption"])

    def test_backtest_rejects_unrecognized_rules(self):
        bars = [{"close": 100, "value": 100} for _ in range(30)]

        with self.assertRaises(MarketDataError):
            run_backtest(bars, "python", "rsi14", 30, 70)


if __name__ == "__main__":
    unittest.main()
