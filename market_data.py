import math
import os
import re
import threading
import time
from datetime import date, datetime, time as datetime_time, timedelta
from zoneinfo import ZoneInfo


SHANGHAI = ZoneInfo("Asia/Shanghai")
INDEX_CODES = {
    "000001.SH": ("000001", "上证指数"),
    "399001.SZ": ("399001", "深证成指"),
    "399006.SZ": ("399006", "创业板指"),
}
RANGE_DAYS = {"1W": 7, "1M": 31, "3M": 93, "1Y": 366, "3Y": 1095, "5Y": 1825}


class MarketDataError(Exception):
    pass


def _number(value):
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if math.isfinite(result) else None


def _records(frame):
    if frame is None:
        return []
    return [
        {str(key): _json_value(value) for key, value in row.items()}
        for row in frame.to_dict(orient="records")
    ]


def _json_value(value):
    if value is None or str(value) in {"<NA>", "NaT", "nan", "None"}:
        return None
    if hasattr(value, "item"):
        value = value.item()
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {str(key): _json_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_value(item) for item in value]
    if isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def _first_value(row, *keys):
    for key in keys:
        value = row.get(key)
        if value is not None and str(value).strip() not in {"", "nan", "None", "--"}:
            return value
    return None


def _iso_now():
    return datetime.now(SHANGHAI).replace(microsecond=0).isoformat()


def _timestamp_for_trade_date(value, hour=15):
    trade_date = datetime.strptime(str(value), "%Y%m%d").date()
    return int(datetime.combine(trade_date, datetime_time(hour, 0), SHANGHAI).timestamp())


def _pinyin_initials(value):
    try:
        from pypinyin import Style, lazy_pinyin
    except ImportError as error:
        raise MarketDataError("缺少 pypinyin 依赖，请按 README 安装 requirements.txt") from error
    return "".join(lazy_pinyin(value, style=Style.FIRST_LETTER)).upper()


