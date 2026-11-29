# A-share analysis

## Run locally

Install Python 3.10 or later and the provider dependencies:

```powershell
py -3 -m pip install -r requirements.txt
py -3 server.py
```

On macOS/Linux, use `python3 -m pip install -r requirements.txt` and `python3 server.py`. Open `http://127.0.0.1:8000`.

The server creates a SQLite database in the current user's application-data directory: `%LOCALAPPDATA%\AshareAnalysis\watchlist.sqlite3` on Windows or `~/.local/share/a-share-analysis/watchlist.sqlite3` on macOS/Linux. The watchlist is shared by browsers on the same computer. To access it from other computers, the app would need to be deployed with a remotely hosted database and authentication.

Search for stocks by six-digit code, Chinese name, or pinyin initials (for example, `600519`, `贵州茅台`, or `gzmt`). Select a result to add it. The local server fetches market data and search results from the configured provider.

## Market data and recommendations

AKShare is the default provider. It supplies per-security live quote snapshots, index quotes, search, daily OHLCV history, and best-effort fundamentals and market activity where upstream endpoints are available. The dashboard's turnover card sums only the saved watchlist's stock turnover; it is not the full Shanghai/Shenzhen market total. The analysis workspace derives moving averages, MACD, RSI, BIAS, and a historical volume-at-price estimate from returned daily bars. The volume-at-price view is **not** broker cost-basis or true shareholder-chip data.

The fundamentals screener currently evaluates the saved watchlist only; missing provider fields are excluded rather than guessed. Tushare supplies daily closing data (not live intraday quotes) and may require an account with sufficient points. Its adapter does not currently supply the sector-flow, northbound, and leaderboard panels. To use Tushare instead, set `MARKET_DATA_PROVIDER=tushare` before starting the server and configure a Tushare token in `TUSHARE_TOKEN`. For example, in PowerShell:

```powershell
$env:MARKET_DATA_PROVIDER = "tushare"
$env:TUSHARE_TOKEN = "your-token"
py -3 server.py
```

The selected provider, retrieval time, and market date are shown in the dashboard. Provider data is not stored in SQLite; only the watchlist is persisted. Data can be delayed, unavailable, or subject to provider changes; unavailable market-activity feeds are labeled rather than inferred. The market breadth card summarizes only the securities in the current watchlist, not the entire market. Abnormal-move alerts are evaluated against the current watchlist when the local app refreshes quotes and are held in the current browser session.

Backtests use up to five years of daily data, close-derived signals executed at the next trading day's close, a configurable one-way cost, and a simplified long-only, single-security, fully invested model. They do not model suspensions, limit-price execution failures, market impact, or all taxes and fees. **Historical backtests do not represent future performance.** All analysis is informational and is not investment advice.

## Run tests

Run `py -3 -m unittest discover -s tests` on Windows or `python3 -m unittest discover -s tests` on macOS/Linux.
