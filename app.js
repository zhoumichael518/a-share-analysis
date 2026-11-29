const defaultStocks = [
  { code: "600519.SH", name: "贵州茅台", logo: "茅", bg: "#f7eee2", color: "#ae7844", quote: null },
  { code: "300750.SZ", name: "宁德时代", logo: "宁", bg: "#eaf1e9", color: "#5c805d", quote: null },
  { code: "000858.SZ", name: "五粮液", logo: "五", bg: "#f3eee6", color: "#947a54", quote: null },
  { code: "601318.SH", name: "中国平安", logo: "平", bg: "#eaf0f3", color: "#668092", quote: null },
  { code: "002594.SZ", name: "比亚迪", logo: "迪", bg: "#eaf0f3", color: "#587786", quote: null },
  { code: "600036.SH", name: "招商银行", logo: "招", bg: "#f4ece8", color: "#a16c60", quote: null }
];

const indexCodes = ["000001.SH", "399001.SZ", "399006.SZ"];
const marketApiEndpoint = "/api/market";
const watchlistEndpoint = "/api/watchlist";
const rows = document.querySelector("#stock-rows");
const searchInput = document.querySelector("#stock-search");
const emptyState = document.querySelector("#empty-state");
const toast = document.querySelector("#toast");
const chart = document.querySelector("#price-chart");
let sortDescending = true;
let toastTimer;
let stocks = defaultStocks.map(stock => ({ ...stock }));
let selectedStock = stocks[0] || null;
let selectedRange = "1D";
let indexQuotes = new Map();
let detailRequestId = 0;
let refreshInProgress = false;
let activeProvider = "行情数据";
let technicalBars = [];
let selectedIndicator = "macd";
const fundamentalsByCode = new Map();
const volumeBaselines = new Map();
const firedAlerts = new Set();
const alertHistory = [];
let alertSettings = { change: 8, turnover: 5, volume: 2 };

async function loadWatchlistFromDatabase() {
  const response = await fetch(watchlistEndpoint, { cache: "no-store" });
  if (!response.ok) throw new Error(`本机数据库返回 HTTP ${response.status}`);
  const result = await response.json();
  if (!result || !Array.isArray(result.items)) throw new Error("本机数据库返回了无效的自选列表");
  let saved = result.items;

  if (result.seeded) {
    try {
      const legacy = window.localStorage.getItem("a-share-analysis-watchlist");
      if (legacy !== null) {
        const previousWatchlist = JSON.parse(legacy);
        if (Array.isArray(previousWatchlist)) {
          await saveWatchlist(previousWatchlist);
          saved = previousWatchlist;
          window.localStorage.removeItem("a-share-analysis-watchlist");
          showToast("已将旧版自选迁移到 SQLite 数据库");
        }
      }
    } catch (error) {
      console.error("迁移旧版浏览器自选失败：", error);
      showToast(`旧版自选迁移失败：${error.message}`);
    }
  }

  stocks = saved.map(item => {
    if (!item || !/^\d{6}\.(SH|SZ)$/.test(item.code) || typeof item.name !== "string") {
      throw new Error("本机数据库包含无效的证券记录");
    }
    const preset = defaultStocks.find(stock => stock.code === item.code);
    return preset ? { ...preset, quote: null } : {
      code: item.code,
      name: item.name,
      logo: item.name.slice(0, 1),
      bg: "#eef2ed",
      color: "#5c7562",
      quote: null
    };
  });
  selectedStock = stocks[0] || null;
  renderStocks(searchInput.value);
  updateDetailPanel();
  await refreshMarket();
  renderBacktestStockOptions();
  loadTechnicalHistory();
}

async function saveWatchlist(nextStocks) {
  const response = await fetch(watchlistEndpoint, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(nextStocks.map(({ code, name }) => ({ code, name })))
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new Error(result?.error || `本机数据库返回 HTTP ${response.status}`);
  }
}

function formatNumber(value, decimals = 2) {
  if (value === null || value === undefined || value === "") return "—";
  const number = Number(value);
  return Number.isFinite(number)
    ? new Intl.NumberFormat("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(number)
    : "—";
}

function signedNumber(value, decimals = 2) {
  if (value === null || value === undefined || value === "") return "—";
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return `${number >= 0 ? "+" : "−"}${formatNumber(Math.abs(number), decimals)}`;
}

function directionClass(value) {
  return Number(value) < 0 ? "negative" : "positive";
}

function formatShanghaiDate(date, options) {
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", ...options }).format(date);
}

function quoteCode(code) {
  return code.split(".")[0];
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  })[character]);
}

async function fetchJson(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.error || `行情接口返回 HTTP ${response.status}`);
    }
    return result;
  } finally {
    window.clearTimeout(timeout);
  }
}

function renderStocks(query = "") {
  const term = query.trim().toLocaleLowerCase("zh-CN");
  const visibleStocks = stocks
    .filter(stock => `${stock.name} ${stock.code}`.toLocaleLowerCase("zh-CN").includes(term))
    .sort((a, b) => {
      const changeA = Number(a.quote?.pct_change ?? -Infinity);
      const changeB = Number(b.quote?.pct_change ?? -Infinity);
      return sortDescending ? changeB - changeA : changeA - changeB;
    });

  rows.innerHTML = visibleStocks.map(stock => {
    const quote = stock.quote;
    const hasQuote = quote && Number.isFinite(Number(quote.price));
    const changeClass = hasQuote ? directionClass(quote.pct_change) : "";
    const safeName = escapeHtml(stock.name);
    return `<tr data-code="${stock.code}" tabindex="0" aria-label="查看${safeName}行情">
      <td><div class="stock-cell"><span class="stock-logo" style="--logo-bg:${stock.bg};--logo-color:${stock.color}">${escapeHtml(stock.logo)}</span><span class="stock-identity"><strong>${safeName}</strong><small>${stock.code}</small></span></div></td>
      <td class="align-right">${hasQuote ? formatNumber(quote.price) : "—"}</td>
      <td class="align-right"><span class="stock-change ${changeClass}">${hasQuote ? `${signedNumber(quote.pct_change)}%` : "—"}</span></td>
      <td class="align-right ${changeClass}">${hasQuote ? signedNumber(quote.change) : "—"}</td>
      <td><button class="favorite-button is-favorite" aria-label="从自选移除 ${stock.name}" title="已添加到自选">★</button></td>
    </tr>`;
  }).join("");

  emptyState.hidden = visibleStocks.length !== 0;
  emptyState.textContent = stocks.length ? "没有找到匹配的股票" : "自选列表为空，请添加证券代码";
  document.querySelector("#watch-count").textContent = stocks.length;
  updateBreadth();
}

function updateIndex(code, quote) {
  const symbol = quoteCode(code);
  document.querySelector(`#index-${symbol}`).textContent = formatNumber(quote.price);
  const change = document.querySelector(`#change-${symbol}`);
  const direction = directionClass(quote.pct_change);
  change.innerHTML = `<strong class="${direction}">${signedNumber(quote.change)}</strong><span class="${direction}">${signedNumber(quote.pct_change)}%</span><span class="index-change-label">较昨收</span>`;
}

function formatTurnover(amount) {
  if (amount === null || amount === undefined || amount === "") return "—";
  if (!Number.isFinite(Number(amount))) return "—";
  const value = Number(amount);
  if (value >= 1e12) return `${(value / 1e12).toFixed(2)}<span class="unit">万亿</span>`;
  return `${(value / 1e8).toFixed(0)}<span class="unit">亿</span>`;
}

function formatCapitalAmount(amount) {
  if (amount === null || amount === undefined || amount === "") return "—";
  const value = Number(amount);
  if (!Number.isFinite(value)) return "—";
  const magnitude = Math.abs(value);
  const sign = value < 0 ? "−" : "";
  if (magnitude >= 1e12) return `${sign}${(magnitude / 1e12).toFixed(2)}万亿`;
  if (magnitude >= 1e8) return `${sign}${(magnitude / 1e8).toFixed(2)}亿`;
  if (magnitude >= 1e4) return `${sign}${(magnitude / 1e4).toFixed(2)}万`;
  return `${value.toFixed(2)}元`;
}

