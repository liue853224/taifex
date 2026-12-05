// 交易評價（台指期多空判斷）— Cloudflare Worker 版
// 把整個檔案貼到 Cloudflare Workers 的程式碼編輯器，按 Deploy 即可。不需要任何 API Key。
// 報價來源：期交所 mis.taifex.com.tw（即時）、www.taifex.com.tw（每日行情）、證交所 mis.twse.com.tw（加權指數）
// 本工具只依你設定的規則計分，不構成投資建議；所有預設權重與門檻都是待回測驗證的策略參數。

/* 計算核心：Worker API 直接執行；網頁透過 /core.js 載入同一份原始碼 */
function __core() {
/*__ENGINE__*/
return { Engine, Backtest, Indicators, Market, Levels, Positions, Eval4, Research };
}
const { Engine, Backtest, Indicators, Market, Levels, Positions, Eval4, Research } = __core();
const CORE_JS = "const { Engine, Backtest, Indicators, Market, Levels, Positions, Eval4, Research } = (" + __core.toString() + ")();";

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const MULT = { TXF: 200, MXF: 50, TMF: 10 };
const NAME = { TXF: "台指期（大台）", MXF: "小型台指（小台）", TMF: "微型台指（微台）" };
const DAILY_ID = { TXF: "TX", MXF: "MTX", TMF: "TMF" };
const SRC_QUOTE = "臺灣期貨交易所 mis.taifex.com.tw 即時行情";
const SRC_DAILY = "臺灣期貨交易所每日交易行情（近月合約回溯調整）";

