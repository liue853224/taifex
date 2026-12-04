const test = require("node:test"), assert = require("node:assert");
const fs = require("fs"), path = require("path");
const E = require("../engine.js");
const html = `<html><nav><a>成交彙整</a><a>成交量排行</a></nav><div><span class="x">開盤</span><span>收盤</span> | 2026/11/30 09:12 <span>更新</span></div>
<ul><li><span>開盤</span><span class="p">39,350.00</span></li><li><span>買價</span><span>39,500.00</span></li><li><span>賣價</span><span>39,510.00</span></li>
<li><span>成交</span><span class="c-trend-up">39,505.00</span></li><li><span>總量</span><span>45,927</span></li><li><span>最高</span><span>39,600.00</span></li>
<li><span>最低</span><span>39,100.00</span></li><li><span>昨收</span><span>39,153.00</span></li></ul></html>`;

test("Yahoo 台指期近一網頁解析：成交價、時間、昨收；非大台不帶成交量", () => {
  const y = E.parseYahooFut(html, "TXF");
  assert.strictEqual(y.price, 39505); assert.strictEqual(y.ref, 39153); assert.strictEqual(y.open, 39350); assert.strictEqual(y.high, 39600);
  assert.strictEqual(y.date, "20261130"); assert.strictEqual(y.time, "091200"); assert.strictEqual(y.volume, 45927); assert.ok(y.fallback && y.yahoo);
  assert.strictEqual(E.parseYahooFut(html, "TMF").volume, null);
  assert.strictEqual(E.parseYahooFut("<html>改版了</html>", "TXF"), null);   // 找不到就不猜
});

test("備援報價依自己的時間歸到日盤／夜盤，夜盤收盤不會被當成日盤 K", () => {
  const raw = E.parseDailyCsv(new TextDecoder("big5").decode(fs.readFileSync(path.join(__dirname, "fixtures/daily_cp950.csv"))));
  const bars = E.buildContinuous(raw, "full").bars, last = bars[bars.length - 1];
  const nightClose = { price: last.c + 50, open: last.c, high: last.c + 60, low: last.c - 10, volume: 1000, date: E.addDays(last.d, 1).replace(/-/g, ""), time: "050000", fallback: true };
  assert.strictEqual(E.quoteSessionOf(nightClose), "night");
  const Q = { session: "day", quote: nightClose, other: { session: "night", quote: null } };
  const m = E.quotesMap(Q); assert.ok(m.night && !m.day);
  // 在週一日盤時段（備援只有上週五夜盤收盤）→ 不可多出一根日盤 K
  const now = Date.parse(E.addDays(last.d, 3) + "T09:00:00+08:00");
  const R = E.analyze({ bars, quote: nightClose, quotes: m, session: "day", now, settings: E.clone(E.DEFAULTS), ohlc: true });
  assert.ok(!R.error); assert.strictEqual(R.meta.livePriceInBars, false); assert.strictEqual(R.price, nightClose.price);
  const fb = E.quoteFromDaily(raw, "TXF"); assert.ok(fb.latest === (fb.night || fb.day));
});

test("評分策略用盤中即時評分判斷；關閉 useLive 或沒有即時報價時用收盤評分", () => {
  const raw = E.parseDailyCsv(new TextDecoder("big5").decode(fs.readFileSync(path.join(__dirname, "fixtures/daily_cp950.csv"))));
  const bars = E.buildContinuous(raw, "full").bars, last = bars[bars.length - 1];
  const day = E.nextTradingDays(last.d, 1)[0], now = Date.parse(day + "T10:00:00+08:00");
  // v4.3.1：盤中正式判斷需要報價合約與歷史近月相同（已核對）
  const q = { price: last.c * 1.03, open: last.c, high: last.c * 1.035, low: last.c * 0.999, volume: 50000, date: day.replace(/-/g, ""), time: "100000", contract: last.contract };
  const sL = E.clone(E.DEFAULTS); sL.scoreStrategy.useLive = true;   // v4.2 新安裝預設收盤判斷；此測試驗證選擇盤中時的行為
  const R = E.analyze({ bars, quote: q, quotes: { day: q }, session: "day", now, settings: sL, ohlc: true });
  assert.strictEqual(R.scoreStrategy.basis, "live"); assert.strictEqual(R.scoreStrategy.decisionScore, R.score); assert.ok(/即時評分/.test(R.advice.label)); assert.ok(R.advice.live);
  const s2 = E.clone(E.DEFAULTS); s2.scoreStrategy.useLive = false;
  const R2 = E.analyze({ bars, quote: q, quotes: { day: q }, session: "day", now, settings: s2, ohlc: true });
  assert.strictEqual(R2.scoreStrategy.basis, "close"); assert.strictEqual(R2.scoreStrategy.decisionScore, R2.scoreStrategy.closeScore);
  const R3 = E.analyze({ bars, settings: E.clone(E.DEFAULTS), ohlc: true, now: Date.parse(day + "T20:00:00+08:00") });
  assert.strictEqual(R3.scoreStrategy.basis, "close");
});