function updateBreadth() {
  const quotes = stocks.map(stock => stock.quote).filter(quote => quote && Number.isFinite(Number(quote.pct_change)));
  if (!quotes.length) {
    document.querySelector("#breadth-score").textContent = "—";
    document.querySelector("#breadth-tag").textContent = "等待行情";
    document.querySelector("#breadth-up").textContent = "—";
    document.querySelector("#breadth-down").textContent = "—";
    document.querySelector("#breadth-flat").textContent = "—";
    document.querySelector("#breadth-scope").textContent = `当前 ${stocks.length} 只自选`;
    document.querySelector("#breadth-up-bar").style.width = "0%";
    document.querySelector("#breadth-down-bar").style.flex = "1";
    document.querySelector("#market-insight").textContent = "连接行情后，将根据最新指数与自选标的表现生成盘面摘要。";
    return;
  }
  const up = quotes.filter(quote => Number(quote.pct_change) > 0).length;
  const down = quotes.filter(quote => Number(quote.pct_change) < 0).length;
  const flat = quotes.length - up - down;
  const positiveRatio = Math.round((up / quotes.length) * 100);
  document.querySelector("#breadth-score").textContent = positiveRatio;
  document.querySelector("#breadth-tag").textContent = up > down ? "自选偏强" : up < down ? "自选偏弱" : "涨跌均衡";
  document.querySelector("#breadth-up").textContent = up;
  document.querySelector("#breadth-down").textContent = down;
  document.querySelector("#breadth-flat").textContent = flat;
  document.querySelector("#breadth-scope").textContent = `当前 ${quotes.length} 只自选`;
  document.querySelector("#breadth-up-bar").style.width = `${positiveRatio}%`;
  document.querySelector("#breadth-down-bar").style.flex = `${100 - positiveRatio}`;
  document.querySelector("#breadth-bar").setAttribute("aria-label", `自选标的上涨 ${up} 只，下跌 ${down} 只，平盘 ${flat} 只`);

  const indexMoves = [...indexQuotes.values()].map(quote => Number(quote.pct_change));
  const upIndexes = indexMoves.filter(change => change > 0).length;
  const indexText = upIndexes === 3 ? "主要指数全线上涨" : upIndexes === 0 ? "主要指数全线下跌" : "主要指数涨跌互现";
  const stockText = `当前自选 ${up} 涨、${down} 跌${flat ? `、${flat} 平` : ""}。`;
  document.querySelector("#market-insight").textContent = `${indexText}；${stockText} 观察范围仅含当前自选，不代表全市场情绪。`;
}

function setConnectionStatus(connected, message, provider = activeProvider, realtime = true) {
  activeProvider = provider;
  document.querySelector("#source-dot").classList.toggle("live", connected);
  document.querySelector("#source-dot").classList.toggle("error", !connected);
  document.querySelector("#source-title").textContent = connected ? provider : "行情连接失败";
  document.querySelector("#source-detail").textContent = connected
    ? (realtime ? "实时行情 · 本机数据服务" : "日线行情 · 本机数据服务")
    : "点击刷新后重试";
  document.querySelector("#market-status").classList.toggle("connected", connected);
  document.querySelector("#market-status").classList.toggle("error", !connected);
  document.querySelector("#market-status-text").textContent = connected ? `数据获取于 ${message}` : "行情暂不可用";
  document.querySelector("#table-data-status").textContent = connected
    ? `${provider} · 获取于 ${message}`
    : "行情暂不可用，请检查数据源配置";
}