class AkShareProvider:
    name = "AKShare"
    is_realtime = True

    def __init__(self):
        try:
            import akshare
        except ImportError as error:
            raise MarketDataError("未安装 AkShare，请运行 py -3 -m pip install -r requirements.txt") from error
        self.ak = akshare
        self._cache = {}
        self._lock = threading.Lock()
        self._key_locks = {}
        self._activity_workers = {}

    def _cached(self, key, loader, ttl=20):
        with self._lock:
            now = time.monotonic()
            cached = self._cache.get(key)
            if cached and now - cached[0] < ttl:
                return cached[1]
            key_lock = self._key_locks.setdefault(key, threading.Lock())
        with key_lock:
            with self._lock:
                cached = self._cache.get(key)
                if cached and time.monotonic() - cached[0] < ttl:
                    return cached[1]
            try:
                result = loader()
            except Exception as error:
                raise MarketDataError(f"AKShare {key} 数据请求失败：{error}") from error
            with self._lock:
                self._cache[key] = (time.monotonic(), result)
            return result

    def _stock_spot(self):
        return self._cached("A股实时行情", self.ak.stock_zh_a_spot_em, ttl=300)

    def _stock_directory(self):
        try:
            return self._cached("沪深A股代码名称", self.ak.stock_info_a_code_name, ttl=86400)
        except MarketDataError:
            return self._stock_spot()

    def _index_spot(self):
        return self._cached(
            "指数实时行情",
            lambda: self.ak.index_zh_spot_em(symbol="沪深重要指数"),
            ttl=20,
        )

    def _latest_market_date(self, codes):
        symbol = next(
            (code.split(".")[0] for code in codes if code not in INDEX_CODES),
            None,
        )
        if symbol is None:
            return None
        end = datetime.now(SHANGHAI).date()
        frame = self._cached(
            f"{symbol}最近交易日",
            lambda: self.ak.stock_zh_a_hist_em(
                symbol=symbol,
                period="daily",
                start_date=(end - timedelta(days=14)).strftime("%Y%m%d"),
                end_date=end.strftime("%Y%m%d"),
                adjust="",
            ),
            ttl=300,
        )
        dates = []
        for row in _records(frame):
            value = str(_first_value(row, "日期", "date", "trade_date") or "")
            digits = re.sub(r"\D", "", value)
            if len(digits) >= 8:
                dates.append(f"{digits[:4]}-{digits[4:6]}-{digits[6:8]}")
        return max(dates) if dates else None

    @staticmethod
    def _format_quote(code, name, row, timestamp):
        return {
            "code": code,
            "name": str(name),
            "price": _number(row.get("最新价")),
            "change": _number(row.get("涨跌额")),
            "pct_change": _number(row.get("涨跌幅")),
            "amount": _number(row.get("成交额")),
            "volume": _number(row.get("成交量")),
            "turnover_rate": _number(row.get("换手率")),
            "open": _number(row.get("今开")),
            "high": _number(row.get("最高")),
            "low": _number(row.get("最低")),
            "prev_close": _number(row.get("昨收")),
            "timestamp": timestamp,
        }

    def quotes(self, codes):
        index_rows = {
            str(row.get("代码", "")).zfill(6): row
            for row in _records(self._index_spot())
        }
        timestamp = int(datetime.now(SHANGHAI).timestamp())
        quotes = []
        for code in codes:
            if code in INDEX_CODES:
                market_code, name = INDEX_CODES[code]
                row = index_rows.get(market_code)
                if row is not None:
                    quotes.append(self._format_quote(code, name, row, timestamp))
                continue
            symbol = code.split(".")[0]
            frame = self._cached(
                f"{symbol}盘口行情",
                lambda symbol=symbol: self.ak.stock_bid_ask_em(symbol=symbol),
                ttl=15,
            )
            fields = {
                str(row.get("item")): row.get("value")
                for row in _records(frame)
            }
            row = {
                "最新价": fields.get("最新"),
                "涨跌额": fields.get("涨跌"),
                "涨跌幅": fields.get("涨幅"),
                "成交额": fields.get("金额"),
                "成交量": (_number(fields.get("总手")) or 0) * 100,
                "换手率": fields.get("换手"),
                "今开": fields.get("今开"),
                "最高": fields.get("最高"),
                "最低": fields.get("最低"),
                "昨收": fields.get("昨收"),
            }
            if _number(row["最新价"]) is not None:
                quotes.append(self._format_quote(code, symbol, row, timestamp))

        turnover = sum(
            _number(quote["amount"]) or 0
            for quote in quotes
            if quote["code"] not in INDEX_CODES
        )
        market_date_error = None
        try:
            market_date = self._latest_market_date(codes)
        except MarketDataError as error:
            market_date = None
            market_date_error = str(error)
        return {
            "provider": self.name,
            "realtime": self.is_realtime,
            "updated_at": _iso_now(),
            "market_date": market_date,
            "market_date_error": market_date_error,
            "market_turnover": turnover,
            "quotes": quotes,
        }

    def search(self, query):
        normalized_query = query.strip().upper()
        matches = []
        for row in _records(self._stock_directory()):
            code = str(_first_value(row, "代码", "code") or "").zfill(6)
            name = str(_first_value(row, "名称", "name") or "")
            if not re.fullmatch(r"\d{6}", code) or not name:
                continue
            initials = _pinyin_initials(name)
            if (
                normalized_query in code
                or normalized_query in name.upper()
                or normalized_query in initials
            ):
                exchange = "SH" if code.startswith(("5", "6", "9")) else "SZ"
                matches.append({
                    "code": code,
                    "name": name,
                    "pinyin": initials,
                    "market": "沪A" if exchange == "SH" else "深A",
                    "exchange": exchange,
                })
        matches.sort(
            key=lambda item: (
                not item["code"].startswith(normalized_query),
                item["name"] != query,
                item["code"],
            )
        )
        return matches[:10]

    def history(self, code, period):
        symbol = code.split(".")[0]
        end = datetime.now(SHANGHAI).date()
        start = end - timedelta(days=RANGE_DAYS.get(period, 7))
        start_text = start.strftime("%Y%m%d")
        end_text = end.strftime("%Y%m%d")
        try:
            if period == "1D":
                frame = self.ak.stock_zh_a_hist_min_em(
                    symbol=symbol,
                    period="1",
                    adjust="",
                )
                date_column = "时间"
            else:
                frame = self.ak.stock_zh_a_hist_em(
                    symbol=symbol,
                    period="daily",
                    start_date=start_text,
                    end_date=end_text,
                    adjust="",
                )
                date_column = "日期"
        except Exception as error:
            raise MarketDataError(f"AKShare {code} 历史行情请求失败：{error}") from error

        series = []
        for row in _records(frame):
            label = str(row.get(date_column, ""))
            close = _number(_first_value(row, "收盘", "close"))
            if label and close is not None:
                series.append({
                    "label": label,
                    "value": close,
                    "open": _number(_first_value(row, "开盘", "open")) or close,
                    "high": _number(_first_value(row, "最高", "high")) or close,
                    "low": _number(_first_value(row, "最低", "low")) or close,
                    "close": close,
                    "volume": (_number(_first_value(row, "成交量", "volume")) or 0) * 100,
                })
        if not series:
            raise MarketDataError(f"AKShare 没有返回 {code} 的 {period} 历史行情")
        return {"provider": self.name, "intraday": period == "1D", "series": series}

    def fundamentals(self, code):
        symbol = code.split(".")[0]
        try:
            valuation = _records(self._cached(
                f"{symbol}估值",
                lambda: self.ak.stock_value_em(symbol=symbol),
                ttl=3600,
            ))
            financial = _records(self._cached(
                f"{symbol}财务指标",
                lambda: self.ak.stock_financial_analysis_indicator_em(
                    symbol=code,
                    indicator="按报告期",
                ),
                ttl=3600,
            ))
            market = "SH" if code.endswith(".SH") else "SZ"
            balance_sheet = _records(self._cached(
                f"{symbol}资产负债表",
                lambda: self.ak.stock_balance_sheet_by_report_em(symbol=f"{market}{symbol}"),
                ttl=3600,
            ))
        except Exception as error:
            raise MarketDataError(f"AKShare {code} 基本面数据请求失败：{error}") from error
        valuation.sort(key=lambda row: str(_first_value(row, "数据日期", "日期")), reverse=True)
        financial.sort(key=lambda row: str(_first_value(row, "REPORT_DATE", "日期", "date", "报告期")), reverse=True)
        balance_sheet.sort(key=lambda row: str(row.get("REPORT_DATE", "")), reverse=True)
        latest_valuation = valuation[0] if valuation else {}
        latest_financial = financial[0] if financial else {}
        annual_roe = {}
        for row in financial:
            report_date = str(_first_value(row, "REPORT_DATE", "日期", "date", "报告期") or "")
            report_year_end = report_date[:10]
            if not (report_year_end.endswith("12-31") or report_year_end.endswith("1231")):
                continue
            roe = _number(_first_value(
                row,
                "ROE_DILUTED",
                "ROEJQ",
                "净资产收益率(%)",
                "净资产收益率",
                "roe",
            ))
            if len(report_date) >= 4 and roe is not None:
                year = report_year_end[:4]
                if year not in annual_roe:
                    annual_roe[year] = roe
        latest_balance = balance_sheet[0] if balance_sheet else {}
        total_assets = _number(latest_balance.get("TOTAL_ASSETS"))
        total_liabilities = _number(latest_balance.get("TOTAL_LIABILITIES"))
        debt_ratio = (
            total_liabilities / total_assets * 100
            if total_assets and total_liabilities is not None
            else None
        )
        dividends = []
        dividend_loader = getattr(self.ak, "stock_dividend_cninfo", None)
        dividends_available = callable(dividend_loader)
        dividends_error = None
        if callable(dividend_loader):
            try:
                dividends = _records(self._cached(
                    f"{symbol}分红",
                    lambda: dividend_loader(symbol=symbol),
                    ttl=3600,
                ))
                dividends.sort(
                    key=lambda row: str(_first_value(
                        row,
                        "实施方案公告日期",
                        "公告日期",
                        "ann_date",
                    ) or ""),
                    reverse=True,
                )
            except Exception as error:
                dividends_available = False
                dividends_error = f"AKShare 分红数据暂不可用：{error}"
        return {
            "code": code,
            "provider": self.name,
            "pe": _number(_first_value(latest_valuation, "PE(TTM)", "pe_ttm", "pe")),
            "pb": _number(_first_value(latest_valuation, "市净率", "pb")),
            "roe": _number(_first_value(
                latest_financial,
                "ROE_DILUTED",
                "ROEJQ",
                "净资产收益率(%)",
                "净资产收益率",
                "roe",
            )),
            "revenue_growth": _number(_first_value(latest_financial, "TOTALOPERATEREVETZ", "营业总收入同比增长率(%)", "营业收入同比增长率")),
            "debt_ratio": debt_ratio,
            "annual_roe": [
                {"year": year, "roe": annual_roe[year]}
                for year in sorted(annual_roe, reverse=True)[:5]
            ],
            "dividends": dividends[:8],
            "dividends_available": dividends_available,
            "dividends_error": dividends_error,
        }

    def market_activity(self):
        def load(label, function, timeout=None, **kwargs):
            if not callable(function):
                return {"available": False, "data": [], "error": f"{label}当前数据源未提供"}

            def fetch():
                try:
                    result["data"] = _records(self._cached(
                        f"市场活动:{label}",
                        lambda: function(**kwargs),
                        ttl=300,
                    ))
                except Exception as error:
                    result["error"] = f"{label}暂不可用：{error}"
                finally:
                    completed.set()

            result = {}
            completed = threading.Event()
            if timeout is None:
                fetch()
            else:
                with self._lock:
                    previous = self._activity_workers.get(label)
                    if previous is not None and not previous.is_set():
                        return {
                            "available": False,
                            "data": [],
                            "error": f"{label}请求仍在处理中，请稍后刷新",
                        }
                    self._activity_workers[label] = completed
                threading.Thread(target=fetch, daemon=True).start()
                if not completed.wait(timeout):
                    return {
                        "available": False,
                        "data": [],
                        "error": f"{label}请求超时，数据源暂不可用",
                    }

            if "error" in result:
                return {"available": False, "data": [], "error": result["error"]}
            return {"available": True, "data": result["data"]}

        today = datetime.now(SHANGHAI).date().strftime("%Y%m%d")
        northbound = load(
            "北向资金",
            getattr(self.ak, "stock_hsgt_hist_em", None),
            symbol="北向资金",
        )
        if northbound["available"]:
            northbound["data"] = northbound["data"][-60:]
        dragon_tiger = load(
            "龙虎榜",
            getattr(self.ak, "stock_lhb_detail_em", None),
            start_date=(datetime.now(SHANGHAI).date() - timedelta(days=14)).strftime("%Y%m%d"),
            end_date=today,
        )
        if dragon_tiger["available"]:
            dragon_tiger["data"].sort(
                key=lambda row: str(_first_value(row, "上榜日", "日期", "trade_date") or ""),
                reverse=True,
            )
        return {
            "provider": self.name,
            "industry_heat": load("行业热度", getattr(self.ak, "stock_board_industry_name_em", None)),
            "industry_flow": load(
                "行业资金流向",
                getattr(self.ak, "stock_fund_flow_industry_ths", None),
                timeout=8,
                symbol="即时",
            ),
            "northbound": northbound,
            "dragon_tiger": dragon_tiger,
            "updated_at": _iso_now(),
        }