const num = v => {
  if (v === null || v === undefined || v === "" || v === "-" || v === "--") return null;
  const x = parseFloat(String(v).replace(/,/g, ""));
  return isNaN(x) ? null : x;
};
const tpe = () => new Date(Date.now() + 8 * 3600e3);
const json = (o, status = 200) => new Response(JSON.stringify(o, null, 1), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" } });

/* ---------- 即時報價 ---------- */
async function taifexQuoteRaw(product, session) {
  const r = await fetch("https://mis.taifex.com.tw/futures/api/getQuoteList", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": UA, "accept": "application/json, text/plain, */*",
      "origin": "https://mis.taifex.com.tw", "referer": "https://mis.taifex.com.tw/futures/" },
    body: JSON.stringify({ MarketType: session === "night" ? "1" : "0", SymbolType: "F", KindID: "1", CID: product,
      ExpireMonth: "", RowSize: "全部", PageNo: "", SortColumn: "", AscDesc: "A" }) });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}
function parseQuote(raw, product) {
  const rows = ((raw || {}).RtData || {}).QuoteList || [];
  let spot = null; const futs = [];
  for (const r of rows) {
    const sid = String(r.SymbolID || "");
    if (sid.endsWith("-S")) { spot = num(r.CLastPrice); continue; }
    if (sid.includes("/") || !sid.startsWith(product)) continue;
    const last = num(r.CLastPrice); if (last === null) continue;
    futs.push({ symbol: sid, name: r.DispCName || sid, price: last, ref: num(r.CRefPrice), open: num(r.COpenPrice),
      high: num(r.CHighPrice), low: num(r.CLowPrice), bid: num(r.CBestBidPrice), ask: num(r.CBestAskPrice),
      volume: num(r.CTotalVolume) || 0, time: r.CTime || "", date: r.CDate || "" });
  }
  if (!futs.length) return [null, spot];
  return [futs.reduce((a, b) => (b.volume > a.volume ? b : a)), spot];
}
/**
 * 加權指數：1) 證交所盤中即時（有成交價才用）2) 證交所「每日市場成交資訊」最近交易日收盤（月初遇假日往前查上月）3) Yahoo ^TWII。
 * 回傳 { price, date: "YYYY-MM-DD", time, kind: "即時"|"收盤", source }。
 */
async function twseSpot() {
  const errs = [];
  try {
    const r = await fetch("https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=tse_t00.tw&json=1&delay=0", {
      headers: { "user-agent": UA, "referer": "https://mis.twse.com.tw/stock/index.jsp" } });
    const a = ((await r.json()).msgArray || [])[0] || {}, z = num(a.z), d = /^\d{8}$/.test(a.d || "") ? `${a.d.slice(0, 4)}-${a.d.slice(4, 6)}-${a.d.slice(6)}` : null;
    if (z !== null && d) return { price: z, date: d, time: a.t || null, kind: Engine.marketState(Date.now()) === "day_open" ? "即時" : "收盤", source: "證交所即時行情" };
  } catch (e) { errs.push("即時：" + e.message); }
  try {
    const now = tpe();
    for (let k = 0; k < 2; k++) {
      const m = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1)), ym = m.toISOString().slice(0, 7).replace("-", "");
      const r = await fetch(`https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date=${ym}01&response=json`, { headers: { "user-agent": UA } });
      const d = await r.json(), fi = (d.fields || []).findIndex(f => String(f).includes("加權")), rows = d.data || [];
      if (d.stat && d.stat !== "OK" && !rows.length) continue;
      if (fi >= 0 && rows.length) {
        const last = rows[rows.length - 1], [y, mo, da] = String(last[0]).split("/").map(x => parseInt(x, 10));
        const price = num(last[fi]);
        if (price !== null) return { price, date: `${y + 1911}-${String(mo).padStart(2, "0")}-${String(da).padStart(2, "0")}`, time: null, kind: "收盤", source: "證交所每日市場成交資訊" };
      }
    }
    errs.push("每日市場成交資訊：沒有資料");
  } catch (e) { errs.push("每日市場成交資訊：" + e.message); }
  try {
    const r = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?interval=1d&range=5d", { headers: { "user-agent": UA } });
    const res = (await r.json()).chart.result[0], cl = res.indicators.quote[0].close;
    for (let i = cl.length - 1; i >= 0; i--) if (cl[i] != null)
      return { price: Math.round(cl[i] * 100) / 100, date: new Date(res.timestamp[i] * 1000 + 8 * 3600e3).toISOString().slice(0, 10), time: null, kind: "收盤", source: "Yahoo（備援）" };
  } catch (e) { errs.push("Yahoo：" + e.message); }
  throw new Error(errs.join("；"));
}
const productOf = url => (MULT[url.searchParams.get("product")] ? url.searchParams.get("product") : "TXF");
const YCACHE = { at: 0, html: null, cool: 0 };
async function getQuote(product, sessionPref, primary) {
  const now = Date.now(), session = Engine.pickSession(sessionPref, now), yFirst = primary !== "taifex";
  const out = { product, productName: NAME[product], multiplier: MULT[product], session, marketState: Engine.marketState(now),
    timezone: Engine.TZ, source: SRC_QUOTE, fetchedAt: tpe().toISOString().slice(11, 19), fetchedAtISO: new Date(now).toISOString(),
    errors: [], quote: null, spot: null, primary: yFirst ? "yahoo" : "taifex" };
  // Yahoo 股市「台指期近一」網頁（使用者指定為主要即時報價；只有大台近月，依它自己的資料時間歸到日盤或夜盤）
  const tryYahoo = async () => {
    try {
      // 同一個 Worker 執行個體 3 秒內共用同一份 Yahoo 網頁（多台裝置同時更新時不重複抓）；被 Yahoo 限流（429／403）時暫停 60 秒改用期交所
      if (YCACHE.cool > Date.now()) throw new Error(`Yahoo 暫時限流，${Math.ceil((YCACHE.cool - Date.now()) / 1000)} 秒後再試`);
      let html = YCACHE.at > Date.now() - 3000 ? YCACHE.html : null;
      if (!html) { const r = await fetch("https://tw.stock.yahoo.com/future/WTX%26", { headers: { "user-agent": UA, "accept-language": "zh-TW" } });
        if (r.status === 429 || r.status === 403) { YCACHE.cool = Date.now() + 60e3; throw new Error("HTTP " + r.status + "（被限流，暫停 60 秒）"); }
        if (!r.ok) throw new Error("HTTP " + r.status); html = await r.text(); YCACHE.html = html; YCACHE.at = Date.now(); }
      const y = Engine.parseYahooFut(html, product);
      if (!y) throw new Error("頁面格式無法解析");
      out.quote = y; out.fallback = !yFirst;
      if (!yFirst) out.errors.push(`期交所即時行情連不上，改用 Yahoo 股市台指期近一（資料時間 ${y.date.slice(4, 6)}/${y.date.slice(6)} ${y.time.slice(0, 2)}:${y.time.slice(2, 4)}${y.yahooState ? "，" + y.yahooState : ""}）`);
    } catch (e) { out.errors.push(`Yahoo 股市報價失敗：${e.message}${yFirst ? "，改用期交所" : ""}`); }
  };
  // 期交所即時行情（mis.taifex.com.tw）
  const tryTaifex = async () => {
    try {
      const [q, spot] = parseQuote(await taifexQuoteRaw(product, session), product);
      if (q) { out.quote = q; out.fallback = yFirst; } out.spot = spot;
      if (!q) out.errors.push("期交所沒有回傳可用報價（可能尚未開盤或休市）");
    } catch (e) { out.errors.push("期交所即時行情連線失敗：" + e.message); }
  };
  if (yFirst) { await tryYahoo(); if (!out.quote) await tryTaifex(); }
  else { await tryTaifex(); if (!out.quote) await tryYahoo(); }
  // 另一個時段的報價（全日 K 需要同時知道日盤與夜盤）：只在期交所連得上時才問，避免浪費請求
  const other = session === "day" ? "night" : "day";
  if (out.quote && !out.quote.yahoo) {
    try { out.other = { session: other, quote: parseQuote(await taifexQuoteRaw(product, other), product)[0] }; }
    catch (e) { out.other = { session: other, quote: null, error: e.message }; }
  } else out.other = { session: other, quote: null };
  // 備援 2：期交所每日行情（www.taifex.com.tw）最近一筆已公布的收盤（夜盤比日盤新就用夜盤）
  if (!out.quote || !(out.other && out.other.quote)) {
    try {   // 備援 2
      const today = tpe().toISOString().slice(0, 10), raw = {};
      for (const [a, b] of Engine.monthRanges(Engine.addDays(today, -20), today)) Object.assign(raw, Engine.parseDailyCsv(decodeBig5(await dailyRaw(DAILY_ID[product], a.replace(/-/g, "/"), b.replace(/-/g, "/")))));
      const fb = Engine.quoteFromDaily(raw, product);
      if (fb) {
        if (!out.quote) { out.quote = fb.latest; out.fallback = true; out.errors.push(`已改用備援：期交所每日行情最近一筆${out.quote.time === "050000" ? "夜盤" : "日盤"}收盤價（${out.quote.date.slice(4, 6)}/${out.quote.date.slice(6)}），不是即時價`); }
        if (out.other && !out.other.quote) out.other.quote = out.other.session === "night" ? fb.night || null : fb.day;
      }
    } catch (e) { out.errors.push("備援（每日行情）也失敗：" + e.message); }
  }
  // 加權指數以證交所為準（期交所報價列裡的現貨價只在都抓不到時備用）
  const taifexSpot = out.spot;
  try { out.spotInfo = await twseSpot(); out.spot = out.spotInfo.price; }
  catch (e) {
    if (taifexSpot !== null) out.spotInfo = { price: taifexSpot, date: null, time: null, kind: "即時", source: "期交所行情" };
    else out.errors.push("加權指數抓取失敗：" + e.message);
  }
  if (out.quote) { const t = String(out.quote.time).padStart(6, "0"), d = String(out.quote.date);
    out.dataTime = /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}+08:00` : null; }
  return out;
}

/* ---------- 日 K ---------- */
async function dailyRaw(cid, start, end) {
  const body = new URLSearchParams({ down_type: "1", commodity_id: cid, commodity_id2: "", queryStartDate: start, queryEndDate: end });
  const r = await fetch("https://www.taifex.com.tw/cht/3/futDataDown", { method: "POST", body,
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": UA, "referer": "https://www.taifex.com.tw/cht/3/futDailyMarketView" } });
  if (!r.ok) throw new Error("期交所 HTTP " + r.status);
  return r.arrayBuffer();
}
// Big5 解碼：執行環境不支援 big5 時，以位元組比對把需要的欄位名稱換回中文
const B5 = [["\xa5\xe6\xa9\xf6\xa4\xe9\xb4\xc1", "交易日期"], ["\xa8\xec\xb4\xc1\xa4\xeb\xa5\xf7", "到期月份"], ["\xb6\x7d\xbd\x4c\xbb\xf9", "開盤價"],
  ["\xb3\xcc\xb0\xaa\xbb\xf9", "最高價"], ["\xb3\xcc\xa7\x43\xbb\xf9", "最低價"], ["\xa6\xac\xbd\x4c\xbb\xf9", "收盤價"], ["\xa6\xa8\xa5\xe6\xb6\x71", "成交量"],
  ["\xa5\xe6\xa9\xf6\xae\xc9\xac\x71", "交易時段"], ["\xbd\x4c\xab\xe1", "盤後"], ["\xa4\x40\xaf\xeb", "一般"], ["\xac\x64\xb5\x4c\xb8\xea\xae\xc6", "查無資料"],
  ["\xa5\xbc\xa8\x52\xbe\x50\xab\xb4\xac\xf9\xbc\xc6", "未沖銷契約數"], ["\xb5\xb2\xba\xe2\xbb\xf9", "結算價"]];
function decodeBig5(buf, forceFallback) {
  if (!forceFallback) { try { return new TextDecoder("big5").decode(buf); } catch (e) { /* fall through */ } }
  const u8 = new Uint8Array(buf); let s = "";
  for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192));
  for (const [b, w] of B5) s = s.split(b).join(w);
  return s;
}

/* ---------- 多維度市場資料來源（白名單；不是開放代理） ---------- */
const T3 = {   // 期交所「依日期」下載：POST queryStartDate/queryEndDate（yyyy/mm/dd）
  fut: { url: "https://www.taifex.com.tw/cht/3/futContractsDateDown", extra: { commodityId: "" }, ref: "https://www.taifex.com.tw/cht/3/futContractsDate", verified: false },
  opt: { url: "https://www.taifex.com.tw/cht/3/callsAndPutsDateDown", extra: { commodityId: "TXO" }, ref: "https://www.taifex.com.tw/cht/3/callsAndPutsDate", verified: true },
  pcr: { url: "https://www.taifex.com.tw/cht/3/pcRatioDown", extra: {}, ref: "https://www.taifex.com.tw/cht/3/pcRatio", verified: true },
};
async function taifex3Raw(kind, start, end) {
  const t = T3[kind]; const body = new URLSearchParams({ queryStartDate: start, queryEndDate: end, ...t.extra });
  const r = await fetch(t.url, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": UA, "referer": t.ref } });
  if (!r.ok) throw new Error("期交所 HTTP " + r.status);
  return r.arrayBuffer();
}
function twseUrl(r, date) {   // date: yyyymmdd
  if (r === "FMTQIK") return `https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date=${date}&response=json`;
  if (r === "MI_INDEX") return `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${date}&type=MS&response=json`;
  if (r === "MI_5MINS_HIST") return `https://www.twse.com.tw/rwd/zh/TAIEX/MI_5MINS_HIST?date=${date}&response=json`;   // 加權指數每日開高低收（2026-12 實際查核欄位：日期、開盤指數、最高指數、最低指數、收盤指數）
  if (r === "STOCKS") return `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${date}&type=ALLBUT0999&response=json`;   // 個股收盤行情（2026-12 實際查核），回傳前在 Worker 端精簡
  if (r === "BFI82U") return `https://www.twse.com.tw/rwd/zh/fund/BFI82U?type=day&dayDate=${date}&response=json`;
  return null;
}
async function twseJson(r, date) { const u = twseUrl(r, date); const x = await fetch(u, { headers: { "user-agent": UA } }); if (!x.ok) throw new Error("證交所 HTTP " + x.status); return x.json(); }
const EXT_SYMS = Market.EXT.map(x => x.sym);
async function yahooChart(sym, range) {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=${range}`, { headers: { "user-agent": UA } });
  if (!r.ok) throw new Error("Yahoo HTTP " + r.status);
  const res = ((await r.json()).chart || {}).result; if (!res || !res[0]) throw new Error("Yahoo 沒有資料");
  const m = res[0].meta || {}, q = ((res[0].indicators || {}).quote || [])[0] || {};
  return { meta: { regularMarketTime: m.regularMarketTime, currentTradingPeriod: m.currentTradingPeriod, exchangeTimezoneName: m.exchangeTimezoneName, currency: m.currency }, t: res[0].timestamp || [], c: (q.close || []).map(v => (v == null ? null : Math.round(v * 1e4) / 1e4)) };
}
const ymd = d => d.replace(/-/g, "");
const recentWeekdays = (today, n) => { const out = []; for (let k = 0; out.length < n && k < n * 2 + 7; k++) { const d = Engine.addDays(today, -k), w = new Date(d + "T00:00:00Z").getUTCDay(); if (w && w < 6) out.push(d); } return out.reverse(); };
async function fmtqikMonths(today, months) {
  const spot = {};
  for (let k = months - 1; k >= 0; k--) {
    const m = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1 - k, 1)).toISOString().slice(0, 7).replace("-", "");
    try { const d = await twseJson("FMTQIK", m + "01"), fi = (d.fields || []).findIndex(f => String(f).includes("加權"));
      (d.data || []).forEach(r => { const iso = Market.isoOf(r[0]), v = num(r[fi]); if (iso && v != null) spot[iso] = v; }); } catch (e) { /* 缺月以覆蓋率呈現 */ }
  }
  return spot;
}
async function dailyRawMonths(cid, today, days) {
  const raw = {}, warn = [];
  for (const [a, b] of Engine.monthRanges(Engine.addDays(today, -days), today)) {
    try { Object.assign(raw, Engine.parseDailyCsv(decodeBig5(await dailyRaw(cid, a.replace(/-/g, "/"), b.replace(/-/g, "/"))))); } catch (e) { warn.push(`${a}~${b}：${e.message}`); }
  }
  return { raw, warn };
}
async function marketApi(path, url) {
  const today = tpe().toISOString().slice(0, 10), product = productOf(url), warnings = [];
  const meta = { timezone: Engine.TZ, engine: Engine.VERSION, market: Market.VERSION, inTotalScore: false, generatedAt: new Date().toISOString(),
    disclaimer: "獨立評分，不加入原本的多空總分；權重與門檻為待驗證初始值，不代表勝率。伺服器端只抓短期資料以符合 Workers 限制，完整歷史請用網頁「市場」頁（瀏覽器快取）。" };
  if (path === "/api/events") return { meta, events: Market.events(today, url.searchParams.get("user") || "", 90) };
  if (path === "/api/global-market") {
    const list = await Promise.all(Market.EXT.map(async d => { try { return Market.extItem(d, await yahooChart(d.sym, "3mo"), Date.now()); } catch (e) { return { ...d, available: false, error: e.message }; } }));
    return { meta: { ...meta, source: "Yahoo Finance（非官方）" }, ...Market.extAnalysis(list, Date.now()) };
  }
  if (path === "/api/breadth") {
    const days = recentWeekdays(today, 12), out = {};
    await Promise.all(days.map(async d => { try { const j = await twseJson("MI_INDEX", ymd(d)); const b = Market.parseBreadth(j); if (b) out[d] = b; } catch (e) { warnings.push(d + "：" + e.message); } }));
    return { meta: { ...meta, source: "證交所 MI_INDEX 漲跌證券數合計（上市）" }, warnings, ...Market.breadthAnalysis(out) };
  }
  const { raw, warn } = await dailyRawMonths(DAILY_ID[product], today, path === "/api/chip" ? 45 : 70); warnings.push(...warn);
  const bars = Engine.buildContinuous(raw, "day").bars, oiA = Market.oiAnalysis(raw, bars);
  if (path === "/api/oi") return { meta: { ...meta, product, source: SRC_DAILY }, warnings, ...oiA };
  if (path === "/api/basis") {
    const spot = await fmtqikMonths(today, 3);
    let q = null; try { const Q = await getQuote(product, "auto"); if (Q.quote && Q.spot != null) q = { price: Q.quote.price, spot: Q.spot, spotStale: Q.session === "night" || (Q.spotInfo && Q.spotInfo.kind !== "即時") }; } catch (e) { warnings.push("即時報價：" + e.message); }
    return { meta: { ...meta, product, source: "期交所每日行情＋證交所每日市場成交資訊" }, warnings, ...Market.basisAnalysis(raw, spot, q) };
  }
  if (path === "/api/options") {
    let pcr = {}; for (const [a, b] of Engine.monthRanges(Engine.addDays(today, -62), today)) { try { Object.assign(pcr, Market.parsePcr(decodeBig5(await taifex3Raw("pcr", a.replace(/-/g, "/"), b.replace(/-/g, "/"))))); } catch (e) { warnings.push(`PCR ${a}~${b}：${e.message}`); } }
    return { meta: { ...meta, source: "期交所臺指選擇權 Put/Call Ratio（pcRatioDown）" }, warnings, pcr: Market.pcrAnalysis(pcr), taiwanVix: { available: false, reason: "尚未找到可驗證的官方下載端點，暫不提供" } };
  }
  if (path === "/api/chip") {
    let inst = {}; for (const [a, b] of Engine.monthRanges(Engine.addDays(today, -45), today)) { try { Object.assign(inst, Market.parseFutInst(decodeBig5(await taifex3Raw("fut", a.replace(/-/g, "/"), b.replace(/-/g, "/"))))); } catch (e) { warnings.push(`三大法人 ${a}~${b}：${e.message}`); } }
    const bfi = {}; await Promise.all(recentWeekdays(today, 7).map(async d => { try { const x = Market.parseBFI82U(await twseJson("BFI82U", ymd(d))); if (x) bfi[d] = x; } catch (e) { warnings.push(`BFI82U ${d}：${e.message}`); } }));
    return { meta: { ...meta, product, source: "期交所三大法人（依日期，端點待驗證）＋證交所 BFI82U" }, warnings, ...Market.chipAnalysis(inst, bfi, oiA, bars) };
  }
  return null;
}
const HCACHE = new Map();   // 同一個執行個體內快取 10 分鐘
async function serverHistory(product, days, mode) {
  const key = product + ":" + days + ":" + mode, hit = HCACHE.get(key);
  if (hit && Date.now() - hit.t < 10 * 60e3) return hit.v;
  const today = tpe().toISOString().slice(0, 10), want = Engine.addDays(today, -days), ranges = Engine.monthRanges(want, today);
  const raw = {}, warnings = [];
  for (let i = 0; i < ranges.length; i += 6) {
    const part = await Promise.allSettled(ranges.slice(i, i + 6).map(([a, b]) => dailyRaw(DAILY_ID[product], a.replace(/-/g, "/"), b.replace(/-/g, "/"))));
    part.forEach((p, j) => {
      const [a, b] = ranges[i + j];
      if (p.status === "fulfilled") { try { Object.assign(raw, Engine.parseDailyCsv(decodeBig5(p.value))); } catch (e) { warnings.push(`${a}~${b} 解析失敗：${e.message}`); } }
      else warnings.push(`${a}~${b} 下載失敗：${p.reason && p.reason.message}`);
    });
  }
  const cont = Engine.buildContinuous(raw, mode), v = { ...cont, source: SRC_DAILY, warnings, complete: !warnings.length };
  if (!warnings.length) HCACHE.set(key, { t: Date.now(), v });
  return v;
}

/* ---------- 分析 API ---------- */
function settingsFrom(url, bodySettings) {
  const p = url.searchParams.get("settings");
  let s = Engine.clone(Engine.DEFAULTS);
  if (bodySettings) s = Engine.migrate(bodySettings);
  else if (p) {
    try { const txt = new TextDecoder().decode(Uint8Array.from(atob(p.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0))); s = Engine.migrate(JSON.parse(txt)); }
    catch (e) { return { error: "settings 參數必須是 base64url 編碼的 JSON：" + e.message }; }
  }
  if (MULT[url.searchParams.get("product")]) s.product = url.searchParams.get("product");
  if (/^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("avwapDate") || "")) s.indicators.avwap.custom = url.searchParams.get("avwapDate");
  if (["auto", "day", "night"].includes(url.searchParams.get("session"))) s.session = url.searchParams.get("session");
  const errors = Engine.validate(s); if (errors.length) return { error: "參數不合法", errors };
  return { s };
}
/* 簡易限流（同一個 Worker 執行個體內、依 IP；Cloudflare 沒有共享狀態時屬盡力而為） */
const RL = new Map();
function limited(req, bucket, max, winMs) {
  const ip = req.headers.get("cf-connecting-ip") || "x", k = bucket + ":" + ip, now = Date.now(), a = (RL.get(k) || []).filter(t => now - t < winMs);
  if (a.length >= max) return true; a.push(now); RL.set(k, a); if (RL.size > 5000) RL.clear(); return false;
}
/* 加權指數成交金額（證交所 FMTQIK）：免費方案每次請求最多 50 個子請求，Worker 端只抓最近幾個月；完整歷史由網頁端逐月下載並快取在瀏覽器 */
const SACACHE = new Map();
async function spotAmountRecent(months) {
  const today = tpe().toISOString().slice(0, 10), out = {}, warn = [];
  for (let k = months - 1; k >= 0; k--) {
    const ym = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1 - k, 1)).toISOString().slice(0, 7), hit = SACACHE.get(ym);
    if (hit && (k > 0 || Date.now() - hit.t < 20 * 60e3)) { Object.assign(out, hit.v); continue; }
    try { const v = Engine.parseFmtqikAmount(await twseJson("FMTQIK", ym.replace("-", "") + "01")); SACACHE.set(ym, { t: Date.now(), v }); Object.assign(out, v); }
    catch (e) { warn.push(`加權指數成交金額 ${ym} 下載失敗：${e.message}`); }
  }
  return { map: out, warn };
}
async function attachSpot(s, bars, months) {
  if (s.volume.source !== "spot") return [];
  const r = await spotAmountRecent(months), n = Engine.attachSpotAmount(bars, r.map);
  return [...r.warn, ...(n < bars.length ? [`Worker 端只下載最近 ${months} 個月的加權指數成交金額（免費方案請求數限制）：更早的 ${bars.length - n} 天量價因子不計分；完整歷史請用網頁版`] : [])];
}
async function analysis(url, extra = {}) {
  const st = settingsFrom(url, extra.body); if (st.error) return { error: st };
  const s = st.s, days = Math.min(s.history_days, 1000);
  const [Q, Hs] = await Promise.all([getQuote(s.product, s.session, s.quotePrimary), serverHistory(s.product, days, s.kline)]);
  const spotWarn = await attachSpot(s, Hs.bars, 4);
  const future = (url.searchParams.get("future") || "").split(",").map(parseFloat).filter(isFinite);
  const quotes = Engine.quotesMap(Q);
  const R = Engine.analyze({ bars: Hs.bars, rollovers: Hs.rollovers, source: Hs.source, historyComplete: Hs.complete, replayBars: 0, v4Days: 60, quote: Q.quote, quotes, session: Q.session, now: Date.now(), settings: s, future: future.length ? future : null, historyDays: extra.historyDays || 40 });
  const meta = { ...R.meta, productName: NAME[s.product], quoteSource: SRC_QUOTE, dailySource: Hs.source, quoteTime: Q.dataTime || null,
    kline: s.kline === "full" ? "日盤＋夜盤全日 K" : "日盤 K", nightConvention: Hs.nightConvention, nightMerged: Hs.nightMerged,
    quoteErrors: Q.errors, historyComplete: Hs.complete, historyWarnings: [...Hs.warnings, ...spotWarn], volumeSource: s.volume.source === "spot" ? "證交所加權指數成交金額（FMTQIK）" : "台指期全部月份成交量", bars: Hs.bars.length, coverage: R.coverage,
    provisional: R.provisional, warnings: R.warnings, disclaimer: "條件式推演與規則評分，不構成投資建議；權重與門檻為待回測驗證參數。" };
  return { R, Q, Hs, meta, s };
}
/** 回測／評分統計用：只抓日 K（大台近月連續序列），最多 2 年＋暖機，避免超過 Workers 子請求與 CPU 限制。 */
async function historyFor(s, years) {
  const y = Math.max(0.5, Math.min(2, years || 2)), days = Math.round(y * 365.25 + 470);
  const Hs0 = await serverHistory("TXF", days, s.kline), Hs = { ...Hs0, bars: Hs0.bars.map(b => ({ ...b })) };
  const spotWarn = await attachSpot(s, Hs.bars, 3); Hs.warnings = [...Hs0.warnings, ...spotWarn];
  const ctx = Engine.prepare(Hs.bars, s), ser = Backtest.series(Engine, ctx), warm = Math.min(ctx.last, s.pctDays + 70);
  return { Hs, ctx, ser, warm, years: y };
}
const MKT_API = ["/api/chip", "/api/oi", "/api/basis", "/api/breadth", "/api/options", "/api/global-market", "/api/events"];
const COST_NOTE = "手續費、期貨交易稅、滑價與轉倉成本依 config 計算；保證金為假設值，未模擬追繳。";
const API_DOC = {
  description: "交易評價（台指期多空判斷）唯讀 JSON API（時區 Asia/Taipei）。所有分析端點可加 ?product=TXF|MXF|TMF&session=auto|day|night&settings=<base64url JSON>&future=價1,價2,…",
  endpoints: {
    "/api/quote": "最新報價、更新時間、日夜盤狀態",
    "/api/history": "近月回溯調整日 K（預設日盤＋夜盤全日 K，可用 settings 的 kline: \"day\" 改成只含日盤）、週 K、換月紀錄",
    "/api/indicators": "均線、乖離與百分位、MACD、布林、ATR、均線扣抵預測",
    "/api/signals": "八項因子評分與理由、總分、覆蓋率、趨勢、進場條件、交易風險、綜合建議",
    "/api/levels": "支撐、壓力、前高、前低、突破狀態、ATR；zones：整合支撐壓力區（來源、測試次數、強度）；zonePlan：整合版停損、第一／第二目標與扣成本風報比",
    "/api/raw": "期交所即時行情原始回應（除錯用）",
    "/api/scores/history": "歷史多空評分（?days=20~252，含評分動能與轉折日）",
    "/api/strategies": "評分策略的最新判斷：收盤評分、進出場門檻、依規則推演的部位、建議停損（A／B／C 三種策略已移除）",
    "POST /api/backtest": "執行回測：body {settings?, config?, years?(≤2), from?, to?}；同一 IP 每 10 分鐘最多 5 次",
    "/api/backtest/results": "未設定持久化儲存，請在網頁回測頁匯出 CSV／JSON",
    "/api/analysis/score-performance": "多空評分有效性統計（?years=0.5~2）；同一 IP 每 10 分鐘最多 5 次",
    "/api/daily": "期交所日 K CSV 原始位元組（網頁內部使用）",
    "/api/indicators/trend": "ADX／DMI 日線與週線、DI 交叉（不加入多空總分）",
    "/api/indicators/momentum": "RSI、KD、CCI、Williams %R、SAR、OBV 與背離",
    "/api/indicators/volatility": "波動風險（目前只含 ATR 與布林帶寬百分位，並列出缺少的資料）",
    "/api/indicators/avwap": "多條錨定 VWAP（?avwapDate=YYYY-MM-DD 自訂錨定）",
    "/api/data-status": "各資料來源的狀態、用途、是否需要金鑰或付費",
    "/api/chip": "法人籌碼評分（-100～+100，獨立，不加入總分）：外資期貨淨部位（大台約當）、現貨買賣超、價格與 OI",
    "/api/oi": "全市場未平倉量、變化、百分位、價格與 OI 關係",
    "/api/basis": "期現貨基差（收盤基差＋即時估算，標示是否同步）",
    "/api/breadth": "市場廣度（此端點只算漲跌家數與騰落線；站上 MA20／MA60 比例與 60 日新高新低需 60 日個股資料，只在 App 市場頁計算）",
    "/api/options": "臺指選擇權 PCR（成交量與未平倉量分開）",
    "/api/global-market": "外部市場（Yahoo，非官方）與外部市場評分",
    "/api/events": "事件日曆（結算日、FOMC；?user=YYYY-MM-DD 名稱;… 加自訂事件）",
  },
};

async function handle(url, req) {
  // 限流依用途區分：網頁下載日 K（回測一次可能要 90 個月份）額度寬；需要伺服器計算的分析端點較嚴
  const p0 = url.pathname;
  if (p0 === "/api/daily" && limited(req, "daily", 600, 600e3)) return json({ error: "下載太頻繁，請稍後再試" }, 429);
  if (["/api/quote", "/api/raw", "/api/yahoo"].includes(p0) && limited(req, "quote", 120, 60e3)) return json({ error: "請求太頻繁，請稍後再試" }, 429);
  if (["/api/twse", "/api/taifex3", "/api/ext"].includes(p0) && limited(req, "mkt", 400, 600e3)) return json({ error: "市場資料下載太頻繁，請稍後再試" }, 429);
  if (MKT_API.includes(p0) && limited(req, "mktcalc", 10, 60e3)) return json({ error: "請求太頻繁（市場分析端點每分鐘最多 10 次）" }, 429);
  if ((["/api/history", "/api/indicators", "/api/signals", "/api/levels", "/api/scores/history", "/api/strategies", "/api/data-status"].includes(p0) || p0.startsWith("/api/indicators/")) && limited(req, "calc", 30, 60e3))
    return json({ error: "請求太頻繁（分析端點每分鐘最多 30 次）" }, 429);
  switch (url.pathname) {
    case "/api/scores/history": {
      const n = Math.max(20, Math.min(252, parseInt(url.searchParams.get("days")) || 120));
      const A = await analysis(url, { historyDays: n }); if (A.error) return json(A.error, 400);
      const { R, meta } = A; if (R.error) return json({ meta, error: R.error }, 503);
      const pts = R.scoreHistory.points.slice(-n);
      return json({ meta, paramsVersion: R.scoreHistory.paramsVersion, thresholds: A.s.thresholds, momentum: R.momentum,
        events: Engine.scoreEvents(pts, A.s.thresholds), points: pts.map(p => ({ date: p.d, score: p.score, coverage: p.coverage, close: p.close, provisional: !!p.provisional })) });
    }
    case "/api/strategies": {
      const A = await analysis(url); if (A.error) return json(A.error, 400);
      const { R, meta } = A; if (R.error) return json({ meta, error: R.error }, 503);
      return json({ meta: { ...meta, strategyVersion: R.meta.strategyVersion }, price: R.price, score: R.score, coverage: R.coverage, advice: R.advice, scoreStrategy: R.scoreStrategy });
    }
    case "/api/backtest": {
      if (req.method !== "POST") return json({ error: "請用 POST，body 為 JSON：{settings?, config?, years?, from?, to?}" }, 405);
      if (limited(req, "bt", 5, 600e3)) return json({ error: "回測請求太頻繁（每 10 分鐘最多 5 次）" }, 429);
      let body; try { body = await req.json(); } catch (e) { return json({ error: "body 必須是 JSON" }, 400); }
      const st = settingsFrom(url, body.settings); if (st.error) return json(st, 400);
      const s = st.s, D = await historyFor(s, body.years), cfgIn = body.config || {};
      const prod = ["TXF", "MXF", "TMF"].includes(cfgIn.product) ? cfgIn.product : "TMF";
      let i0 = D.warm, i1 = D.ctx.last;
      if (body.from) { const k = D.Hs.bars.findIndex(b => b.d >= body.from); if (k > i0) i0 = k; }
      if (body.to) { let k = D.ctx.last; while (k > 0 && D.Hs.bars[k].d > body.to) k--; if (k < i1) i1 = k; }
      const SS = s.scoreStrategy, mode = cfgIn.mode === "buyhold" ? "buyhold" : "score";
      const cfg = { ...Backtest.DEFAULTS, ...cfgIn, product: prod, mult: { TXF: 200, MXF: 50, TMF: 10 }[prod], mode, scoreEntry: SS.entry, scoreExitThr: SS.exit, scoreStopATR: SS.stopATR, scoreCross: !!SS.cross, scoreCrossTol: SS.crossTol,
        exits: { target: 0, trailATR: 0, maExit: 0, scoreExit: null, structureExit: false, maxHold: 0, ...(cfgIn.exits || {}) }, from: i0, to: i1 };
      const r = Backtest.simulate(D.ctx, null, D.ser.SC, cfg);
      if (r.error) return json({ error: r.error }, 400);
      const warnings = [...D.Hs.warnings]; if (r.metrics.trades < 30) warnings.push(`只有 ${r.metrics.trades} 筆交易，樣本數不足，不能宣稱具有統計優勢`);
      return json({ meta: { source: D.Hs.source, timezone: Engine.TZ, contractBasis: "大台近月連續序列（回溯調整）；損益依所選商品每點價值", range: [D.Hs.bars[i0].d, D.Hs.bars[i1].d],
        warmupBars: i0, paramsVersion: Engine.paramsVersion(s), strategyVersion: Engine.strategyVersion(s), historyComplete: D.Hs.complete, years: D.years, costNote: COST_NOTE, warnings },
        config: r.cfg, metrics: r.metrics, monthly: r.monthly, trades: r.trades, equity: r.equity.map(e => ({ date: e.d, equity: e.eq, drawdown: e.dd })) });
    }
    case "/api/indicators/trend": case "/api/indicators/momentum": case "/api/indicators/volatility": case "/api/indicators/avwap": {
      const A = await analysis(url); if (A.error) return json(A.error, 400);
      const { R, meta } = A; if (R.error || !R.tech) return json({ meta, error: R.error || "指標無法計算" }, 503);
      const m2 = { ...meta, strategyVersion: R.meta.strategyVersion, dimension: url.pathname.split("/").pop(), inTotalScore: false };
      if (url.pathname.endsWith("trend")) return json({ meta: m2, daily: R.tech.trend, weekly: R.tech.weekly, params: A.s.indicators.adx });
      if (url.pathname.endsWith("momentum")) return json({ meta: m2, ...R.tech.momentum, divergences: R.tech.divergences, params: { rsi: A.s.indicators.rsi, kd: A.s.indicators.kd, cci: A.s.indicators.cci, wr: A.s.indicators.wr, sar: A.s.indicators.sar, obv: A.s.indicators.obv } });
      if (url.pathname.endsWith("volatility")) return json({ meta: m2, ...R.tech.volatility, atr: R.indicators.atr, bollinger: R.indicators.boll });
      return json({ meta: m2, price: R.price, ...R.tech.avwap });
    }
    case "/api/data-status": {
      const t0 = Date.now(), Q = await getQuote(productOf(url), url.searchParams.get("session"), url.searchParams.get("primary"));
      const ok = (cond, note) => ({ status: cond ? "ok" : "error", note });
      return json({ timezone: Engine.TZ, checkedAt: new Date().toISOString(), engine: Engine.VERSION, sources: [
        { name: "期交所即時行情", url: "https://mis.taifex.com.tw", used: "即時報價備援（Yahoo 失敗時）；可在設定改為主要來源", ...ok(Q.quote && !Q.quote.yahoo && !Q.quote.fallback, Q.quote && Q.quote.yahoo ? "未使用（Yahoo 為主要來源）" : (Q.errors[0] || "")), delay: "即時（非官方 API 文件）", key: false, paid: false },
        { name: "期交所每日交易行情", url: "https://www.taifex.com.tw/cht/3/futDataDown", used: "日 K（近月連續）、夜盤、備援報價", status: "ok-on-demand", note: "每次查詢最多 1 個月；網頁端快取於瀏覽器", delay: "收盤後公布", key: false, paid: false },
        { name: "證交所即時／每日市場成交資訊", url: "https://mis.twse.com.tw、https://www.twse.com.tw", used: "加權指數（基差）", ...ok(Q.spot != null, Q.spotInfo ? Q.spotInfo.source : ""), key: false, paid: false },
        { name: "Yahoo 股市 台指期近一網頁（非官方）", url: "https://tw.stock.yahoo.com/future/WTX%26", used: "主要即時報價（使用者指定；設定 quotePrimary 可改回期交所優先）", status: "user-trusted", note: "從網頁擷取成交價與更新時間，尚未在 Worker 上實測；格式變更時會自動改用期交所每日收盤", key: false, paid: false },
        { name: "Yahoo Finance（非官方）", used: "加權指數最後備援", status: "fallback-only", note: "非官方來源，只在其他來源都失敗時使用", key: false, paid: false },
        { name: "期交所三大法人（期貨，依日期）", url: T3.fut.url, used: "法人籌碼", status: "unverified", note: "POST 參數依同站其他下載端點推定，尚未實測；若格式不符會在市場頁顯示錯誤與欄位", key: false, paid: false },
        { name: "期交所臺指選擇權 Put/Call Ratio", url: T3.pcr.url, used: "PCR（成交量、未平倉量）", status: "ok-on-demand", key: false, paid: false },
        { name: "期交所選擇權三大法人（依日期）", url: T3.opt.url, used: "保留（第四階段延伸）", status: "proxy-only", key: false, paid: false },
        { name: "證交所三大法人買賣金額（BFI82U）", url: "https://www.twse.com.tw/rwd/zh/fund/BFI82U", used: "外資／投信／自營現貨買賣超", status: "ok-on-demand", note: "每次一天；網頁只抓最近 20 個交易日並快取", key: false, paid: false },
        { name: "證交所每日收盤行情 MI_INDEX（漲跌證券數）", url: "https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX", used: "市場廣度（漲跌家數）", status: "ok-on-demand", note: "", key: false, paid: false },
        { name: "證交所每日收盤行情 MI_INDEX type=ALLBUT0999（個股）", url: "https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX", used: "市場廣度：站上 MA20／MA60 股票比例、60 日新高新低家數（App 市場頁下載 60 個交易日，依參考價還原除權息）", status: "ok-on-demand", note: "", key: false, paid: false },
        { name: "證交所 FMTQIK", url: "https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK", used: "加權指數收盤歷史（基差）、成交金額（量價因子，v3.9 起預設）", status: "ok-on-demand", key: false, paid: false },
        { name: "Yahoo Finance（非官方）", used: "外部市場：費半、NASDAQ 100、S&P 500、台積電 ADR、NVIDIA、美股期貨、VIX、DXY、USD/TWD、10 年期殖利率", status: "unofficial", note: "非官方、可能延遲或變更；2 年期殖利率沒有穩定代號暫缺", key: false, paid: false },
        { name: "臺指選擇權波動率指數", used: "波動風險", status: "unavailable", note: "尚未找到可驗證的官方下載端點" },
        { name: "逐筆／分 K 成交資料", used: "Volume Profile", status: "unavailable", note: "期交所需另行申請" },
      ], quoteMs: Date.now() - t0 });
    }
    case "/api/backtest/results":
      return json({ error: "這個部署沒有設定持久化儲存（例如 Cloudflare KV），不保存回測結果。請在網頁「回測」頁匯出 CSV／JSON。" }, 501);
    case "/api/analysis/score-performance": {
      if (limited(req, "perf", 5, 600e3)) return json({ error: "請求太頻繁（每 10 分鐘最多 5 次）" }, 429);
      const st = settingsFrom(url); if (st.error) return json(st, 400);
      const D = await historyFor(st.s, parseFloat(url.searchParams.get("years")) || 2);
      const p = Backtest.scorePerformance(D.ctx, D.ser.SC, { from: D.warm, thresholds: { strongBull: 50, bull: 20, bear: -20, strongBear: -50 } });
      return json({ meta: { source: D.Hs.source, timezone: Engine.TZ, range: [p.from, p.to], paramsVersion: Engine.paramsVersion(st.s), historyComplete: D.Hs.complete, warnings: D.Hs.warnings }, ...p });
    }
    case "/": return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    case "/icon-32.png": case "/icon-180.png": case "/apple-touch-icon.png": case "/icon-192.png": case "/icon-512.png": case "/favicon.ico": {   // 網站圖示（使用者提供的圖，build.py 從 icons/ 內嵌）
      const p0 = url.pathname, n = p0 === "/favicon.ico" ? 32 : p0 === "/apple-touch-icon.png" ? 180 : +p0.match(/\d+/)[0];
      return new Response(Uint8Array.from(atob(ICONS[n]), c => c.charCodeAt(0)), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
    }
    case "/manifest.webmanifest": return new Response(JSON.stringify({ name: "交易評價", short_name: "交易評價", start_url: "/", display: "standalone", background_color: "#121314", theme_color: "#18191a",
      icons: [{ src: "/icon-192.png?v=__ICONV__", sizes: "192x192", type: "image/png" }, { src: "/icon-512.png?v=__ICONV__", sizes: "512x512", type: "image/png" }] }), { headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=86400" } });
    case "/core.js": return new Response(CORE_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
    case "/api": return json(API_DOC);
    case "/api/quote": return json(await getQuote(productOf(url), url.searchParams.get("session"), url.searchParams.get("primary")));
    case "/api/raw": {
      try { return json(await taifexQuoteRaw(productOf(url), Engine.pickSession(url.searchParams.get("session"), Date.now()))); }
      catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    case "/api/daily": {
      const cid = url.searchParams.get("cid"), start = url.searchParams.get("start"), end = url.searchParams.get("end"), re = /^\d{4}\/\d{2}\/\d{2}$/;
      if (!Object.values(DAILY_ID).includes(cid) || !re.test(start || "") || !re.test(end || "")) return json({ error: "參數錯誤" }, 400);
      try { return new Response(await dailyRaw(cid, start, end), { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }); }
      catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    case "/api/twse": {
      const r = url.searchParams.get("r"), date = url.searchParams.get("date") || "";
      if (!twseUrl(r, "x") || !/^\d{8}$/.test(date)) return json({ error: "參數錯誤（r=FMTQIK|MI_INDEX|STOCKS|BFI82U|MI_5MINS_HIST，date=yyyymmdd）" }, 400);
      try {
        const j = await twseJson(r, date);
        if (r === "STOCKS") { const st = Market.parseStocks(j); return new Response(JSON.stringify(st ? { stat: "OK", date, stocks: st } : { stat: j && j.stat || "無資料", date }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }); }   // 約 230KB → 約 15KB
        return json(j);
      } catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    case "/api/taifex3": {
      const k = url.searchParams.get("r"), start = url.searchParams.get("start"), end = url.searchParams.get("end"), re = /^\d{4}\/\d{2}\/\d{2}$/;
      if (!T3[k] || !re.test(start || "") || !re.test(end || "")) return json({ error: "參數錯誤（r=fut|opt|pcr）" }, 400);
      try { return new Response(await taifex3Raw(k, start, end), { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }); }
      catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    case "/api/ext": {
      const sym = url.searchParams.get("symbol"), range = ["3mo", "6mo", "1y"].includes(url.searchParams.get("range")) ? url.searchParams.get("range") : "6mo";
      if (!EXT_SYMS.includes(sym)) return json({ error: "不在白名單的代號" }, 400);
      try { return json(await yahooChart(sym, range)); } catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    case "/api/chip": case "/api/oi": case "/api/basis": case "/api/breadth": case "/api/options": case "/api/global-market": case "/api/events":
      return json(await marketApi(url.pathname, url));
    case "/api/volume-profile": return json({ error: "未提供：需要逐筆或分 K 成交資料（期交所需另行申請）。日 K 只能做低精度估算，尚未實作。" }, 501);
    case "/api/yahoo": {
      const range = url.searchParams.get("range") === "2y" ? "2y" : "1y";
      try {
        const r = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?interval=1d&range=" + range, { headers: { "user-agent": UA } });
        const d = await r.json(), res = d.chart.result[0], dates = [], closes = [];
        res.timestamp.forEach((ts, i) => { const c = res.indicators.quote[0].close[i]; if (c != null) { dates.push(new Date(ts * 1000 + 8 * 3600e3).toISOString().slice(0, 10)); closes.push(Math.round(c * 100) / 100); } });
        return json({ dates, closes });
      } catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    case "/api/history": case "/api/indicators": case "/api/signals": case "/api/levels": {
      const A = await analysis(url);
      if (A.error) return json(A.error, 400);
      const { R, Q, Hs, meta } = A;
      if (R.error) return json({ meta, error: R.error }, 503);
      if (url.pathname === "/api/history") return json({ meta, rollovers: Hs.rollovers, daily: Hs.bars.map(b => ({ date: b.d, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v, contract: b.contract, adjustment: b.adj || 0, closed: true })), weekly: R.weekly });
      if (url.pathname === "/api/indicators") return json({ meta, price: R.price, indicators: R.indicators, deduction: R.deduction });
      if (url.pathname === "/api/levels") return json({ meta, price: R.price, levels: R.levels });
      return json({ meta, price: R.price, quote: Q.quote, score: R.score, coverage: R.coverage, trend: R.trend, factors: R.factors,
        risk: R.risk, long: R.long, short: R.short, advice: R.advice });
    }
    default: return new Response("Not found", { status: 404 });
  }
}

/* ---------- Discord 推播（v4.2）----------
 * 需要在 Cloudflare 設定（全部免費）：
 *   1. 祕密變數 DISCORD_WEBHOOK：Discord 頻道的 Webhook 網址（只存在 Worker，不會出現在網頁或 API 回應）
 *   2. 祕密變數 ALERT_KEY：自己設定的推播金鑰；網頁要同步持倉、傳送測試訊息時必須附上，避免別人改動
 *   3. KV 命名空間綁定，變數名稱 ALERTS：存放「已保存停損、推播設定、已通知紀錄」
 *   4. Cron 觸發器：* * * * *（每分鐘）
 * 推播只負責提醒：不會下單、不會改動「我的部位」的成交紀錄；建議以 App 畫面為準。 */
let ENV = {};
const ALERT_DEF = { stop: true, summary: true, signal: true, scoreEvt: true, move: true, moveWin: 5, movePct: 0.5 };   // 停損（看持倉）、收盤摘要、盤中買進／賣出訊號（假設空手）、盤中評分變化、短時間劇烈漲跌
/** 推播選項正規化（App 傳來的值不可信）：急漲急跌視窗 3～30 分鐘、門檻 0.2～5% */
function normOpts(x) {
  const o = { ...ALERT_DEF, ...(x || {}) }, num = (v, lo, hi, d) => (isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : d);
  return { stop: !!o.stop, summary: !!o.summary, signal: o.signal !== false, scoreEvt: o.scoreEvt !== false, move: o.move !== false, moveWin: Math.round(num(o.moveWin, 3, 30, 5)), movePct: Math.round(num(o.movePct, 0.2, 5, 0.5) * 100) / 100 };
}
/** 盤別代號：夜盤跨午夜時，凌晨仍算前一天開始的那個夜盤 */
const sessKey = (T, mstate) => mstate === "night_open" ? `${T.min < 300 ? new Date(Date.parse(T.iso + "T00:00:00Z") - 864e5).toISOString().slice(0, 10) : T.iso}N` : `${T.iso}D`;
const hmOf = ms => new Date(ms + 8 * 3600e3).toISOString().slice(11, 16);
/** 短時間劇烈漲跌：比較現價與最近 win 分鐘內的價格，漲跌幅 ≥ pct% 就通知；同方向 15 分鐘內只通知一次。
 *  價格樣本存在 KV「px」（日盤每 2 分鐘、夜盤每 3 分鐘寫一次，控制在免費額度內）；換盤或換約就重來。 */
function moveCheck(buf, q, now, o, key, mstate, T) {
  const t = qTime(q), p = q.price, con = q.symbol || "近一", res = { buf, msg: null, write: false };
  if (!isFinite(p) || !isFinite(t) || now - t > 5 * 60e3) return res;
  if (!buf || buf.s !== key || buf.c !== con) res.buf = buf = { s: key, c: con, a: [], up: 0, dn: 0 };
  buf.a = buf.a.filter(x => t - x[0] <= 35 * 60e3 && x[0] < t);
  let best = null; for (const [ts, px] of buf.a) if (t - ts <= o.moveWin * 60e3) { const ch = (p - px) / px * 100; if (!best || Math.abs(ch) > Math.abs(best.ch)) best = { ts, px, ch }; }
  if (best && Math.abs(best.ch) >= o.movePct) {
    const dir = best.ch > 0 ? "up" : "dn";
    if (now - (buf[dir] || 0) >= 15 * 60e3) {
      const mins = Math.max(1, Math.round((t - best.ts) / 60e3)), pts = p - best.px;
      res.msg = `${dir === "up" ? "🔺 **盤中急漲**" : "🔻 **盤中急跌**"}｜${mstate === "night_open" ? "夜盤" : "日盤"}\n${mins} 分鐘內 ${pts > 0 ? "+" : ""}${Math.round(pts)} 點（${best.ch > 0 ? "+" : ""}${best.ch.toFixed(2)}%）\n${hmOf(best.ts)} ${Math.round(best.px)} → ${hmOf(t)} ${Math.round(p)}｜今日高 ${isFinite(q.high) ? Math.round(q.high) : "—"} 低 ${isFinite(q.low) ? Math.round(q.low) : "—"}｜來源 ${q.src}`;
      buf[dir] = now; res.write = true;
    }
  }
  const step = mstate === "night_open" ? 3 : 2, lastTs = buf.a.length ? buf.a[buf.a.length - 1][0] : 0;
  if (t - lastTs >= (step - 0.5) * 60e3 && T.min % step === 0) { buf.a.push([t, p]); res.write = true; }
  return res;
}
/** 盤中評分變化：負轉正、升破進場門檻、跌破出場門檻（同一盤同一種只通知一次）。比較對象：本盤上一次檢查的評分；本盤第一次用最近收盤評分 */
function scoreEvents(sg, sc, s, key) {
  const SS = s.scoreStrategy, now = sc.score, ev = [];
  if (!isFinite(now)) return ev;
  const prev = sg.lastKey === key && isFinite(sg.lastScore) ? sg.lastScore : isFinite(sc.closeScore) ? sc.closeScore : null, sent = sg.evSent && sg.evSent.k === key ? sg.evSent : { k: key };
  if (prev == null) return ev;
  const add = (id, cond, txt) => { if (cond && !sent[id]) { ev.push(txt); sent[id] = 1; } };
  add("cross", prev < 0 && now > 0, `評分負轉正（${r1(prev)} → ${r1(now)}）`);
  add("entry", prev < SS.entry && now >= SS.entry, `評分升破進場門檻 ${SS.entry}（${r1(prev)} → ${r1(now)}）`);
  add("exit", prev >= SS.exit && now < SS.exit, `評分跌破出場門檻 ${SS.exit}（${r1(prev)} → ${r1(now)}）`);
  sg.evSent = sent; return ev;
}
const tpeMin = ms => { const d = new Date(ms + 8 * 3600e3); return { iso: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes(), wd: d.getUTCDay(), hm: d.toISOString().slice(11, 16) }; };
async function discord(content) {
  if (!ENV.DISCORD_WEBHOOK) throw new Error("尚未設定 DISCORD_WEBHOOK");
  const r = await fetch(ENV.DISCORD_WEBHOOK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "交易評價", content: content.slice(0, 1900), allowed_mentions: { parse: [] } }) });
  if (!r.ok) throw new Error("Discord 回應 HTTP " + r.status);
}
const kvGet = async k => { if (!ENV.ALERTS) return null; try { return await ENV.ALERTS.get(k, "json"); } catch (e) { return null; } };
const kvPut = async (k, v) => { if (ENV.ALERTS) await ENV.ALERTS.put(k, JSON.stringify(v)); };
/** 推播用的輕量報價：只抓 Yahoo（失敗才抓期交所），不抓加權指數與每日行情，省子請求 */
async function alertQuote(product) {
  try { const r = await fetch("https://tw.stock.yahoo.com/future/WTX%26", { headers: { "user-agent": UA, "accept-language": "zh-TW" } });
    if (r.ok) { const y = Engine.parseYahooFut(await r.text(), product); if (y) return { ...y, src: "Yahoo 股市" }; } } catch (e) {}
  try { const sess = Engine.pickSession("auto", Date.now()), [q] = parseQuote(await taifexQuoteRaw(product, sess), product); if (q) return { ...q, src: "期交所" }; } catch (e) {}
  return null;
}
const qTime = q => { const d = String(q.date), t = String(q.time).padStart(6, "0"); return Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}+08:00`); };
/** 每分鐘執行：盤中檢查已保存停損、報價是否中斷；日盤收盤後送一次摘要 */
async function runAlerts(opt = {}) {
  const now = opt.now || Date.now(), T = tpeMin(now), mstate = Engine.marketState(now), out = { at: T.hm, mstate, sent: [] };
  const cfg = (await kvGet("cfg")) || {}, st = (await kvGet("state")) || {}, o = normOpts(cfg.opts), pos = cfg.position || null;
  const product = (cfg.settings && cfg.settings.product) || "TXF"; let dirty = false;
  const send = async (msg, key) => { if (opt.dry) { out.sent.push(msg); return; } await discord(msg); out.sent.push(msg); if (key) { st[key[0]] = key[1]; dirty = true; } };
  let q0 = null;
  if (mstate !== "closed" && (o.move || (o.stop && pos && isFinite(pos.stop)))) { q0 = await alertQuote(product); out.quote = q0 ? { price: q0.price, time: q0.time, src: q0.src } : null; }
  // 短時間劇烈漲跌（每分鐘）
  if (mstate !== "closed" && o.move && q0) {
    try { const mv = moveCheck(await kvGet("px"), q0, now, o, sessKey(T, mstate), mstate, T);
      if (mv.msg) await send(mv.msg); if (mv.write && !opt.dry) await kvPut("px", mv.buf); out.move = { samples: mv.buf ? mv.buf.a.length : 0, sent: !!mv.msg }; }
    catch (e) { out.moveNote = "急漲急跌檢查失敗：" + e.message; }
  }
  if (mstate !== "closed" && o.stop && pos && isFinite(pos.stop)) {
    const q = q0;
    const age = q ? (now - qTime(q)) / 60e3 : null;
    if (!q || age > 15) out.note = q ? "報價超過 15 分鐘沒更新（休市或中斷），本次不檢查" : "報價抓不到，本次不檢查";
    else if (o.stop && pos && isFinite(pos.stop)) {
      const side = pos.side === "short" ? -1 : 1, hitP = side > 0 ? q.price <= pos.stop : q.price >= pos.stop;
      // 今天盤中高低點：只有停損在本盤開始前就生效，才能確定觸及發生在生效之後
      const sessStart = Date.parse(T.iso + (mstate === "day_open" ? "T08:45:00+08:00" : "T15:00:00+08:00")) - (mstate === "night_open" && T.min < 300 ? 864e5 : 0);
      const sinceOk = pos.since && Date.parse(pos.since) <= sessStart, ext = side > 0 ? q.low : q.high, hitX = sinceOk && isFinite(ext) && (side > 0 ? ext <= pos.stop : ext >= pos.stop);
      const key = `${pos.side}|${pos.stop}|${pos.since || ""}|${T.iso}`;
      // v4.3.1：報價合約要能確認且與持倉相同，才送「出清訊號」；無法確認 → 只送「可能觸及」；合約不同 → 不比較
      const qd = String(q.date), qCon = Engine.contractOfSymbol(q.symbol, +T.iso.slice(0, 4)) || (q.yahoo ? Engine.nearContractOf(`${qd.slice(0, 4)}-${qd.slice(4, 6)}-${qd.slice(6)}`) : null);
      const conOk = !!(qCon && pos.contract && qCon === pos.contract), conBad = !!(qCon && pos.contract && qCon !== pos.contract);
      out.quoteContract = { quote: qCon, position: pos.contract || null, ok: conOk };
      if ((hitP || hitX) && conBad) out.note = `報價合約 ${qCon} 與持倉 ${pos.contract} 不同，本次不檢查停損`;
      else if ((hitP || hitX) && !conOk && st.stopSent !== key + "|maybe")
        await send(`🟠 **可能觸及停損（報價合約無法確認）｜${side > 0 ? "多單" : "空單"}**\n停損 ${pos.stop}｜${hitP ? `現價 ${q.price}` : `今日盤中${side > 0 ? "最低" : "最高"} ${ext}（現價 ${q.price}）`}｜來源 ${q.src}\n${pos.contract ? "" : "持倉沒有合約月份（請在 App「我的部位」填寫並同步）；"}請以券商報價確認。`, ["stopSent", key + "|maybe"]);
      else if ((hitP || hitX) && conOk && st.stopSent !== key)
        await send(`🔴 **出清訊號（觸及停損）｜${side > 0 ? "多單" : "空單"}**\n停損 ${pos.stop}｜${hitP ? `現價 ${q.price}` : `今日盤中${side > 0 ? "最低" : "最高"} ${ext}（現價 ${q.price}）`}\n資料時間 ${String(q.time).slice(0, 2)}:${String(q.time).slice(2, 4)}（${q.src}）\n請自行確認並在券商下單；App 不會自動平倉，也不會改動持倉紀錄。`, ["stopSent", key]);
    }
  }
  // 盤中買進／賣出訊號：日盤、夜盤每 15 分鐘檢查一次；連續兩次成立才通知（避免評分來回晃動造成反覆通知）
  if ((o.signal || o.scoreEvt) && mstate !== "closed" && (opt.forceSig || !st.sigAt || now - st.sigAt >= 14 * 60e3)) {
    st.sigAt = now; dirty = true;
    const sg = (await kvGet("sig")) || { mode: "flat", pend: 0 };
    try {
      const L = await liveSignalCheck(cfg, now, opt);
      if (L.skip) out.sigNote = L.skip;
      else {
        const sessName = L.sess === "night" ? "夜盤" : "日盤", key = sessKey(T, mstate);
        // 盤中評分變化（僅供參考）
        if (o.scoreEvt) { const evs = scoreEvents(sg, L.sc, L.s, key);
          if (evs.length) await send(`📊 **盤中評分變化**｜${sessName} ${T.hm}${L.verified ? "" : "（報價未核對）"}\n${evs.map(x => "・" + x).join("\n")}\n現價 ${L.q.price}｜盤中評分 ${r1(L.sc.score)}｜最近收盤評分 ${L.sc.closeScore == null ? "—" : r1(L.sc.closeScore)}\n盤中評分僅供參考，收盤後才確認`); }
        sg.lastScore = L.sc.score; sg.lastKey = key;
        const ev = o.signal ? sigEval(sg, L.sc, L.s, L.sc.prevCloseScore) : { cond: false };
        out.sig = { mode: sg.mode, score: L.sc.score, cond: ev.cond };
        if (ev.reached) sg.reached = true;
        if (ev.cond) {
          sg.pend = (sg.pend || 0) + 1; sg.pendType = ev.type;
          if (sg.pend >= 2) {
            const head = (ev.type === "buy" ? "🟢 **買進訊號（盤中暫時）**" : "🔴 **賣出訊號（盤中暫時）**") + (L.verified ? "" : "（報價未核對）");
            await send(`${head}｜${sessName} ${T.hm}\n${ev.why}（連續兩次檢查成立）\n現價 ${L.q.price}｜盤中評分 ${r1(L.sc.score)}｜最近收盤評分 ${L.sc.closeScore == null ? "—" : r1(L.sc.closeScore)}\n此訊號假設你是空手，未經日線回測驗證；收盤摘要會告訴你是否被收盤確認。加碼、減碼或是否進出場請自行判斷。`);
            if (ev.type === "buy") Object.assign(sg, { mode: "long", rule: ev.rule, entryScore: L.sc.score, reached: L.sc.score >= L.s.scoreStrategy.exit, since: new Date(now).toISOString(), lastBuy: T.iso });
            else Object.assign(sg, { mode: "flat", rule: null, entryScore: null, reached: false, since: new Date(now).toISOString(), lastSell: T.iso });
            sg.pend = 0; sg.pendType = null;
          }
        } else { sg.pend = 0; sg.pendType = null; }
        if (!opt.dry) await kvPut("sig", sg);
      }
    } catch (e) { out.sigNote = "訊號檢查失敗：" + e.message; }
  }
  // 收盤摘要：週一至週五 14:45 以後送一次（日盤 13:45 收盤；以收盤評分計算，與回測相同）
  if (o.summary && T.wd >= 1 && T.wd <= 5 && T.min >= 885 && T.min < 1380 && st.summaryDate !== T.iso && (st.summaryTry || {})[T.iso] !== 3) {
    st.summaryTry = { [T.iso]: ((st.summaryTry || {})[T.iso] || 0) + 1 }; if (!opt.dry) await kvPut("state", st);
    const sm = await closeSummary(cfg, now);
    if (sm.skip) { out.note = sm.skip; if (sm.final) { st.summaryDate = T.iso; dirty = true; } }
    else await send(sm.text, ["summaryDate", T.iso]);
  }
  if (dirty && !opt.dry) await kvPut("state", st);
  return out;
}
/* ---------- 買進／賣出訊號（假設空手，不看實際持倉）----------
 * 狀態機存在 KV「sig」：flat（空手）→ 盤中評分連續兩次（每 15 分鐘一次）達買進條件 → 通知「買進」並轉為 long（假想多單）
 * long → 連續兩次達賣出條件 → 通知「賣出」並回到 flat。收盤摘要用收盤評分再確認一次（收盤達條件也會轉換狀態並在摘要標示）。 */