function updateMarketDate(marketDate, updatedAt) {
  const quoteDate = marketDate ? new Date(`${marketDate}T12:00:00+08:00`) : null;
  const hasQuoteDate = quoteDate && !Number.isNaN(quoteDate.getTime());
  document.querySelector("#today-label").textContent = hasQuoteDate
    ? formatShanghaiDate(quoteDate, { year: "numeric", month: "2-digit", day: "2-digit", weekday: "long" })
    : "交易日期暂不可用";
  const englishDate = hasQuoteDate
    ? new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Shanghai", weekday: "long", month: "long", day: "2-digit"
    }).format(quoteDate).toUpperCase()
    : "TRADE DATE UNAVAILABLE";
  document.querySelector(".eyebrow").innerHTML = `${englishDate} <span>·</span> 行情日期`;
  document.querySelector("#detail-date").textContent = hasQuoteDate
    ? formatShanghaiDate(quoteDate, { month: "2-digit", day: "2-digit" })
    : "—";
  const retrievedAt = new Date(updatedAt);
  return Number.isNaN(retrievedAt.getTime())
    ? "—"
    : formatShanghaiDate(retrievedAt, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function updateDetailPanel() {
  if (!selectedStock) {
    document.querySelector("#detail-symbol").textContent = "";
    document.querySelector("#detail-name").textContent = "暂无自选标的";
    document.querySelector("#detail-price").textContent = "—";
    document.querySelector("#detail-change").textContent = "—";
    document.querySelector("#detail-open").textContent = "—";
    document.querySelector("#detail-high").textContent = "—";
    document.querySelector("#detail-low").textContent = "—";
    document.querySelector("#detail-amount").textContent = "—";
    return;
  }
  const quote = selectedStock.quote;
  if (!quote) return;
  const price = Number(quote.price);
  const changeValue = Number(quote.pct_change);
  document.querySelector("#detail-symbol").innerHTML = `${selectedStock.code} <span class="market-chip">${selectedStock.code.endsWith(".SH") ? "SH" : "SZ"}</span>`;
  document.querySelector("#detail-name").textContent = selectedStock.name;
  document.querySelector("#detail-price").textContent = formatNumber(price);
  const change = document.querySelector("#detail-change");
  change.textContent = `${signedNumber(changeValue)}%`;
  change.className = `detail-change ${changeValue < 0 ? "negative-text" : "positive-text"}`;
  document.querySelector("#detail-price-label").textContent = "最新价";
  document.querySelector("#detail-data-source").textContent = activeProvider;
  document.querySelector("#detail-open").textContent = formatNumber(quote.open);
  document.querySelector("#detail-high").textContent = formatNumber(quote.high);
  document.querySelector("#detail-low").textContent = formatNumber(quote.low);
  const amount = quote.amount === null ? NaN : Number(quote.amount);
  document.querySelector("#detail-amount").textContent = Number.isFinite(amount) ? `${(amount / 1e8).toFixed(1)}亿` : "—";
  chart.setAttribute("aria-label", `${selectedStock.name}实时行情走势图`);
}

function dateLabel(value, intraday) {
  if (intraday) return value.slice(11, 16);
  return value.slice(5).replace("-", "/");
}

function renderChart(series, intraday) {
  if (!series.length) throw new Error("当前证券暂无可用走势图数据");
  const width = 420;
  const height = 150;
  const values = series.map(point => point.value);
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (max === min) {
    const padding = Math.max(Math.abs(max) * 0.005, 0.01);
    min -= padding;
    max += padding;
  }
  const padding = (max - min) * 0.05;
  min -= padding;
  max += padding;
  const points = series.map((point, index) => {
    const x = (index / Math.max(series.length - 1, 1)) * width;
    const y = 8 + ((max - point.value) / (max - min)) * (height - 20);
    return [x, y, point.value, point.label];
  });
  const line = points.map(([x, y], index) => `${index ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  document.querySelector("#chart-line").setAttribute("d", line);
  document.querySelector("#chart-area").setAttribute("d", `${line} L${width} ${height} L0 ${height} Z`);
  chart.dataset.points = JSON.stringify(points);
  chart.classList.toggle("negative", values[values.length - 1] < values[0]);

  const axisLabels = [max, max - (max - min) / 3, max - (2 * (max - min)) / 3, min];
  document.querySelector("#chart-y-labels").innerHTML = axisLabels.map(value => `<span>${formatNumber(value)}</span>`).join("");
  const labelIndexes = [0, Math.floor((series.length - 1) / 4), Math.floor((series.length - 1) / 2), Math.floor((3 * (series.length - 1)) / 4), series.length - 1];
  document.querySelector("#chart-x-labels").innerHTML = labelIndexes
    .map(index => `<span>${dateLabel(series[index].label, intraday)}</span>`).join("");
}

async function loadSelectedChart() {
  if (!selectedStock) {
    detailRequestId++;
    document.querySelector("#chart-line").setAttribute("d", "");
    document.querySelector("#chart-area").setAttribute("d", "");
    chart.dataset.points = "[]";
    return;
  }
  const requestId = ++detailRequestId;
  const stock = selectedStock;
  const range = selectedRange;
  try {
    const params = new URLSearchParams({ code: stock.code, range });
    const data = await fetchJson(`${marketApiEndpoint}/history?${params}`, 60000);
    if (requestId !== detailRequestId) return;
    renderChart(data.series || [], data.intraday);
  } catch (error) {
    if (requestId !== detailRequestId) return;
    document.querySelector("#chart-line").setAttribute("d", "");
    document.querySelector("#chart-area").setAttribute("d", "");
    chart.dataset.points = "[]";
    document.querySelector("#chart-x-labels").innerHTML = "<span>走势数据暂不可用</span>";
    document.querySelector("#chart-y-labels").innerHTML = "<span>—</span><span>—</span><span>—</span><span>—</span>";
    if (error.name !== "AbortError") console.warn("无法读取证券走势图：", error.message);
  }
}

async function refreshMarket() {
  if (refreshInProgress) return;
  refreshInProgress = true;
  const button = document.querySelector("#refresh-button");
  button.classList.add("is-loading");
  button.disabled = true;
  try {
    const codes = [...indexCodes, ...stocks.map(stock => stock.code)];
    const params = new URLSearchParams({ codes: [...new Set(codes)].join(",") });
    const data = await fetchJson(`${marketApiEndpoint}/quotes?${params}`, 60000);
    const quotes = data.quotes;
    if (!Array.isArray(quotes) || !quotes.length) throw new Error("行情接口没有返回证券报价");
    const byCode = new Map(quotes.map(quote => [quote.code, quote]));
    for (const stock of stocks) stock.quote = byCode.get(stock.code) || null;

    indexQuotes = new Map();
    for (const code of indexCodes) {
      const quote = byCode.get(code);
      if (quote) {
        indexQuotes.set(quoteCode(code), quote);
        updateIndex(code, quote);
      }
    }
    document.querySelector("#market-turnover").innerHTML = formatTurnover(data.market_turnover);

    const updateTime = updateMarketDate(data.market_date, data.updated_at);
    setConnectionStatus(true, updateTime, data.provider, data.realtime);
    renderStocks(searchInput.value);
    updateDetailPanel();
    checkWatchlistAlerts();
    await loadSelectedChart();
  } catch (error) {
    setConnectionStatus(false, "");
    console.error("获取A股行情失败：", error);
    showToast(`行情获取失败：${error.message}`);
  } finally {
    refreshInProgress = false;
    button.classList.remove("is-loading");
    button.disabled = false;
  }
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("visible"), 3000);
}

searchInput.addEventListener("input", () => renderStocks(searchInput.value));

document.querySelector("#sort-button").addEventListener("click", event => {
  sortDescending = !sortDescending;
  event.currentTarget.setAttribute("aria-label", `切换涨跌排序，当前${sortDescending ? "从高到低" : "从低到高"}`);
  renderStocks(searchInput.value);
});

rows.addEventListener("click", async event => {
  const favorite = event.target.closest(".favorite-button");
  if (favorite) {
    const code = favorite.closest("tr").dataset.code;
    const nextStocks = stocks.filter(stock => stock.code !== code);
    try {
      await saveWatchlist(nextStocks);
    } catch (error) {
      console.error("从数据库移除自选失败：", error);
      showToast(`保存失败，未移除自选：${error.message}`);
      return;
    }
    stocks = nextStocks;
    if (selectedStock?.code === code) selectedStock = stocks[0] || null;
    renderStocks(searchInput.value);
    updateDetailPanel();
    loadSelectedChart();
    loadTechnicalHistory();
    showToast("已从自选移除并保存到数据库");
    return;
  }
  const row = event.target.closest("tr[data-code]");
  if (row) {
    selectedStock = stocks.find(stock => stock.code === row.dataset.code) || stocks[0] || null;
    updateDetailPanel();
    loadSelectedChart();
    loadTechnicalHistory();
    if (document.querySelector('[data-analysis-view="fundamentals"]').classList.contains("active")) loadFundamentals();
  }
});

rows.addEventListener("keydown", event => {
  if ((event.key === "Enter" || event.key === " ") && event.target.matches("tr[data-code]")) {
    event.preventDefault();
    selectedStock = stocks.find(stock => stock.code === event.target.dataset.code) || stocks[0] || null;
    updateDetailPanel();
    loadSelectedChart();
    loadTechnicalHistory();
    if (document.querySelector('[data-analysis-view="fundamentals"]').classList.contains("active")) loadFundamentals();
  }
});

document.querySelectorAll(".range-button").forEach(button => {
  button.addEventListener("click", () => {
    document.querySelector(".range-button.active").classList.remove("active");
    button.classList.add("active");
    selectedRange = button.dataset.range;
    loadSelectedChart();
  });
});

chart.addEventListener("pointermove", event => {
  const bounds = chart.getBoundingClientRect();
  const x = Math.max(0, Math.min(420, ((event.clientX - bounds.left) / bounds.width) * 420));
  const points = JSON.parse(chart.dataset.points || "[]");
  if (!points.length) return;
  const point = points.reduce((nearest, current) => Math.abs(current[0] - x) < Math.abs(nearest[0] - x) ? current : nearest);
  const crosshair = document.querySelector("#chart-crosshair");
  const marker = document.querySelector("#chart-point");
  crosshair.setAttribute("x1", point[0]);
  crosshair.setAttribute("x2", point[0]);
  crosshair.hidden = false;
  marker.setAttribute("cx", point[0]);
  marker.setAttribute("cy", point[1]);
  marker.hidden = false;
  const tooltip = document.querySelector("#chart-tooltip");
  tooltip.hidden = false;
  tooltip.textContent = `${point[3]} · ¥${formatNumber(point[2])}`;
  tooltip.style.left = `${Math.max(38, Math.min(bounds.width - 55, (point[0] / 420) * bounds.width))}px`;
});

chart.addEventListener("pointerleave", () => {
  document.querySelector("#chart-crosshair").hidden = true;
  document.querySelector("#chart-point").hidden = true;
  document.querySelector("#chart-tooltip").hidden = true;
});

document.querySelector("#refresh-button").addEventListener("click", refreshMarket);

const addStockDialog = document.querySelector("#add-stock-dialog");
const addStockForm = document.querySelector("#add-stock-form");
const stockCodeInput = document.querySelector("#stock-code-input");
const addStockMessage = document.querySelector("#add-stock-message");
const addStockSubmit = document.querySelector("#submit-add-stock");
const searchResults = document.querySelector("#stock-search-results");
let suggestionTimer;
let suggestionRequestId = 0;
let currentSuggestions = [];

function setAddStockMessage(message, state = "") {
  addStockMessage.textContent = message;
  addStockMessage.classList.toggle("success", state === "success");
  addStockMessage.classList.toggle("error", state === "error");
}

function renderSuggestions(suggestions) {
  currentSuggestions = suggestions;
  searchResults.innerHTML = suggestions.map((suggestion, index) => {
    const alreadyAdded = stocks.some(stock => stock.code === suggestion.code);
    const name = escapeHtml(suggestion.name);
    const pinyin = escapeHtml(suggestion.pinyin || "");
    const code = escapeHtml(suggestion.code);
    const market = escapeHtml(suggestion.market || "");
    return `<button class="search-result" type="button" role="option" aria-selected="false" data-suggestion-index="${index}" ${alreadyAdded ? "disabled" : ""}>
      <span class="search-result-logo">${escapeHtml(suggestion.name.slice(0, 1))}</span>
      <span class="search-result-identity"><strong>${name}</strong><small>${code} · ${market}</small></span>
      <span class="search-result-pinyin">${pinyin}</span>
      <span class="search-result-add">${alreadyAdded ? "已添加" : "＋ 添加"}</span>
    </button>`;
  }).join("");
}

async function searchStocks(query) {
  const searchTerm = query.trim();
  const requestId = ++suggestionRequestId;
  if (searchTerm.length < 2) {
    renderSuggestions([]);
    setAddStockMessage(searchTerm ? "再输入一个字符开始搜索。" : "输入名称、拼音首字母或代码搜索沪深 A 股。");
    return;
  }

  setAddStockMessage("正在搜索…");
  renderSuggestions([]);
  try {
    const params = new URLSearchParams({ q: searchTerm });
    const result = await fetchJson(`${marketApiEndpoint}/search?${params}`, 120000);
    if (requestId !== suggestionRequestId) return;
    const suggestions = result.results || [];
    renderSuggestions(suggestions);
    setAddStockMessage(suggestions.length ? `找到 ${suggestions.length} 个沪深 A 股结果。` : "没有找到匹配的沪深 A 股。", suggestions.length ? "" : "error");
  } catch (error) {
    if (requestId !== suggestionRequestId || error.name === "AbortError") return;
    console.error("搜索A股证券失败：", error);
    setAddStockMessage(`搜索失败：${error.message}`, "error");
  }
}

async function addStockFromSuggestion(suggestion, button) {
  if (stocks.some(stock => stock.code === suggestion.code)) {
    setAddStockMessage(`${suggestion.name}已在自选列表中。`, "error");
    return;
  }

  button.disabled = true;
  button.querySelector(".search-result-add").textContent = "正在添加…";
  try {
    const params = new URLSearchParams({ codes: suggestion.code });
    const data = await fetchJson(`${marketApiEndpoint}/quotes?${params}`);
    const quote = (data.quotes || []).find(item => item.code === suggestion.code);
    if (!quote) throw new Error("暂时无法获取该证券的行情，请稍后重试。");

    const stock = {
      code: suggestion.code,
      name: String(suggestion.name),
      logo: String(suggestion.name).slice(0, 1),
      bg: "#eef2ed",
      color: "#5c7562",
      quote
    };
    if (stocks.some(item => item.code === stock.code)) {
      setAddStockMessage(`${stock.name}已在自选列表中。`, "error");
      renderSuggestions(currentSuggestions);
      return;
    }

    const nextStocks = [...stocks, stock];
    await saveWatchlist(nextStocks);
    stocks = nextStocks;
    selectedStock = stock;
    renderStocks(searchInput.value);
    updateDetailPanel();
    renderSuggestions(currentSuggestions);
    setAddStockMessage(`${stock.name}已添加到自选。`, "success");
    showToast(`${stock.name}已添加到数据库`);
    loadSelectedChart();
    loadTechnicalHistory();
    refreshMarket();
  } catch (error) {
    console.error("添加自选证券失败：", error);
    setAddStockMessage(`添加失败：${error.message}`, "error");
    button.disabled = false;
    button.querySelector(".search-result-add").textContent = "重试";
  }
}

document.querySelector("#add-stock-button").addEventListener("click", () => {
  stockCodeInput.value = "";
  renderSuggestions([]);
  setAddStockMessage("输入名称、拼音首字母或代码搜索沪深 A 股。");
  addStockDialog.showModal();
  stockCodeInput.focus();
});

document.querySelector("#close-add-dialog").addEventListener("click", () => addStockDialog.close());
document.querySelector("#cancel-add-dialog").addEventListener("click", () => addStockDialog.close());
addStockDialog.addEventListener("click", event => {
  if (event.target === addStockDialog) addStockDialog.close();
});

stockCodeInput.addEventListener("input", () => {
  suggestionRequestId++;
  currentSuggestions = [];
  renderSuggestions([]);
  setAddStockMessage("");
  window.clearTimeout(suggestionTimer);
  const query = stockCodeInput.value;
  suggestionTimer = window.setTimeout(() => searchStocks(query), 250);
});

searchResults.addEventListener("click", event => {
  const button = event.target.closest("[data-suggestion-index]");
  if (!button) return;
  const suggestion = currentSuggestions[Number(button.dataset.suggestionIndex)];
  if (suggestion) addStockFromSuggestion(suggestion, button);
});

addStockForm.addEventListener("submit", async event => {
  event.preventDefault();
  const query = stockCodeInput.value.trim();
  if (query.length < 2) {
    setAddStockMessage("请输入至少两个字符进行搜索。", "error");
    return;
  }
  if (currentSuggestions.length === 1) {
    const button = searchResults.querySelector("[data-suggestion-index]");
    if (button) await addStockFromSuggestion(currentSuggestions[0], button);
    return;
  }
  await searchStocks(query);
});

document.querySelector("#export-button").addEventListener("click", () => {
  const csv = [
    ["代码", "名称", "最新价", "涨跌幅", "涨跌额"].join(","),
    ...stocks.map(stock => [
      stock.code,
      stock.name,
      stock.quote ? stock.quote.price : "",
      stock.quote ? `${stock.quote.pct_change}%` : "",
      stock.quote ? stock.quote.change : ""
    ].join(","))
  ].join("\n");
  const blob = new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "观市-自选行情.csv";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("已导出当前行情快照");
});

function movingAverage(values, period) {
  const result = Array(values.length).fill(null);
  for (let index = period - 1; index < values.length; index++) {
    result[index] = values.slice(index - period + 1, index + 1).reduce((sum, value) => sum + value, 0) / period;
  }
  return result;
}

function exponentialAverage(values, period) {
  const result = Array(values.length).fill(null);
  if (!values.length) return result;
  const multiplier = 2 / (period + 1);
  result[0] = values[0];
  for (let index = 1; index < values.length; index++) {
    result[index] = values[index] * multiplier + result[index - 1] * (1 - multiplier);
  }
  return result;
}

function technicalIndicators(bars) {
  const closes = bars.map(bar => Number(bar.close ?? bar.value));
  const fast = exponentialAverage(closes, 12);
  const slow = exponentialAverage(closes, 26);
  const macd = closes.map((_, index) => fast[index] - slow[index]);
  const signal = exponentialAverage(macd, 9);
  const rsi = Array(closes.length).fill(null);
  let averageGain = 0, averageLoss = 0;
  for (let index = 1; index < closes.length; index++) {
    const change = closes[index] - closes[index - 1];
    if (index <= 14) {
      averageGain += Math.max(change, 0) / 14;
      averageLoss += Math.max(-change, 0) / 14;
    } else {
      averageGain = (averageGain * 13 + Math.max(change, 0)) / 14;
      averageLoss = (averageLoss * 13 + Math.max(-change, 0)) / 14;
    }
    if (index < 14) continue;
    rsi[index] = averageLoss === 0 ? 100 : 100 - 100 / (1 + averageGain / averageLoss);
  }
  const ma5 = movingAverage(closes, 5);
  const ma20 = movingAverage(closes, 20);
  const bias = closes.map((value, index) => ma20[index] === null ? null : (value / ma20[index] - 1) * 100);
  return { closes, ma5, ma20, ma60: movingAverage(closes, 60), macd, signal, histogram: macd.map((value, index) => value - signal[index]), rsi, bias };
}

function canvasContext(canvas) {
  const bounds = canvas.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return null;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(bounds.width * ratio);
  canvas.height = Math.round(bounds.height * ratio);
  const context = canvas.getContext("2d");
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, bounds.width, bounds.height);
  return { context, width: bounds.width, height: bounds.height };
}

function drawTechnicalChart() {
  if (!technicalBars.length) return;
  const canvas = document.querySelector("#candlestick-chart");
  const surface = canvasContext(canvas);
  if (!surface) return;
  const { context: ctx, width, height } = surface;
  const indicators = technicalIndicators(technicalBars);
  const left = 43;
  const right = width - 8;
  const top = 8;
  const volumeBottom = height - 8;
  const candleBottom = height - 52;
  const highs = technicalBars.map(bar => Number(bar.high ?? bar.close ?? bar.value));
  const lows = technicalBars.map(bar => Number(bar.low ?? bar.close ?? bar.value));
  let min = Math.min(...lows);
  let max = Math.max(...highs);
  if (max === min) { max += 1; min -= 1; }
  const padding = (max - min) * 0.06;
  min -= padding;
  max += padding;
  const y = value => top + (max - value) / (max - min) * (candleBottom - top);
  const step = (right - left) / Math.max(technicalBars.length, 1);
  const bodyWidth = Math.max(1, Math.min(9, step * 0.62));
  ctx.font = "9px DM Mono, monospace";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (let line = 0; line < 4; line++) {
    const lineY = top + (candleBottom - top) * line / 3;
    ctx.strokeStyle = "#edf0ec";
    ctx.beginPath();
    ctx.moveTo(left, lineY);
    ctx.lineTo(right, lineY);
    ctx.stroke();
    ctx.fillStyle = "#9ba59d";
    ctx.fillText(formatNumber(max - (max - min) * line / 3), left - 6, lineY);
  }
  const volumes = technicalBars.map(bar => Math.max(0, Number(bar.volume) || 0));
  const maxVolume = Math.max(...volumes, 1);
  technicalBars.forEach((bar, index) => {
    const x = left + (index + 0.5) * step;
    const open = Number(bar.open ?? bar.close ?? bar.value);
    const close = Number(bar.close ?? bar.value);
    const high = Number(bar.high ?? close);
    const low = Number(bar.low ?? close);
    const rising = close >= open;
    const color = rising ? "#c95b4f" : "#438b78";
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, y(high));
    ctx.lineTo(x, y(low));
    ctx.stroke();
    const bodyTop = Math.min(y(open), y(close));
    const bodyHeight = Math.max(1, Math.abs(y(open) - y(close)));
    if (rising) ctx.strokeRect(x - bodyWidth / 2, bodyTop, bodyWidth, bodyHeight);
    else ctx.fillRect(x - bodyWidth / 2, bodyTop, bodyWidth, bodyHeight);
    ctx.globalAlpha = 0.45;
    ctx.fillRect(x - bodyWidth / 2, candleBottom + 8, bodyWidth, Math.max(1, (volumeBottom - candleBottom - 10) * volumes[index] / maxVolume));
    ctx.globalAlpha = 1;
  });
  const checkboxes = [...document.querySelectorAll("[data-ma]")];
  const maSets = { 5: indicators.ma5, 20: indicators.ma20, 60: indicators.ma60 };
  const maColors = { 5: "#c98e48", 20: "#718ab0", 60: "#8d78a9" };
  checkboxes.filter(input => input.checked).forEach(input => {
    const values = maSets[input.dataset.ma];
    ctx.strokeStyle = maColors[input.dataset.ma];
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    let started = false;
    values.forEach((value, index) => {
      if (value === null) return;
      const x = left + (index + 0.5) * step;
      if (!started) { ctx.moveTo(x, y(value)); started = true; }
      else ctx.lineTo(x, y(value));
    });
    ctx.stroke();
  });
  ctx.fillStyle = "#9ba59d";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  [0, Math.floor((technicalBars.length - 1) / 2), technicalBars.length - 1].forEach(index => {
    const x = left + (index + 0.5) * step;
    ctx.fillText(dateLabel(technicalBars[index].label, false), Math.min(x, right - 35), height - 2);
  });
  drawIndicatorChart(indicators);
  drawChipChart(technicalBars);
  const latest = technicalBars[technicalBars.length - 1];
  const date = latest.label || "";
  document.querySelector("#technical-data-status").textContent = `${activeProvider} · ${date} · ${technicalBars.length} 根日线`;
}

function drawIndicatorChart(indicators) {
  const canvas = document.querySelector("#indicator-chart");
  const surface = canvasContext(canvas);
  if (!surface) return;
  const { context: ctx, width, height } = surface;
  const left = 35, right = width - 8, top = 8, bottom = height - 18;
  const selected = selectedIndicator === "rsi"
    ? indicators.rsi
    : selectedIndicator === "bias"
      ? indicators.bias
      : indicators.macd.map((value, index) => value - indicators.signal[index]);
  const valid = selected.filter(Number.isFinite);
  if (!valid.length) return;
  let min = Math.min(...valid), max = Math.max(...valid);
  if (selectedIndicator === "rsi") { min = 0; max = 100; }
  else if (max === min) { max += 1; min -= 1; }
  else { const pad = (max - min) * 0.12; min -= pad; max += pad; }
  const x = index => left + index / Math.max(selected.length - 1, 1) * (right - left);
  const y = value => top + (max - value) / (max - min) * (bottom - top);
  ctx.strokeStyle = "#edf0ec";
  ctx.beginPath();
  ctx.moveTo(left, y(0));
  ctx.lineTo(right, y(0));
  ctx.stroke();
  if (selectedIndicator === "macd") {
    const barWidth = Math.max(1, (right - left) / selected.length * 0.6);
    selected.forEach((value, index) => {
      if (!Number.isFinite(value)) return;
      ctx.fillStyle = value >= 0 ? "#cb796f" : "#64a18d";
      ctx.fillRect(x(index) - barWidth / 2, y(Math.max(value, 0)), barWidth, Math.max(1, Math.abs(y(value) - y(0))));
    });
  } else if (selectedIndicator === "rsi") {
    [30, 70].forEach(level => {
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = "#d9dfd9";
      ctx.beginPath(); ctx.moveTo(left, y(level)); ctx.lineTo(right, y(level)); ctx.stroke();
      ctx.setLineDash([]);
    });
  }
  ctx.strokeStyle = "#627e69";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  let started = false;
  selected.forEach((value, index) => {
    if (!Number.isFinite(value)) return;
    if (!started) { ctx.moveTo(x(index), y(value)); started = true; }
    else ctx.lineTo(x(index), y(value));
  });
  ctx.stroke();
  const last = selected[selected.length - 1];
  document.querySelector("#indicator-summary").textContent = Number.isFinite(last)
    ? `${selectedIndicator.toUpperCase()} ${formatNumber(last, 2)}`
    : "指标计算中";
}

function drawChipChart(bars) {
  const canvas = document.querySelector("#chip-chart");
  const surface = canvasContext(canvas);
  if (!surface) return;
  const { context: ctx, width, height } = surface;
  const bins = 14;
  const prices = bars.flatMap(bar => [
    Number(bar.low ?? bar.close ?? bar.value),
    Number(bar.high ?? bar.close ?? bar.value)
  ]).filter(Number.isFinite);
  if (!prices.length) return;
  const min = Math.min(...prices), max = Math.max(...prices);
  const span = max - min || Math.max(min * 0.01, 0.01);
  const distribution = Array(bins).fill(0);
  let volumeTotal = 0, weightedTotal = 0;
  bars.forEach(bar => {
    const low = Number(bar.low ?? bar.close ?? bar.value);
    const high = Number(bar.high ?? bar.close ?? bar.value);
    const close = Number(bar.close ?? bar.value);
    const price = (low + high + close) / 3;
    const volume = Math.max(0, Number(bar.volume) || 0);
    const index = Math.max(0, Math.min(bins - 1, Math.floor((price - min) / span * bins)));
    distribution[index] += volume;
    volumeTotal += volume;
    weightedTotal += price * volume;
  });
  const maxBin = Math.max(...distribution, 1);
  const left = 46, chartWidth = width - left - 44;
  distribution.forEach((volume, index) => {
    const y = height - 18 - (index + 1) * (height - 28) / bins;
    const barWidth = chartWidth * volume / maxBin;
    ctx.fillStyle = index > bins * 0.72 ? "#c9796d" : "#8ba18e";
    ctx.globalAlpha = 0.78;
    ctx.fillRect(left, y, barWidth, Math.max(3, (height - 28) / bins - 2));
    ctx.globalAlpha = 1;
    if (index % 2 === 0) {
      ctx.fillStyle = "#929d95";
      ctx.font = "8px DM Mono, monospace";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(formatNumber(min + (index + 0.5) * span / bins), left - 5, y + 3);
    }
  });
  const average = volumeTotal ? weightedTotal / volumeTotal : null;
  document.querySelector("#chip-summary").textContent = average
    ? `成交量加权价约 ${formatNumber(average)} · 基于${bars.length}根历史K线估算，非真实筹码/持仓数据。`
    : "该周期缺少成交量，无法估算价位分布。";
}

async function loadTechnicalHistory(range = document.querySelector("#technical-range .active")?.dataset.range || "3M") {
  if (!selectedStock) {
    technicalBars = [];
    document.querySelector("#technical-stock-label").textContent = "自选列表为空";
    document.querySelector("#technical-data-status").textContent = "没有可分析的证券";
    ["candlestick-chart", "indicator-chart", "chip-chart"].forEach(id => {
      const surface = canvasContext(document.querySelector(`#${id}`));
      if (surface) surface.context.clearRect(0, 0, surface.width, surface.height);
    });
    return;
  }
  const params = new URLSearchParams({ code: selectedStock.code, range });
  const status = document.querySelector("#technical-data-status");
  status.textContent = "正在读取历史 OHLCV…";
  try {
    const result = await fetchJson(`${marketApiEndpoint}/history?${params}`, 60000);
    technicalBars = (result.series || []).filter(bar => Number.isFinite(Number(bar.close ?? bar.value)));
    document.querySelector("#technical-stock-label").textContent = `${selectedStock.name} · ${selectedStock.code}`;
    if (!technicalBars.length) throw new Error("数据源没有返回 OHLCV 日线");
    drawTechnicalChart();
  } catch (error) {
    technicalBars = [];
    status.textContent = `历史行情不可用：${error.message}`;
    ["candlestick-chart", "indicator-chart", "chip-chart"].forEach(id => {
      const canvas = document.querySelector(`#${id}`);
      const surface = canvasContext(canvas);
      if (surface) {
        surface.context.fillStyle = "#9ca69e";
        surface.context.font = "10px DM Sans, sans-serif";
        surface.context.textAlign = "center";
        surface.context.fillText("暂无可用历史数据", surface.width / 2, surface.height / 2);
      }
    });
  }
}