class TushareProvider:
    name = "Tushare"
    is_realtime = False

    def __init__(self):
        token = os.environ.get("TUSHARE_TOKEN", "").strip()
        if not token:
            raise MarketDataError("使用 Tushare 前，请先设置 TUSHARE_TOKEN 环境变量")
        try:
            import tushare
            tushare.set_token(token)
            self.pro = tushare.pro_api(token)
        except ImportError as error:
            raise MarketDataError("未安装 Tushare，请运行 py -3 -m pip install tushare") from error
        except Exception as error:
            raise MarketDataError(f"初始化 Tushare 失败：{error}") from error
        self._snapshot = None
        self._snapshot_at = 0
        self._lock = threading.Lock()

    def _load_snapshot(self):
        with self._lock:
            if self._snapshot and time.monotonic() - self._snapshot_at < 60:
                return self._snapshot
            end = datetime.now(SHANGHAI).date()
            start = end - timedelta(days=14)
            try:
                calendar = self.pro.trade_cal(
                    exchange="SSE",
                    start_date=start.strftime("%Y%m%d"),
                    end_date=end.strftime("%Y%m%d"),
                    is_open="1",
                    fields="cal_date",
                )
                trade_dates = sorted(calendar["cal_date"].astype(str).tolist(), reverse=True)
                stocks = None
                trade_date = None
                for candidate in trade_dates:
                    stocks = self.pro.daily(trade_date=candidate)
                    if stocks is not None and not stocks.empty:
                        trade_date = candidate
                        break
                if trade_date is None:
                    raise MarketDataError("Tushare 暂无已发布的 A 股日线行情")
                indices = self.pro.index_daily(trade_date=trade_date)
                if indices is None:
                    raise MarketDataError("Tushare 暂无指数日线行情")
            except MarketDataError:
                raise
            except Exception as error:
                raise MarketDataError(f"Tushare 行情请求失败：{error}") from error

            self._snapshot = (stocks, indices, trade_date)
            self._snapshot_at = time.monotonic()
            return self._snapshot

    def _stock_basic(self):
        try:
            return self.pro.stock_basic(
                exchange="",
                list_status="L",
                fields="ts_code,symbol,name",
            )
        except Exception as error:
            raise MarketDataError(f"Tushare 证券列表请求失败：{error}") from error

    @staticmethod
    def _format_quote(code, name, row, trade_date):
        amount = _number(row.get("amount"))
        return {
            "code": code,
            "name": str(name),
            "price": _number(row.get("close")),
            "change": _number(row.get("change")),
            "pct_change": _number(row.get("pct_chg")),
            "amount": amount * 1000 if amount is not None else None,
            "volume": (_number(row.get("vol")) or 0) * 100,
            "turnover_rate": _number(row.get("turnover_rate")),
            "open": _number(row.get("open")),
            "high": _number(row.get("high")),
            "low": _number(row.get("low")),
            "prev_close": _number(row.get("pre_close")),
            "timestamp": _timestamp_for_trade_date(trade_date, hour=18),
        }

    def quotes(self, codes):
        stocks, indices, trade_date = self._load_snapshot()
        stock_rows = {
            str(row["ts_code"]): row
            for row in _records(stocks)
        }
        index_rows = {
            str(row["ts_code"]): row
            for row in _records(indices)
        }
        basic_rows = {
            str(row["ts_code"]): row
            for row in _records(self._stock_basic())
        }
        quotes = []
        for code in codes:
            row = index_rows.get(code)
            name = INDEX_CODES.get(code, (None, code))[1]
            if row is None:
                row = stock_rows.get(code)
                name = basic_rows.get(code, {}).get("name", code)
            if row is not None:
                quotes.append(self._format_quote(code, name, row, trade_date))
        turnover = sum((_number(row.get("amount")) or 0) * 1000 for row in stock_rows.values())
        trade_day = datetime.strptime(trade_date, "%Y%m%d").date().isoformat()
        return {
            "provider": self.name,
            "realtime": self.is_realtime,
            "updated_at": _iso_now(),
            "market_date": trade_day,
            "market_turnover": turnover,
            "quotes": quotes,
        }

    def search(self, query):
        normalized_query = query.strip().upper()
        matches = []
        for row in _records(self._stock_basic()):
            code = str(row.get("symbol", "")).zfill(6)
            ts_code = str(row.get("ts_code", ""))
            name = str(row.get("name", ""))
            initials = _pinyin_initials(name)
            if normalized_query in code or normalized_query in name.upper() or normalized_query in initials:
                exchange = "SH" if ts_code.endswith(".SH") else "SZ"
                matches.append({
                    "code": code,
                    "name": name,
                    "pinyin": initials,
                    "market": "沪A" if exchange == "SH" else "深A",
                    "exchange": exchange,
                })
        matches.sort(
            key=lambda item: (
                not item["code"].startswith(normalized_query),
                item["name"] != query,
                item["code"],
            )
        )
        return matches[:10]

    def history(self, code, period):
        if period == "1D":
            raise MarketDataError("Tushare 日线接口不提供盘中分时数据")
        end = datetime.now(SHANGHAI).date()
        start = end - timedelta(days=RANGE_DAYS.get(period, 7))
        args = {
            "ts_code": code,
            "start_date": start.strftime("%Y%m%d"),
            "end_date": end.strftime("%Y%m%d"),
        }
        try:
            if code in INDEX_CODES:
                frame = self.pro.index_daily(**args)
            else:
                frame = self.pro.daily(**args)
        except Exception as error:
            raise MarketDataError(f"Tushare {code} 历史行情请求失败：{error}") from error

        series = []
        for row in _records(frame):
            label = str(row.get("trade_date", ""))
            value = _number(row.get("close"))
            if label and value is not None:
                label = f"{label[:4]}-{label[4:6]}-{label[6:]}"
                series.append({
                    "label": label,
                    "value": value,
                    "open": _number(row.get("open")) or value,
                    "high": _number(row.get("high")) or value,
                    "low": _number(row.get("low")) or value,
                    "close": value,
                    "volume": (_number(row.get("vol")) or 0) * 100,
                })
        series.sort(key=lambda point: point["label"])
        if not series:
            raise MarketDataError(f"Tushare 没有返回 {code} 的 {period} 日线数据")
        return {"provider": self.name, "intraday": False, "series": series}

    def fundamentals(self, code):
        today = datetime.now(SHANGHAI).date()
        start = (today - timedelta(days=1900)).strftime("%Y%m%d")
        try:
            daily = self.pro.daily_basic(
                ts_code=code,
                start_date=(today - timedelta(days=30)).strftime("%Y%m%d"),
                end_date=today.strftime("%Y%m%d"),
                fields="ts_code,trade_date,pe_ttm,pb,turnover_rate",
            )
            finance = self.pro.fina_indicator(
                ts_code=code,
                start_date=start,
                end_date=today.strftime("%Y%m%d"),
                fields="ts_code,ann_date,end_date,roe,or_yoy,liab_to_assets",
            )
            dividends = self.pro.dividend(
                ts_code=code,
                fields="ts_code,ann_date,div_proc,cash_div_tax,record_date",
            )
        except Exception as error:
            raise MarketDataError(f"Tushare {code} 基本面数据请求失败：{error}") from error
        daily_rows = sorted(_records(daily), key=lambda row: str(row.get("trade_date", "")), reverse=True)
        finance_rows = sorted(_records(finance), key=lambda row: str(row.get("end_date", "")), reverse=True)
        annual_roe = {}
        for row in finance_rows:
            report_date = str(row.get("end_date", ""))
            if not report_date.endswith("1231"):
                continue
            year = report_date[:4]
            roe = _number(row.get("roe"))
            if len(year) == 4 and year not in annual_roe and roe is not None:
                annual_roe[year] = roe
        latest_daily = daily_rows[0] if daily_rows else {}
        latest_finance = finance_rows[0] if finance_rows else {}
        return {
            "code": code,
            "provider": self.name,
            "pe": _number(latest_daily.get("pe_ttm")),
            "pb": _number(latest_daily.get("pb")),
            "roe": _number(latest_finance.get("roe")),
            "revenue_growth": _number(latest_finance.get("or_yoy")),
            "debt_ratio": _number(latest_finance.get("liab_to_assets")),
            "annual_roe": [
                {"year": year, "roe": annual_roe[year]}
                for year in sorted(annual_roe, reverse=True)[:5]
            ],
            "dividends": _records(dividends)[:8],
        }

    def market_activity(self):
        raise MarketDataError("Tushare 当前适配器暂不提供板块资金、北向资金及龙虎榜数据")


