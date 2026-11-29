import json
import os
import re
import sqlite3
import sys
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from market_data import MarketDataError, get_market_provider, run_backtest


WEB_ROOT = Path(__file__).resolve().parent
DEFAULT_WATCHLIST = [
    ("600519.SH", "贵州茅台"),
    ("300750.SZ", "宁德时代"),
    ("000858.SZ", "五粮液"),
    ("601318.SH", "中国平安"),
    ("002594.SZ", "比亚迪"),
    ("600036.SH", "招商银行"),
]


def database_path():
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
        return base / "AshareAnalysis" / "watchlist.sqlite3"
    base = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share"))
    return base / "a-share-analysis" / "watchlist.sqlite3"


DB_PATH = database_path()


@contextmanager
def connect_database():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DB_PATH, timeout=10)
    connection.row_factory = sqlite3.Row
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def initialize_database():
    with connect_database() as connection:
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS watchlist (
                code TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                position INTEGER NOT NULL UNIQUE
            )
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS app_metadata (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """
        )
        initialized = connection.execute(
            "SELECT value FROM app_metadata WHERE key = 'watchlist_initialized'"
        ).fetchone()
        if initialized is None:
            connection.executemany(
                "INSERT INTO watchlist (code, name, position) VALUES (?, ?, ?)",
                [(code, name, position) for position, (code, name) in enumerate(DEFAULT_WATCHLIST)],
            )
            connection.execute(
                "INSERT INTO app_metadata (key, value) VALUES ('watchlist_initialized', 'seed')"
            )


class RequestHandler(BaseHTTPRequestHandler):
    server_version = "AshareAnalysis/1.0"

    def send_json(self, status, value):
        body = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/api/health":
            self.send_json(200, {"ok": True, "database": "sqlite"})
            return
        if path.startswith("/api/market/"):
            self.handle_market_request(path, parse_qs(urlsplit(self.path).query))
            return
        if path == "/api/watchlist":
            try:
                with connect_database() as connection:
                    rows = connection.execute(
                        "SELECT code, name FROM watchlist ORDER BY position"
                    ).fetchall()
                    metadata = connection.execute(
                        "SELECT value FROM app_metadata WHERE key = 'watchlist_initialized'"
                    ).fetchone()
                self.send_json(
                    200,
                    {
                        "items": [dict(row) for row in rows],
                        "seeded": metadata is not None and metadata["value"] == "seed",
                    },
                )
            except sqlite3.Error:
                self.send_json(500, {"error": "读取 SQLite 自选数据库失败"})
            return
        self.serve_static(path)

    def handle_market_request(self, path, query):
        try:
            provider = get_market_provider()
            if path == "/api/market/provider":
                self.send_json(
                    200,
                    {
                        "provider": provider.name,
                        "realtime": provider.is_realtime,
                    },
                )
                return
            if path == "/api/market/quotes":
                codes = query.get("codes", [""])[0].split(",")
                if not codes or any(
                    not re.fullmatch(r"\d{6}\.(SH|SZ)", code)
                    for code in codes
                ) or len(codes) > 100:
                    self.send_json(400, {"error": "行情代码无效"})
                    return
                self.send_json(200, provider.quotes(codes))
                return
            if path == "/api/market/search":
                search = query.get("q", [""])[0].strip()
                if len(search) < 2 or len(search) > 30:
                    self.send_json(400, {"error": "搜索内容需要为 2 到 30 个字符"})
                    return
                self.send_json(200, {"results": provider.search(search)})
                return
            if path == "/api/market/history":
                code = query.get("code", [""])[0]
                period = query.get("range", ["1D"])[0]
                if not re.fullmatch(r"\d{6}\.(SH|SZ)", code):
                    self.send_json(400, {"error": "证券代码无效"})
                    return
                if period not in {"1D", "1W", "1M", "3M", "1Y", "3Y", "5Y"}:
                    self.send_json(400, {"error": "历史行情周期无效"})
                    return
                self.send_json(200, provider.history(code, period))
                return
            if path == "/api/market/fundamentals":
                codes = list(dict.fromkeys(query.get("codes", [""])[0].split(",")))
                if not codes or any(
                    not re.fullmatch(r"\d{6}\.(SH|SZ)", code) for code in codes
                ) or len(codes) > 50:
                    self.send_json(400, {"error": "基本面查询代码无效或数量超限"})
                    return
                items = []
                for code in codes:
                    try:
                        item = provider.fundamentals(code)
                        has_metrics = any(
                            item.get(field) is not None
                            for field in ("pe", "pb", "roe", "revenue_growth", "debt_ratio")
                        )
                        items.append({
                            **item,
                            "available": has_metrics,
                            **({"error": "数据源没有返回可用的基本面指标"} if not has_metrics else {}),
                        })
                    except MarketDataError as error:
                        items.append({"code": code, "available": False, "error": str(error)})
                self.send_json(200, {"provider": provider.name, "items": items})
                return
            if path == "/api/market/activity":
                self.send_json(200, provider.market_activity())
                return
            if path == "/api/market/backtest":
                code = query.get("code", [""])[0]
                if not re.fullmatch(r"\d{6}\.(SH|SZ)", code):
                    self.send_json(400, {"error": "回测证券代码无效"})
                    return
                bars = provider.history(code, "5Y")["series"]
                result = run_backtest(
                    bars,
                    query.get("entry", ["rsi14"])[0],
                    query.get("exit", ["rsi14"])[0],
                    query.get("entry_value", ["30"])[0],
                    query.get("exit_value", ["70"])[0],
                    query.get("cost_bps", ["10"])[0],
                )
                self.send_json(200, result)
                return
            self.send_json(404, {"error": "行情接口不存在"})
        except MarketDataError as error:
            self.send_json(502, {"error": str(error)})

    def do_PUT(self):
        if urlsplit(self.path).path != "/api/watchlist":
            self.send_json(404, {"error": "接口不存在"})
            return
        try:
            content_length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.send_json(400, {"error": "请求长度无效"})
            return
        if content_length <= 0 or content_length > 128 * 1024:
            self.send_json(413, {"error": "请求内容为空或超出大小限制"})
            return
        try:
            items = json.loads(self.rfile.read(content_length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.send_json(400, {"error": "请求内容不是有效的 JSON"})
            return
        if not isinstance(items, list) or len(items) > 500:
            self.send_json(400, {"error": "自选列表格式无效"})
            return

        normalized = []
        seen_codes = set()
        for item in items:
            if not isinstance(item, dict):
                self.send_json(400, {"error": "自选证券格式无效"})
                return
            code = item.get("code")
            name = item.get("name")
            if not isinstance(code, str) or not re.fullmatch(r"\d{6}\.(SH|SZ)", code):
                self.send_json(400, {"error": "证券代码必须是沪深 A 股代码"})
                return
            if not isinstance(name, str) or not name.strip() or len(name.strip()) > 40:
                self.send_json(400, {"error": "证券名称不能为空且不能超过 40 个字符"})
                return
            if code in seen_codes:
                self.send_json(400, {"error": "自选列表不能包含重复证券"})
                return
            seen_codes.add(code)
            normalized.append((code, name.strip()))

        try:
            with connect_database() as connection:
                connection.execute("DELETE FROM watchlist")
                connection.executemany(
                    "INSERT INTO watchlist (code, name, position) VALUES (?, ?, ?)",
                    [
                        (code, name, position)
                        for position, (code, name) in enumerate(normalized)
                    ],
                )
                connection.execute(
                    """
                    INSERT INTO app_metadata (key, value)
                    VALUES ('watchlist_initialized', 'user')
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value
                    """
                )
            self.send_json(200, {"saved": len(normalized)})
        except sqlite3.Error:
            self.send_json(500, {"error": "写入 SQLite 自选数据库失败"})

    def serve_static(self, path):
        relative = unquote(path).lstrip("/") or "index.html"
        if relative not in {"index.html", "styles.css", "app.js"}:
            self.send_json(404, {"error": "文件不存在"})
            return
        file_path = WEB_ROOT / relative
        try:
            body = file_path.read_bytes()
        except OSError:
            self.send_json(404, {"error": "文件不存在"})
            return
        content_types = {
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".js": "text/javascript; charset=utf-8",
        }
        self.send_response(200)
        self.send_header("Content-Type", content_types[file_path.suffix])
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format_string, *args):
        print(f"{self.address_string()} - {format_string % args}")


def main():
    initialize_database()
    server = ThreadingHTTPServer(("127.0.0.1", 8000), RequestHandler)
    server.daemon_threads = True
    print(f"A-share analysis is running at http://127.0.0.1:8000")
    print(f"SQLite database: {DB_PATH}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping server.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