const fundamentalFieldLabels = [
  ["市盈率 PE(TTM)", "pe", "倍"],
  ["市净率 PB", "pb", "倍"],
  ["净资产收益率 ROE", "roe", "%"],
  ["营收同比增速", "revenue_growth", "%"],
  ["资产负债率", "debt_ratio", "%"]
];

function displayMetric(value, unit) {
  return value === null || value === undefined || !Number.isFinite(Number(value))
    ? "—"
    : `${formatNumber(value, 2)}${unit}`;
}

function renderFundamentals(item) {
  const cards = document.querySelector("#fundamental-cards");
  const stock = stocks.find(candidate => candidate.code === item.code);
  const name = stock ? `${stock.name} · ${stock.code}` : item.code;
  if (!item.available) {
    cards.innerHTML = `<div class="empty-analysis">${escapeHtml(name)}：${escapeHtml(item.error || "供应商未返回基本面数据")}</div>`;
    document.querySelector("#dividend-summary").textContent = "分红信息暂不可用。";
    document.querySelector("#dividend-rows").innerHTML = '<tr><td colspan="3">数据暂不可用</td></tr>';
    return;
  }
  cards.innerHTML = fundamentalFieldLabels.map(([label, field, unit]) =>
    `<div class="metric-card"><span>${label}</span><strong>${displayMetric(item[field], unit)}</strong><small>${escapeHtml(name)} · ${escapeHtml(item.provider || activeProvider)}</small></div>`
  ).join("");
  const dividends = item.dividends || [];
  const dividendsAvailable = item.dividends_available !== false;
  document.querySelector("#dividend-summary").textContent = dividendsAvailable
    ? `数据源返回 ${dividends.length} 条记录 · 具体方案以公告为准`
    : item.dividends_error || "分红信息暂不可用。";
  document.querySelector("#dividend-rows").innerHTML = dividends.length
    ? dividends.slice(0, 8).map(record => {
      const date = record.实施方案公告日期 || record.公告日期 || record.报告期 || record.ann_date || record.end_date || "—";
      const plan = record.实施方案分红说明 || record.分红方案 || record.div_proc || record.送转股份 || "—";
      const cash = record.派息比例 || record.现金分红 || record.cash_div_tax || record.每股派息 || "—";
      return `<tr><td>${escapeHtml(date)}</td><td>${escapeHtml(plan)}</td><td>${escapeHtml(cash)}</td></tr>`;
    }).join("")
    : `<tr><td colspan="3">${dividendsAvailable ? "供应商未返回分红记录" : "数据暂不可用"}</td></tr>`;
}