def run_backtest(bars, entry_rule, exit_rule, entry_value, exit_value, cost_bps=10):
    if entry_rule not in {"sma20", "rsi14"} or exit_rule not in {"sma20", "rsi14"}:
        raise MarketDataError("回测规则无效")
    if not bars or len(bars) < 30:
        raise MarketDataError("历史日线不足，至少需要 30 个交易日")
    try:
        cost = float(cost_bps) / 10000
        entry_value = float(entry_value)
        exit_value = float(exit_value)
    except (TypeError, ValueError) as error:
        raise MarketDataError("回测参数必须为数字") from error
    if not 0 <= cost <= 0.02 or not math.isfinite(cost):
        raise MarketDataError("单边交易成本必须在 0 到 200 个基点之间")
    if not 0 < entry_value < 100 or not 0 < exit_value < 100:
        raise MarketDataError("指标阈值必须在 0 到 100 之间")

    closes = [_number(bar.get("close", bar.get("value"))) for bar in bars]
    if any(value is None or value <= 0 for value in closes):
        raise MarketDataError("历史价格包含无效数据")
    rsi_values = [None] * len(closes)
    average_gain = 0.0
    average_loss = 0.0
    for index in range(1, len(closes)):
        change = closes[index] - closes[index - 1]
        if index <= 14:
            average_gain += max(change, 0) / 14
            average_loss += max(-change, 0) / 14
        else:
            average_gain = (average_gain * 13 + max(change, 0)) / 14
            average_loss = (average_loss * 13 + max(-change, 0)) / 14
        if index >= 14:
            rsi_values[index] = 100 if average_loss == 0 else 100 - 100 / (1 + average_gain / average_loss)
    sma_values = [None] * len(closes)
    for index in range(19, len(closes)):
        sma_values[index] = sum(closes[index - 19:index + 1]) / 20

    def condition(rule, index, threshold, entering):
        indicator = rsi_values[index] if rule == "rsi14" else sma_values[index]
        if indicator is None:
            return False
        if rule == "rsi14":
            return indicator <= threshold if entering else indicator >= threshold
        previous = sma_values[index - 1] if index > 0 else None
        if previous is None:
            return False
        return (
            closes[index] > indicator and closes[index - 1] <= previous
            if entering
            else closes[index] < indicator and closes[index - 1] >= previous
        )

    equity = 1.0
    position = False
    entry_equity = None
    curve = []
    trade_returns = []
    pending_action = None
    for index, bar in enumerate(bars):
        if index and position:
            equity *= closes[index] / closes[index - 1]
        if pending_action == "buy" and not position:
            entry_equity = equity
            equity *= 1 - cost
            position = True
        elif pending_action == "sell" and position:
            equity *= 1 - cost
            trade_returns.append(equity / entry_equity - 1)
            position = False
            entry_equity = None
        pending_action = None
        curve.append({"label": bar.get("label", str(index)), "value": equity})
        if index + 1 < len(bars):
            if position and condition(exit_rule, index, exit_value, False):
                pending_action = "sell"
            elif not position and condition(entry_rule, index, entry_value, True):
                pending_action = "buy"
    if position:
        equity *= 1 - cost
        trade_returns.append(equity / entry_equity - 1)
        curve[-1]["value"] = equity
    peak = 1.0
    max_drawdown = 0.0
    for point in curve:
        peak = max(peak, point["value"])
        max_drawdown = max(max_drawdown, (peak - point["value"]) / peak if peak else 0)
    total_return = (equity - 1) * 100
    days = max(len(bars) / 252, 1 / 252)
    annualized = ((equity ** (1 / days)) - 1) * 100 if equity > 0 else -100
    return {
        "series": curve,
        "total_return": total_return,
        "annualized_return": annualized,
        "max_drawdown": max_drawdown * 100,
        "trades": len(trade_returns),
        "win_rate": (sum(value > 0 for value in trade_returns) / len(trade_returns) * 100) if trade_returns else None,
        "benchmark_return": (closes[-1] / closes[0] - 1) * 100,
        "start_date": bars[0].get("label"),
        "end_date": bars[-1].get("label"),
        "assumption": "仅做多、单标的全仓；收盘信号于下一交易日收盘成交；每笔买卖各计单边成本。",
    }


_provider = None
_provider_lock = threading.Lock()


def provider_name():
    name = os.environ.get("MARKET_DATA_PROVIDER", "akshare").strip().lower()
    if name not in {"akshare", "tushare"}:
        raise MarketDataError("MARKET_DATA_PROVIDER 只能设为 akshare 或 tushare")
    return name


def get_market_provider():
    global _provider
    name = provider_name()
    with _provider_lock:
        if _provider is None or _provider.name.lower() != name:
            _provider = AkShareProvider() if name == "akshare" else TushareProvider()
        return _provider