function sigEval(st, sc, s, prevClose) {
  const SS = s.scoreStrategy, okData = sc.coverage != null && sc.coverage >= s.minCoverage && !(sc.keyMissing && sc.keyMissing.length);
  if (st.mode !== "long") {
    if (sc.score == null || !okData) return { cond: false, why: "評分資料不足" };
    if (sc.score >= SS.entry && (sc.rawScore == null || sc.rawScore >= SS.entry)) return { cond: true, type: "buy", rule: "score", why: `評分 ${r1(sc.score)} ≥ 進場門檻 ${SS.entry}` };
    if (SS.cross && prevClose != null && prevClose < 0 && sc.score > 0) return { cond: true, type: "buy", rule: "cross", why: `評分負轉正（前一日收盤 ${r1(prevClose)} → ${r1(sc.score)}）` };
    return { cond: false };
  }
  if (sc.score == null) return { cond: false, why: "評分資料不足" };
  const reached = st.reached || sc.score >= SS.exit;
  if (st.rule === "cross" && !reached) { const line = st.entryScore - (SS.crossTol ?? 20); return sc.score < line ? { cond: true, type: "sell", why: `評分 ${r1(sc.score)} 跌破負轉正出場線 ${r1(line)}` } : { cond: false, reached }; }
  return sc.score < SS.exit ? { cond: true, type: "sell", why: `評分 ${r1(sc.score)} 低於出場門檻 ${SS.exit}` } : { cond: false, reached };
}
const r1 = x => Math.round(x * 10) / 10;
async function liveSignalCheck(cfg, now, opt) {
  const s = cfg.settings ? Engine.migrate(cfg.settings) : Engine.clone(Engine.DEFAULTS), T = tpeMin(now), mstate = Engine.marketState(now);
  const Hs = await serverHistory(s.product, Math.min(500, s.history_days), "day"), bars = Hs.bars.map(b => ({ ...b }));
  await attachSpot(s, bars, 3);
  const q = await alertQuote(s.product); if (!q || (now - qTime(q)) / 60e3 > 15) return { skip: "報價過期或抓不到" };
  // v4.3.1：與 App 同一套報價核對；合約不符 → 不檢查；未核對 → 訊號標示「報價未核對」
  const qc = Engine.quoteCheck(q, { settings: s, now, mstate, lastBar: bars.at(-1), lastBarDate: bars.length ? bars.at(-1).d : null });
  if (qc.checks.some(c => c.name === "合約" && c.ok === false)) return { skip: "報價合約與歷史近月不同（可能已換月），本次不檢查訊號" };
  const sess = mstate === "night_open" ? "night" : "day", sc = Engine.liveScore({ bars, quote: q, session: sess, settings: { ...s, kline: "day" }, now, Eval4 });
  if (sc.error) return { skip: sc.error };
  return { sc, q, s, sess, verified: qc.allowed && qc.verified };
}
/** 收盤摘要（輕量版：只算收盤評分與出場／進場條件，避免超過免費方案 CPU 限制；完整建議請開 App） */
async function closeSummary(cfg, now) {
  const s = cfg.settings ? Engine.migrate(cfg.settings) : Engine.clone(Engine.DEFAULTS), T = tpeMin(now), SS = s.scoreStrategy, pos = cfg.position;
  const Hs = await serverHistory(s.product, Math.min(500, s.history_days), s.kline), bars = Hs.bars.map(b => ({ ...b }));
  if (!bars.length) return { skip: "沒有日 K 資料" };
  if (bars.at(-1).d < T.iso) {   // 期交所今天的日 K 還沒公布 → 用今天的報價暫代（標示）
    const q = await alertQuote(s.product);
    if (!q || String(q.date) !== T.iso.replace(/-/g, "")) return { skip: "今天沒有交易資料（可能是休市日）", final: true };
    bars.push({ d: T.iso, o: q.open ?? q.price, h: q.high ?? q.price, l: q.low ?? q.price, c: q.price, v: isFinite(q.volume) ? q.volume : null, contract: bars.at(-1).contract, adj: 0, provisional: true });
  }
  await attachSpot(s, bars, 3);
  const ctx = Engine.prepare(bars, s), tc = bars.length - 1, v4c = Eval4.cfgOf(s).trendModel === "v4c";
  const scoreAt = j => { const fa = Engine.factorsAt(ctx, j, { tc: j }); if (!v4c) return fa; const x = Eval4.trendAt(ctx, j, fa.F, "v4c", s); return { ...fa, score: x.score, coverage: x.coverage, rawScore: x.rawScore, keyMissing: x.keyMissing }; };
  const fa = scoreAt(tc), prev = scoreAt(tc - 1), sc = fa.score, adj = bars[tc].adj || 0, px = bars[tc].c - adj;
  const lines = [null, `收盤 ${Math.round(px)}｜收盤評分 ${sc == null ? "—" : r1(sc)}（前一日 ${prev.score == null ? "—" : r1(prev.score)}，覆蓋率 ${fa.coverage ?? "—"}%）`];
  // 一、買進／賣出訊號（假設空手）：用收盤評分再確認一次，並更新狀態
  const sg = (await kvGet("sig")) || { mode: "flat", pend: 0 }, before = sg.mode;
  const ev = sigEval(sg, { score: sc, coverage: fa.coverage, rawScore: fa.rawScore, keyMissing: fa.keyMissing }, s, prev.score);
  let sig = null;
  lines.push("**訊號（假設空手）**");
  if (sg.lastBuy === T.iso && sg.mode === "long") lines.push(ev.cond && ev.type === "sell" ? "・今天盤中的買進訊號：收盤**未確認**，且收盤已達賣出條件" : "・今天盤中的買進訊號：收盤確認仍成立");
  if (sg.lastSell === T.iso && sg.mode === "flat") lines.push(ev.cond && ev.type === "buy" ? "・今天盤中的賣出訊號：收盤**未確認**，且收盤又達買進條件" : "・今天盤中的賣出訊號：收盤確認仍成立");
  if (ev.cond) {
    sig = ev.type === "buy" ? "🟢 買進訊號（收盤）" : "🔴 賣出訊號（收盤）"; lines.push(`・${ev.why}${ev.type === "buy" ? "；回測規則為下一個交易時段開盤進場" : "；回測規則為下一個交易時段開盤出場"}`);
    if (ev.type === "buy") Object.assign(sg, { mode: "long", rule: ev.rule, entryScore: sc, reached: sc >= SS.exit, since: new Date(now).toISOString(), lastBuy: T.iso });
    else Object.assign(sg, { mode: "flat", rule: null, entryScore: null, reached: false, since: new Date(now).toISOString(), lastSell: T.iso });
  } else {
    if (ev.reached) sg.reached = true;
    lines.push(sg.mode === "long" ? `・目前：訊號持有中（${sg.rule === "cross" ? "負轉正" : "評分達標"}買進於 ${String(sg.since || "").slice(0, 10)}），收盤評分 ${sc == null ? "—" : r1(sc)}${sc != null && sc < SS.entry ? `，介於 ${SS.exit}～${SS.entry}（轉弱，尚未達賣出）` : ""}`
      : `・目前：無訊號（評分 ${sc == null ? "—" : r1(sc)}，買進門檻 ${SS.entry}）`);
  }
  // 評分快速回升（只提醒，不是買進訊號；與 App「交易規劃」同一規則：收盤評分比 N 日前上升 ≥ 門檻、仍低於進場門檻）
  if (SS.jumpAlert !== false && sc != null && sc < SS.entry) {
    const jD = Math.max(1, Math.round(SS.jumpDays || 3)), jR = SS.jumpRise || 50, jf = tc - jD >= 0 ? scoreAt(tc - jD).score : null;
    if (jf != null && sc - jf >= jR) lines.push(`・📈 提醒：評分快速回升（${jD} 日 ${r1(jf)} → ${r1(sc)}，+${r1(sc - jf)}），尚未達進場門檻 ${SS.entry}，不是買進訊號`);
  }
  sg.pend = 0; sg.pendType = null; await kvPut("sig", sg);
  // 二、你的實際持倉（依 App 已保存的停損與出場規則）
  if (pos && pos.side === "long") {
    let line = SS.exit, why = `出場門檻 ${SS.exit}`;
    if (pos.entryRule === "cross" && isFinite(pos.entryScore) && pos.entryScore < SS.exit) {
      let reached = false; const e = bars.findIndex(b => b.d >= (pos.date || "9")); if (e >= 0) for (let j = e; j <= tc && !reached; j++) { const v = scoreAt(j).score; if (v != null && v >= SS.exit) reached = true; }
      if (!reached) { line = Math.round((pos.entryScore - (SS.crossTol ?? 20)) * 100) / 100; why = `負轉正出場線 ${line}`; }
    }
    lines.push("**你的持倉**", `多單 ${pos.lots || ""} 口，均價 ${pos.avg}｜已保存停損 ${isFinite(pos.stop) ? pos.stop : "未設定"}｜收盤損益 ${Math.round(px - pos.avg)} 點`);
    if (isFinite(pos.stop) && px <= pos.stop) lines.push("🔴 收盤價已低於停損：依規則應出場");
    else if (sc == null || fa.coverage < s.minCoverage) lines.push("⚪ 無法確認：評分資料不足");
    else if (sc < line) lines.push(`🔴 依持倉規則已達出場條件：收盤評分 ${r1(sc)} 低於${why}`);
    else if (sc < SS.entry) lines.push(`🟠 轉弱警示：評分 ${r1(sc)} 介於 ${SS.exit}～${SS.entry}（不是賣出訊號）`);
    else lines.push(`🟢 續抱：評分 ${r1(sc)} ≥ ${SS.entry}`);
  } else if (pos && pos.side === "short") lines.push("**你的持倉**", `空單 ${pos.lots || ""} 口，均價 ${pos.avg}｜已保存停損 ${isFinite(pos.stop) ? pos.stop : "未設定"}（策略只支援多單，請自行判斷）`);
  else lines.push("**你的持倉**", "空手（App 沒有記錄持倉）");
  lines[0] = `${sig ? `**${sig}**｜` : ""}📊 **收盤摘要 ${T.iso}**${bars[tc].provisional ? "（日 K 未公布，暫用即時報價）" : ""}`;
  lines.push("_以 App 畫面為準；推播只是提醒，不構成投資建議。_");
  return { text: lines.join("\n") };
}
async function alertApi(url, req) {
  if (!ENV.ALERT_KEY) return json({ error: "尚未在 Cloudflare 設定 ALERT_KEY 祕密變數" }, 503);
  if (req.headers.get("x-alert-key") !== ENV.ALERT_KEY) return json({ error: "推播金鑰不正確" }, 401);
  // 多裝置同步：參數設定、持倉、推播選項存在 KV（sync）；用版本號避免兩台裝置互相覆蓋（版本不符 → 409，由使用者決定）
  if (url.pathname === "/api/alerts/sync") {
    if (!ENV.ALERTS) return json({ error: "尚未綁定 KV（變數名稱 ALERTS）" }, 503);
    const cur = (await kvGet("sync")) || { rev: 0 };
    if (req.method === "GET") return json(cur);
    if (req.method !== "POST") return json({ error: "請用 GET 或 POST" }, 405);
    let b; try { b = await req.json(); } catch (e) { return json({ error: "body 必須是 JSON" }, 400); }
    if ((b.baseRev | 0) !== (cur.rev | 0)) return json({ error: "雲端已被其他裝置更新", conflict: true, rev: cur.rev, updatedAt: cur.updatedAt || null, device: cur.device || null }, 409);
    const d = b.data || {}, out = { rev: (cur.rev | 0) + 1, updatedAt: new Date().toISOString(), device: String(b.device || "").slice(0, 60), data: { ...(cur.data || {}) } };   // 沒傳的項目保留雲端原值
    if (d.settings) { const m = Engine.migrate(d.settings), e = Engine.validate(m); if (e.length) return json({ error: "設定不合法：" + e.join("；") }, 400); out.data.settings = d.settings; }
    if (d.positions) { if (!d.positions || !Array.isArray(d.positions.positions)) return json({ error: "持倉資料格式不正確" }, 400); out.data.positions = d.positions; }
    if (d.alertOpts) out.data.alertOpts = normOpts(d.alertOpts);
    const txt = JSON.stringify(out); if (txt.length > 2e6) return json({ error: "資料太大（超過 2MB）" }, 413);
    await ENV.ALERTS.put("sync", txt);
    return json({ ok: true, rev: out.rev, updatedAt: out.updatedAt });
  }
  if (url.pathname === "/api/alerts/status") {
    const cfg = (await kvGet("cfg")) || null, st = (await kvGet("state")) || null;
    return json({ webhook: !!ENV.DISCORD_WEBHOOK, kv: !!ENV.ALERTS, position: cfg && cfg.position || null, opts: normOpts(cfg && cfg.opts), syncedAt: cfg && cfg.syncedAt || null, state: st });
  }
  if (req.method !== "POST") return json({ error: "請用 POST" }, 405);
  if (url.pathname === "/api/alerts/config") {
    if (!ENV.ALERTS) return json({ error: "尚未綁定 KV（變數名稱 ALERTS）" }, 503);
    let b; try { b = await req.json(); } catch (e) { return json({ error: "body 必須是 JSON" }, 400); }
    const p = b.position, pos = p && (p.side === "long" || p.side === "short") && isFinite(p.avg) ? { side: p.side, avg: +p.avg, lots: p.lots | 0, date: p.date || null, stop: isFinite(p.stop) ? +p.stop : null, since: p.since || null, entryRule: p.entryRule || null, entryScore: isFinite(p.entryScore) ? +p.entryScore : null, contract: /^\d{6}$/.test(String(p.contract || "")) ? String(p.contract) : null } : null;
    const opts = normOpts(b.opts), settings = b.settings && typeof b.settings === "object" ? b.settings : null;
    if (settings && Engine.validate(Engine.migrate(settings)).length) return json({ error: "設定不合法" }, 400);
    await kvPut("cfg", { position: pos, opts, settings, syncedAt: new Date().toISOString() });
    return json({ ok: true, position: pos });
  }
  if (url.pathname === "/api/alerts/test") { try { await discord("✅ 交易評價：測試訊息，推播設定成功。"); return json({ ok: true }); } catch (e) { return json({ error: e.message }, 502); } }
  if (url.pathname === "/api/alerts/run") {   // 手動檢查（預設只模擬、不真的送出）；now 只用於測試
    const dry = url.searchParams.get("dry") !== "0", n = Date.parse(url.searchParams.get("now") || ""); return json(await runAlerts({ dry, now: isFinite(n) ? n : undefined, forceSig: url.searchParams.get("sig") === "1" })); }
  return json({ error: "Not found" }, 404);
}

export default {
  async fetch(request, env) {
    ENV = env || {};
    try { const url = new URL(request.url); if (url.pathname.startsWith("/api/alerts/")) return await alertApi(url, request); return await handle(url, request); }
    catch (e) { return json({ error: String(e.message || e) }, 500); }
  },
  async scheduled(event, env, ctx) {
    ENV = env || {};
    if (!ENV.DISCORD_WEBHOOK || !ENV.ALERTS) return;
    ctx.waitUntil(runAlerts().catch(e => console.log("alerts error", e && e.message)));
  },
};


const ICONS = __ICONS__;
const PAGE = __PAGE__;