async function loadFundamentals(codes = selectedStock ? [selectedStock.code] : []) {
  if (!codes.length) {
    document.querySelector("#fundamental-cards").innerHTML = '<div class="empty-analysis">请先添加自选证券。</div>';
    return [];
  }
  const status = document.querySelector("#screener-status");
  status.textContent = "正在读取财务披露…";
  try {
    const params = new URLSearchParams({ codes: codes.join(",") });
    const result = await fetchJson(`${marketApiEndpoint}/fundamentals?${params}`, 120000);
    for (const item of result.items || []) fundamentalsByCode.set(item.code, item);
    if (selectedStock && fundamentalsByCode.has(selectedStock.code)) renderFundamentals(fundamentalsByCode.get(selectedStock.code));
    status.textContent = `${(result.items || []).filter(item => item.available).length}/${codes.length} 只可用`;
    return result.items || [];
  } catch (error) {
    status.textContent = `读取失败：${error.message}`;
    return [];
  }
}

function countConsecutiveRoe(item, threshold) {
  const entries = [...(item.annual_roe || [])].sort((a, b) => Number(b.year) - Number(a.year));
  let count = 0, lastYear = null;
  for (const entry of entries) {
    const year = Number(entry.year);
    if (entry.roe === null || Number(entry.roe) <= threshold || (lastYear !== null && lastYear - year !== 1)) break;
    count++;
    lastYear = year;
  }
  return count;
}

async function runScreener(event) {
  event.preventDefault();
  const peMax = Number(document.querySelector("#filter-pe").value);
  const roeMin = Number(document.querySelector("#filter-roe").value);
  const yearsMin = Number(document.querySelector("#filter-years").value);
  const status = document.querySelector("#screener-status");
  status.textContent = "读取自选基本面…";
  const items = await loadFundamentals(stocks.map(stock => stock.code));
  const results = items.map(item => ({
    item,
    consecutive: item.available ? countConsecutiveRoe(item, roeMin) : 0,
    pass: item.available && Number.isFinite(Number(item.pe)) && Number(item.pe) > 0 && Number(item.pe) < peMax &&
      countConsecutiveRoe(item, roeMin) >= yearsMin
  }));
  document.querySelector("#screener-rows").innerHTML = results.length
    ? results.map(({ item, consecutive, pass }) => {
      const stock = stocks.find(candidate => candidate.code === item.code);
      return `<tr><td>${escapeHtml(stock?.name || item.code)} ${escapeHtml(item.code)}</td><td>${displayMetric(item.pe, "")}</td><td>${displayMetric(item.pb, "")}</td><td>${displayMetric(item.roe, "%")}</td><td>${consecutive}</td><td>${item.available ? (pass ? "符合" : "不符合") : "数据不可用"}</td></tr>`;
    }).join("")
    : '<tr><td colspan="6">自选列表为空。</td></tr>';
  status.textContent = `检查 ${results.length} 只 · 命中 ${results.filter(result => result.pass).length} 只`;
}

function pickField(record, candidates) {
  for (const candidate of candidates) {
    const match = Object.keys(record).find(key => key.toLowerCase().includes(candidate.toLowerCase()));
    if (match) return record[match];
  }
  return null;
}

function renderRankList(targetId, section, kind) {
  const target = document.querySelector(`#${targetId}`);
  if (!section?.available) {
    target.innerHTML = `<p class="empty-analysis">${escapeHtml(section?.error || "该数据源未提供此项数据")}</p>`;
    return;
  }
  const records = [...(section.data || [])];
  if (!records.length) {
    target.innerHTML = '<p class="empty-analysis">所选时段暂无公开数据。</p>';
    return;
  }
  records.sort((first, second) => {
    const firstValue = Number(String(kind === "flow"
      ? pickField(first, ["主力净流入-净额", "主力净流入净额", "净流入"])
      : pickField(first, ["涨跌幅", "涨幅"]) ?? "").replace("%", ""));
    const secondValue = Number(String(kind === "flow"
      ? pickField(second, ["主力净流入-净额", "主力净流入净额", "净流入"])
      : pickField(second, ["涨跌幅", "涨幅"]) ?? "").replace("%", ""));
    return (Number.isFinite(secondValue) ? secondValue : -Infinity) -
      (Number.isFinite(firstValue) ? firstValue : -Infinity);
  });
  const rows = records.slice(0, 8).map((record, index) => {
    const name = pickField(record, ["板块名称", "行业名称", "行业", "名称", "板块"]) || Object.values(record)[0] || "—";
    const value = kind === "flow"
      ? pickField(record, ["主力净流入-净额", "主力净流入净额", "净流入"])
      : pickField(record, ["涨跌幅", "涨幅"]);
    const numeric = Number(String(value ?? "").replace("%", ""));
    const formatted = Number.isFinite(numeric)
      ? (kind === "flow" ? formatTurnover(numeric) : `${signedNumber(numeric)}%`)
      : "—";
    const direction = Number.isFinite(numeric) ? directionClass(numeric) : "";
    return `<div class="rank-row"><span>${String(index + 1).padStart(2, "0")}</span><strong>${escapeHtml(name)}</strong><small class="${direction}">${formatted}</small></div>`;
  });
  target.innerHTML = rows.join("");
}

function renderMarketActivity(data) {
  renderRankList("industry-heat", data.industry_heat, "heat");
  renderRankList("industry-flow", data.industry_flow, "flow");
  const northbound = document.querySelector("#northbound-data");
  const north = data.northbound;
  if (!north?.available || !north.data?.length) {
    northbound.innerHTML = `<p class="empty-analysis">${escapeHtml(north?.error || "所选时段暂无北向资金数据")}</p>`;
  } else {
    const record = [...north.data].reverse().find(item =>
      Object.entries(item).some(([key, value]) => /净流|成交净买|买入|卖出/.test(key) && value !== null)
    );
    if (!record) {
      northbound.innerHTML = '<p class="empty-analysis">当前时段暂无北向资金数值。</p>';
    } else {
      const fields = Object.entries(record).filter(([key, value]) => /净流|成交净买|日期|买入|卖出/.test(key) && value !== null);
      northbound.innerHTML = fields.slice(0, 4).map(([key, value]) =>
        `<div class="northbound-metric"><span>${escapeHtml(key)}</span><strong>${escapeHtml(value)}</strong></div>`
      ).join("") || '<p class="empty-analysis">供应商返回数据，但字段格式未识别。</p>';
    }
  }
  const lhb = data.dragon_tiger;
  const body = document.querySelector("#dragon-tiger-rows");
  if (!lhb?.available || !lhb.data?.length) {
    body.innerHTML = `<tr><td colspan="4">${escapeHtml(lhb?.error || "近 14 日暂无可用记录")}</td></tr>`;
    document.querySelector("#dragon-tiger-summary").textContent = "暂无龙虎榜统计。";
  } else {
    const netAmounts = lhb.data.map(row => Number(pickField(row, ["龙虎榜净买额", "净买额", "净额"]))).filter(Number.isFinite);
    const netTotal = netAmounts.length ? netAmounts.reduce((sum, value) => sum + value, 0) : null;
    document.querySelector("#dragon-tiger-summary").textContent =
      `近 14 日 ${lhb.data.length} 条上榜记录 · 汇总净买额 ${formatCapitalAmount(netTotal)}（按数据源字段汇总）`;
    body.innerHTML = lhb.data.slice(0, 12).map(row => {
      const date = pickField(row, ["上榜日", "日期", "trade_date"]) || "—";
      const code = pickField(row, ["代码"]) || "";
      const name = pickField(row, ["名称"]) || code || "—";
      const change = pickField(row, ["涨跌幅"]);
      const flow = pickField(row, ["龙虎榜净买额", "净买额", "净额"]);
      return `<tr><td>${escapeHtml(date)}</td><td>${escapeHtml(name)}</td><td>${escapeHtml(change ?? "—")}</td><td>${escapeHtml(formatCapitalAmount(flow))}</td></tr>`;
    }).join("");
  }
}

async function loadMarketActivity() {
  const button = document.querySelector("#load-activity");
  button.disabled = true;
  button.textContent = "正在读取…";
  try {
    const result = await fetchJson(`${marketApiEndpoint}/activity`, 90000);
    renderMarketActivity(result);
  } catch (error) {
    renderMarketActivity({});
    document.querySelector("#industry-heat").innerHTML = `<p class="empty-analysis">${escapeHtml(error.message)}</p>`;
  } finally {
    button.disabled = false;
    button.textContent = "刷新市场数据";
  }
}

function limitMoveThreshold(stock) {
  const name = stock.name.toUpperCase();
  if (name.includes("ST") || name.includes("退")) return 4.8;
  if (/^(300|301|688|689)/.test(quoteCode(stock.code))) return 19.8;
  if (/^(4|8|92)/.test(quoteCode(stock.code))) return 29.8;
  return 9.8;
}

async function volumeBaseline(stock) {
  if (volumeBaselines.has(stock.code)) return volumeBaselines.get(stock.code);
  const params = new URLSearchParams({ code: stock.code, range: "1M" });
  const data = await fetchJson(`${marketApiEndpoint}/history?${params}`, 60000);
  const volumes = (data.series || []).slice(-6, -1).map(bar => Number(bar.volume)).filter(value => Number.isFinite(value) && value > 0);
  if (volumes.length < 3) return null;
  const average = volumes.reduce((sum, value) => sum + value, 0) / volumes.length;
  volumeBaselines.set(stock.code, average);
  return average;
}

function renderAlerts() {
  const target = document.querySelector("#alert-list");
  document.querySelector("#alert-count").textContent = `${alertHistory.length} 条提醒`;
  target.innerHTML = alertHistory.length
    ? alertHistory.slice(0, 20).map(alert => `<div class="alert-row"><span><strong>${escapeHtml(alert.name)}</strong> ${escapeHtml(alert.code)} · ${escapeHtml(alert.message)}</span><time>${escapeHtml(alert.time)}</time></div>`).join("")
    : '<p class="empty-analysis">等待行情数据或尚无触发提醒。</p>';
}

async function checkWatchlistAlerts() {
  if (!stocks.some(stock => stock.quote)) return;
  const timestamp = stocks.find(stock => stock.quote)?.quote?.timestamp;
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(timestamp ? new Date(Number(timestamp) * 1000) : new Date());
  for (const stock of stocks) {
    const quote = stock.quote;
    if (!quote) continue;
    const pct = Number(quote.pct_change);
    const limit = limitMoveThreshold(stock);
    const checks = [];
    if (Number.isFinite(pct) && pct >= alertSettings.change) checks.push(["change-up", `涨幅异动：${signedNumber(pct)}%`]);
    if (Number.isFinite(pct) && pct <= -alertSettings.change) checks.push(["change-down", `跌幅异动：${signedNumber(pct)}%`]);
    if (Number.isFinite(pct) && pct >= limit - 0.2) checks.push(["limit-up", `接近涨停参考阈值（${signedNumber(pct)}%）`]);
    if (Number.isFinite(pct) && pct <= -limit + 0.2) checks.push(["limit-down", `接近跌停参考阈值（${signedNumber(pct)}%）`]);
    const turnover = Number(quote.turnover_rate);
    if (Number.isFinite(turnover) && turnover >= alertSettings.turnover) checks.push(["turnover", `换手率 ${formatNumber(turnover)}%`]);
    const volume = Number(quote.volume);
    if (Number.isFinite(volume) && volume > 0) {
      try {
        const average = await volumeBaseline(stock);
        const ratio = average ? volume / average : null;
        if (ratio !== null && ratio >= alertSettings.volume) checks.push(["volume", `成交量约为近 5 日均量 ${formatNumber(ratio, 1)} 倍`]);
      } catch (error) {
        console.info(`未能计算 ${stock.code} 放量比：${error.message}`);
      }
    }
    for (const [type, message] of checks) {
      const key = `${date}:${stock.code}:${type}`;
      if (!firedAlerts.has(key)) {
        firedAlerts.add(key);
        alertHistory.unshift({ code: stock.code, name: stock.name, message, time: new Date().toLocaleTimeString("zh-CN", { hour12: false }) });
      }
    }
  }
  renderAlerts();
}

function renderBacktestStockOptions() {
  const select = document.querySelector("#backtest-code");
  if (!select) return;
  select.innerHTML = stocks.length
    ? stocks.map(stock => `<option value="${escapeHtml(stock.code)}">${escapeHtml(stock.name)} · ${escapeHtml(stock.code)}</option>`).join("")
    : '<option value="">请先添加自选证券</option>';
}

function drawBacktestCurve(result) {
  const canvas = document.querySelector("#backtest-chart");
  const surface = canvasContext(canvas);
  if (!surface) return;
  const { context: ctx, width, height } = surface;
  const points = result.series || [];
  if (points.length < 2) return;
  const values = points.map(point => Number(point.value));
  let min = Math.min(...values, 1), max = Math.max(...values, 1);
  if (max === min) { max += 0.01; min -= 0.01; }
  const pad = (max - min) * 0.08; min -= pad; max += pad;
  const left = 48, right = width - 10, top = 14, bottom = height - 24;
  const x = index => left + index / (points.length - 1) * (right - left);
  const y = value => top + (max - value) / (max - min) * (bottom - top);
  ctx.strokeStyle = "#edf0ec";
  ctx.beginPath(); ctx.moveTo(left, y(1)); ctx.lineTo(right, y(1)); ctx.stroke();
  ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(left, y(1)); ctx.lineTo(right, y(1)); ctx.stroke(); ctx.setLineDash([]);
  ctx.strokeStyle = "#54785e"; ctx.lineWidth = 1.8; ctx.beginPath();
  points.forEach((point, index) => index ? ctx.lineTo(x(index), y(point.value)) : ctx.moveTo(x(index), y(point.value)));
  ctx.stroke();
  ctx.fillStyle = "#95a198"; ctx.font = "9px DM Mono, monospace"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
  ctx.fillText(points[0].label || "", left, height - 8);
  ctx.textAlign = "right"; ctx.fillText(points[points.length - 1].label || "", right, height - 8);
}

async function runBacktest(event) {
  event.preventDefault();
  const status = document.querySelector("#backtest-status");
  const metrics = document.querySelector("#backtest-metrics");
  const code = document.querySelector("#backtest-code").value;
  if (!code) {
    status.textContent = "请先添加自选证券";
    return;
  }
  status.textContent = "读取历史数据并计算…";
  metrics.innerHTML = '<span>回测进行中…</span>';
  try {
    const params = new URLSearchParams({
      code,
      entry: document.querySelector("#backtest-entry").value,
      exit: document.querySelector("#backtest-exit").value,
      entry_value: document.querySelector("#backtest-entry-value").value,
      exit_value: document.querySelector("#backtest-exit-value").value,
      cost_bps: document.querySelector("#backtest-cost").value
    });
    const result = await fetchJson(`${marketApiEndpoint}/backtest?${params}`, 90000);
    const values = [
      ["累计收益", result.total_return, "%"],
      ["年化收益", result.annualized_return, "%"],
      ["最大回撤", result.max_drawdown, "%"],
      ["完成交易", result.trades, " 笔"],
      ["胜率", result.win_rate, "%"]
    ];
    metrics.innerHTML = values.map(([label, value, unit]) =>
      `<div class="metric-card"><span>${label}</span><strong>${displayMetric(value, unit)}</strong></div>`
    ).join("") + `<div class="metric-card"><span>买入持有基准</span><strong>${displayMetric(result.benchmark_return, "%")}</strong><small>${escapeHtml(result.start_date || "")} — ${escapeHtml(result.end_date || "")}</small></div>`;
    drawBacktestCurve(result);
    status.textContent = `${code} · ${result.assumption}`;
  } catch (error) {
    status.textContent = `回测失败：${error.message}`;
    metrics.innerHTML = '<span>未生成回测结果。请确认数据源支持该证券的 5 年日线。</span>';
  }
}

function setAnalysisTab(tab) {
  document.querySelectorAll("[data-analysis-view]").forEach(view => {
    const active = view.dataset.analysisView === tab;
    view.classList.toggle("active", active);
    view.hidden = !active;
  });
  document.querySelectorAll(".analysis-tab").forEach(button => {
    const active = button.dataset.analysisTab === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  if (tab === "technicals" && !technicalBars.length) loadTechnicalHistory();
  if (tab === "fundamentals" && selectedStock && !fundamentalsByCode.has(selectedStock.code)) loadFundamentals();
  if (tab === "activity") loadMarketActivity();
  if (tab === "backtest") renderBacktestStockOptions();
}

document.querySelectorAll(".analysis-tab").forEach(button => {
  button.addEventListener("click", () => setAnalysisTab(button.dataset.analysisTab));
});
document.querySelectorAll("[data-analysis-tab].nav-item").forEach(link => {
  link.addEventListener("click", event => {
    event.preventDefault();
    document.querySelectorAll(".nav-item.active").forEach(item => item.classList.remove("active"));
    link.classList.add("active");
    setAnalysisTab(link.dataset.analysisTab);
    document.querySelector("#analysis-workspace").scrollIntoView({ behavior: "smooth", block: "start" });
  });
});
document.querySelectorAll("#technical-range button").forEach(button => {
  button.addEventListener("click", () => {
    document.querySelector("#technical-range .active")?.classList.remove("active");
    button.classList.add("active");
    loadTechnicalHistory(button.dataset.range);
  });
});
document.querySelectorAll("[data-ma]").forEach(input => input.addEventListener("change", drawTechnicalChart));
document.querySelectorAll(".indicator-tab").forEach(button => {
  button.addEventListener("click", () => {
    document.querySelector(".indicator-tab.active")?.classList.remove("active");
    button.classList.add("active");
    selectedIndicator = button.dataset.indicator;
    drawTechnicalChart();
  });
});
document.querySelector("#load-fundamentals").addEventListener("click", () => loadFundamentals());
document.querySelector("#screener-form").addEventListener("submit", runScreener);
document.querySelector("#load-activity").addEventListener("click", loadMarketActivity);
document.querySelector("#alert-form").addEventListener("submit", event => {
  event.preventDefault();
  alertSettings = {
    change: Number(document.querySelector("#alert-change").value),
    turnover: Number(document.querySelector("#alert-turnover").value),
    volume: Number(document.querySelector("#alert-volume").value)
  };
  checkWatchlistAlerts();
});
document.querySelector("#backtest-form").addEventListener("submit", runBacktest);
function updateBacktestThresholdFields() {
  document.querySelector("#entry-threshold-label").hidden =
    document.querySelector("#backtest-entry").value !== "rsi14";
  document.querySelector("#exit-threshold-label").hidden =
    document.querySelector("#backtest-exit").value !== "rsi14";
}
document.querySelector("#backtest-entry").addEventListener("change", updateBacktestThresholdFields);
document.querySelector("#backtest-exit").addEventListener("change", updateBacktestThresholdFields);
updateBacktestThresholdFields();
window.addEventListener("resize", () => {
  if (technicalBars.length) drawTechnicalChart();
});

document.querySelectorAll(".nav-item").forEach(link => {
  link.addEventListener("click", () => {
    document.querySelector(".nav-item.active")?.classList.remove("active");
    link.classList.add("active");
  });
});

document.querySelector("#today-label").textContent = "正在读取行情日期";
document.querySelector(".eyebrow").textContent = "MARKET DATA PENDING · 行情加载中";
document.querySelector("#table-data-status").textContent = "正在连接本机 SQLite 数据库";
renderStocks();
loadWatchlistFromDatabase().catch(error => {
  console.error("加载本机自选数据库失败：", error);
  document.querySelector("#table-data-status").textContent = "本机数据库不可用，请按 README 启动 server.py";
  showToast(`无法读取自选数据库：${error.message}`);
});
window.setInterval(() => {
  if (!document.hidden) refreshMarket();
}, 60000);
