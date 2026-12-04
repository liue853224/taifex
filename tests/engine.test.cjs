// node --test tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const E = require("../engine.js");

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≠ ${b}`);
function walk(n, seed = 1, start = 20000, drift = 0.0005) {
  let x = seed, p = start; const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647);
  const bars = []; let d = "2024-01-01";
  while (bars.length < n) {
    d = E.addDays(d, 1); const wd = new Date(d + "T00:00:00Z").getUTCDay(); if (wd === 0 || wd === 6) continue;
    const o = p; p = p * (1 + drift + (rnd() - 0.5) * 0.02);
    const h = Math.max(o, p) * (1 + rnd() * 0.005), l = Math.min(o, p) * (1 - rnd() * 0.005);
    bars.push({ d, o, h, l, c: p, v: Math.round(80000 + rnd() * 40000) });
  }
  return bars;
}
const NOON_WED = Date.parse("2026-11-25T12:00:00+08:00"), SAT = Date.parse("2026-11-28T12:00:00+08:00");

test("扣抵：單日公式等於直接重算的 SMA", () => {
  const C = Array.from({ length: 40 }, (_, i) => 100 + i * 1.5 + (i % 3));
  for (const N of [5, 10, 20]) {
    const r = E.deduction(C, N, [123], 1, 0.02, 3, "2026-11-27");
    const ext = [...C, 123], direct = ext.slice(-N).reduce((a, b) => a + b, 0) / N;
    close(r.rows[0].ma, direct, 1e-9);
    assert.equal(r.rows[0].deduct, C[C.length - N], "扣抵值＝將移出視窗的收盤價");
    assert.equal(r.minCloseUp, C[C.length - N]);
  }
});

test("扣抵：未來多日逐日遞推（含 k > N 時用假設價）", () => {
  const C = Array.from({ length: 30 }, (_, i) => 50 + Math.sin(i) * 5 + i);
  const fut = [90, 85, 95, 70, 100];
  for (const N of [3, 5, 10]) {
    const r = E.deduction(C, N, fut, 5, 0.02, 1, "2026-11-27");
    for (let k = 1; k <= 5; k++) {
      const ext = [...C, ...fut.slice(0, k)], direct = ext.slice(-N).reduce((a, b) => a + b, 0) / N;
      close(r.rows[k - 1].ma, direct, 1e-9);
    }
  }
});

test("扣抵：使用交易日（跳過週末）", () => {
  assert.deepEqual(E.nextTradingDays("2026-11-27", 3), ["2026-11-30", "2026-12-01", "2026-12-02"]);
  const r = E.deduction(Array.from({ length: 30 }, (_, i) => 100 + i), 5, [1, 1, 1, 1, 1], 5, 0.02, 1, "2026-11-27");
  assert.equal(r.rows[0].date, "2026-11-30");
});

test("扣抵：資料不足時標示資料不足，不用 0 代替", () => {
  const r = E.deduction([1, 2, 3, 4, 5], 20, [5], 1, 0.02, 3, "2026-11-27");
  assert.equal(r.ok, false); assert.equal(r.reason, "資料不足"); assert.equal(r.rows, undefined);
});

test("扣抵：轉折日與黃金交叉提示", () => {
  const C = [...Array(20).fill(100), 99, 98, 97, 96, 95];       // MA5 下彎
  const r = E.deduction(C, 5, [110, 110, 110, 110, 110], 5, 0.02, 1, "2026-11-27");
  assert.equal(r.dir, -1); assert.ok(r.turn && r.turn.to === 1 && r.turn.k === 1);
  const map = { 5: r, 10: E.deduction(C, 10, [110, 110, 110, 110, 110], 5, 0.02, 1, "2026-11-27") };
  const x = E.crossHints(map); assert.equal(x[0].type, "golden");
});

test("評分門檻：五段分類與邊界", () => {
  const T = E.DEFAULTS.thresholds, c = v => E.classify(v, T).label;
  assert.equal(c(50), "強勢多頭"); assert.equal(c(49.9), "初步偏多"); assert.equal(c(20), "初步偏多");
  assert.equal(c(19.9), "多空未明"); assert.equal(c(-19.9), "多空未明"); assert.equal(c(-20), "初步偏空");
  assert.equal(c(-50), "強勢空頭"); assert.equal(c(null), "資料不足");
});

test("設定驗證：門檻重疊、權重、MACD", () => {
  const s = E.clone(E.DEFAULTS); assert.deepEqual(E.validate(s), []);
  s.thresholds.bull = 60; assert.ok(E.validate(s).some(e => e.includes("門檻")));
  const s2 = E.clone(E.DEFAULTS); for (const k in s2.enabled) s2.enabled[k] = false; assert.ok(E.validate(s2).some(e => e.includes("至少")));
  const s3 = E.clone(E.DEFAULTS); s3.macd.fast = 30; assert.ok(E.validate(s3).some(e => e.includes("快線需小於")));
  const s4 = E.clone(E.DEFAULTS); s4.history_days = 200; assert.ok(E.validate(s4).some(e => e.includes("歷史天數")));
});

test("設定遷移：v2 → v3，舊預設值換新預設、自訂值保留", () => {
  const v2 = { product: "MXF", session: "auto", history_days: 500, bull: 30, bear: 30, rr: { min: 1.5, stop: 50, target_rr: 2, lots: 2 },
    factors: { macd: { on: true, fast: 10, slow: 30, sig: 9 }, boll: { n: 20, k: 2 }, vol: { hi: 1.2, lo: 0.7 } } };
  const s = E.migrate(v2);
  assert.equal(s.version, 3); assert.equal(s.product, "MXF"); assert.equal(s.history_days, 600);
  assert.equal(s.rr.min, 2); assert.equal(s.rr.lots, 2); assert.equal(s.thresholds.bull, 20); assert.equal(s.thresholds.bear, -20);
  assert.equal(s.macd.fast, 10); assert.equal(s.macd.slow, 30); assert.equal(s.volume.hi, 1.3); assert.equal(s.volume.lo, 0.7);
  assert.deepEqual(E.validate(s), []);
  const s2 = E.migrate({ ...v2, bull: 25, bear: 35 }); assert.equal(s2.thresholds.bull, 25); assert.equal(s2.thresholds.bear, -35);
  assert.equal(E.migrate({ version: 3, weights: { bias: "7" } }).weights.bias, 7, "匯入的字串數字會轉成數字");
});

test("CSV 解析：排除盤後、價差、週合約，保留月合約", () => {
  const csv = ["交易日期,契約,到期月份(週別),開盤價,最高價,最低價,收盤價,漲跌價,漲跌%,成交量,結算價,未沖銷契約數,最後最佳買價,最後最佳賣價,歷史最高價,歷史最低價,是否因訊息面暫停交易,交易時段,價差對單式委託成交量",
    "2026/11/26,TX,202612  ,100,110,90,105,0,0%,9000,105,1,-,-,-,-,,一般,0",
    "2026/11/26,TX,202701  ,100,110,90,107,0,0%,300,107,1,-,-,-,-,,一般,0",
    "2026/11/26,TX,202612W4,100,110,90,104,0,0%,50000,104,1,-,-,-,-,,一般,0",
    "2026/11/26,TX,202612  ,100,125,90,120,0,0%,5000,-,-,-,-,-,-,,盤後,0",
    "2026/11/26,TX,202612/202701,2,2,2,2,0,0%,10,-,-,-,-,-,-,,一般,0"].join("\r\n");
  const r = E.parseDailyCsv(csv);
  assert.deepEqual(r["2026-11-26"].filter(x => x[6] === "D").map(x => x[0]), ["202612", "202701"]);
  assert.deepEqual(r["2026-11-26"].filter(x => x[6] === "N").map(x => x[4]), [120], "盤後列保留並標示為夜盤");
  assert.equal(r["2026-11-26"][0][4], 105);
});

test("CSV 缺值：開高低缺失或不合理的列不進入序列；成交量缺失保留 null、真實 0 量保留 0；重複列只取一次", () => {
  const H = "交易日期,契約,到期月份(週別),開盤價,最高價,最低價,收盤價,漲跌價,漲跌%,成交量,結算價,未沖銷契約數,最後最佳買價,最後最佳賣價,歷史最高價,歷史最低價,是否因訊息面暫停交易,交易時段";
  const r = E.parseDailyCsv([H, "2026/11/26,TX,202612,-,-,-,105,0,0%,9000,105,1,-,-,-,-,,一般", "2026/11/26,TX,202701,100,99,90,107,0,0%,0,107,1,-,-,-,-,,一般",
    "2026/11/27,TX,202612,100,110,90,105,0,0%,-,105,1,-,-,-,-,,一般", "2026/11/27,TX,202701,100,110,90,106,0,0%,0,106,1,-,-,-,-,,一般", "2026/11/27,TX,202701,100,110,90,106,0,0%,0,106,1,-,-,-,-,,一般",
    "2026/11/28,TX,202612,\"100\",\"110\",\"90\",\"105\",0,0%,\"1,234\",105,1,-,-,-,-,,一般"].join("\n"));
  assert.equal(r["2026-11-26"], undefined, "缺開高低、高低不合理的列都排除");
  assert.equal(r.issues.missingOHLC, 1); assert.equal(r.issues.badOHLC, 1); assert.equal(r.issues.duplicate, 1);
  const d27 = r["2026-11-27"]; assert.equal(d27.find(x => x[0] === "202612")[5], null); assert.equal(d27.find(x => x[0] === "202701")[5], 0);
  assert.equal(r["2026-11-28"][0][5], 1234, "引號內含千分位逗號");
  const bars = E.buildContinuous({ "2026-11-27": [["202612", 100, 110, 90, 105, null, "D"]] }).bars; assert.equal(bars[0].v, null);
});

test("轉倉：回溯調整，換月前價格加上新舊價差", () => {
  const raw = { "2026-11-16": [["202611", 0, 0, 0, 100, 900], ["202612", 0, 0, 0, 110, 50]],
    "2026-11-17": [["202611", 0, 0, 0, 101, 800], ["202612", 0, 0, 0, 111, 300]],
    "2026-11-18": [["202612", 112, 115, 108, 112, 900], ["202611", 102, 102, 102, 102, 100]],
    "2026-11-19": [["202612", 113, 116, 109, 113, 900]] };
  const { bars, rollovers } = E.buildContinuous(raw);
  assert.equal(rollovers.length, 1); assert.equal(rollovers[0].offset, 10);
  assert.deepEqual(bars.map(b => b.c), [110, 111, 112, 113]);
  // 選約只看前一交易日的成交量：11/18 當天 202612 量較大，但前一天（11/17）最大的是 202611 → 11/18 仍用 202611，11/19 才換月
  assert.deepEqual(bars.map(b => b.contract), ["202611", "202611", "202611", "202612"]); assert.equal(rollovers[0].date, "2026-11-19");
});

test("Pivot：只在右側 L 根完成後確認，新增 K 線不改變已確認的點（無前視）", () => {
  const bars = walk(200, 7), L = 3;
  const a = E.pivots(bars, L, 150), b = E.pivots(bars, L, 199);
  for (const p of a.hs) assert.ok(p.confirmAt <= 150 && b.hs.some(x => x.i === p.i));
  for (const p of a.ls) assert.ok(p.confirmAt <= 150 && b.ls.some(x => x.i === p.i));
  assert.ok(a.hs.every(p => p.i <= 147));
});

test("風報比", () => {
  assert.equal(E.rrRatio(50, 100), 2); assert.equal(E.rrRatio(0, 100), null); assert.equal(E.rrRatio(50, -10), null);
  const bars = walk(420, 3), s = E.clone(E.DEFAULTS);
  const r = E.analyze({ bars, settings: s, now: SAT, overrides: { entry: 100, stop: 90, target: 125 } });
  // v4.3：正式判斷改用淨風報比（扣來回手續費、滑價、稅）；毛風報比 2.5，扣成本後低於 2 → 不通過
  assert.equal(r.long.plan.rr, 2.5); assert.ok(r.long.plan.rrNet < r.long.plan.rr); assert.equal(r.long.plan.ok, r.long.plan.rrNet >= s.rr.min);
  const r3 = E.analyze({ bars, settings: s, now: SAT, overrides: { entry: 100, stop: 90, target: 140 } }); assert.ok(r3.long.plan.rrNet >= 2); assert.equal(r3.long.plan.ok, true);
  const r2 = E.analyze({ bars, settings: s, now: SAT, overrides: { entry: 100, stop: 90, target: 115 } });
  assert.equal(r2.long.plan.rr, 1.5); assert.equal(r2.long.plan.ok, false);
});

test("總分公式：100 × Σ(分數×權重) ÷ Σ(有效權重)；缺資料因子不算中性", () => {
  const bars = walk(420, 11), s = E.clone(E.DEFAULTS);
  const r = E.analyze({ bars, settings: s, now: SAT });
  let n = 0, d = 0; for (const f of r.factors) if (f.enabled && f.available) { n += f.score * f.weight; d += f.weight; }
  close(r.score, Math.round(100 * n / d * 100) / 100, 0.011);
  for (const f of r.factors) if (f.available) assert.ok([-1, -0.5, 0, 0.5, 1].includes(f.score));
  // 拿掉成交量 → 量價因子 unavailable，覆蓋率 85%
  const nov = bars.map(b => ({ ...b, v: null }));
  const r2 = E.analyze({ bars: nov, settings: s, now: SAT });
  const vf = r2.factors.find(f => f.key === "volume");
  assert.equal(vf.available, false); assert.equal(vf.score, null); assert.equal(r2.coverage, 85);
});

test("覆蓋率低於 80% 時不產生正式進場訊號", () => {
  const bars = walk(45, 5, 20000, 0.004);    // 不足 60 日、週 K 不足
  const r = E.analyze({ bars, settings: E.clone(E.DEFAULTS), now: SAT });
  assert.ok(r.coverage < 80); assert.ok(!["long", "short"].includes(r.advice.action));
});

test("未收盤 K：盤中加一根，收盤資料已含當日則不重複計入", () => {
  const bars = walk(420, 9); bars.forEach(b => { b.sa = b.v * 1e6; }); const last = bars[bars.length - 1].d;
  const nextD = E.nextTradingDays(last, 1)[0].replace(/-/g, "");
  const now = Date.parse(`${E.nextTradingDays(last, 1)[0]}T10:00:00+08:00`);
  const q = { price: 21000, open: 20900, high: 21050, low: 20880, volume: 40000, date: nextD, time: "095900" };
  const a = E.analyze({ bars, quote: q, session: "day", settings: E.clone(E.DEFAULTS), now });
  assert.equal(a.meta.barClosed, false); assert.equal(a.series.close.at(-1), 21000); assert.equal(a.series.dates.length, 120);
  assert.equal(a.factors.find(f => f.key === "volume").provisional, true, "盤中量價為暫時訊號");
  const q2 = { ...q, date: last.replace(/-/g, "") };
  const b = E.analyze({ bars, quote: q2, session: "day", settings: E.clone(E.DEFAULTS), now });
  assert.equal(b.series.dates.at(-1), last); assert.equal(b.meta.livePriceInBars, false);
  const n = E.analyze({ bars, quote: { ...q, date: nextD }, session: "night", settings: { ...E.clone(E.DEFAULTS), kline: "day" }, now: Date.parse(`${E.nextTradingDays(last, 1)[0]}T20:00:00+08:00`) });
  assert.equal(n.series.dates.at(-1), last, "只含日盤模式：夜盤不併入日 K"); assert.equal(n.price, 21000);
});

test("持倉管理：跌破結構停損 → 停損；做空建議可停用", () => {
  const bars = walk(420, 13), s = E.clone(E.DEFAULTS);
  const base = E.analyze({ bars, settings: s, now: SAT });
  const sup = base.levels.support;
  if (sup) {
    const pos = { side: "long", avg: base.price, lots: 1, date: bars[bars.length - 5].d, stopCurrent: sup.level - 5 * (base.indicators.atr || 1), stopSince: bars[bars.length - 5].d + "T09:00:00+08:00" };   // v4.2：只用已保存停損
    const r = E.analyze({ bars, settings: s, now: SAT, quote: { price: sup.level - 10 * (base.indicators.atr || 1) }, session: "night", position: pos });
    assert.ok(r.position.conditions.some(c => c.key === "stopHit" || c.key === "stopUnknown"), "觸及停損；資料過期時改為「無法確認是否觸及」");
    if (r.meta.stale) assert.equal(r.advice.action, "stale");
    // 沒有進場日期也沒有進場 ATR：不偷用今日 ATR 當原始停損，改為明確標示缺少
    const r2 = E.analyze({ bars, settings: s, now: SAT, quote: { price: sup.level - 10 * (base.indicators.atr || 1) }, session: "night", position: { side: "long", avg: base.price, lots: 1 } });
    assert.equal(r2.position.stop.initial, null); assert.match(r2.position.stop.atrSource, /未設定/); assert.equal(r2.position.stop.current, null); assert.ok(r2.position.stop.refTodayATR != null);
  }
  s.allowShort = false; s.thresholds = { strongBull: 100, bull: 99, bear: 0, strongBear: -1 };
  const r3 = E.analyze({ bars: walk(420, 17, 20000, -0.004), settings: s, now: SAT });
  if (r3.score <= 0) assert.notEqual(r3.advice.action, "short");
});

test("日 K 下載切段：依日曆月份，不跨月（含 2 月）", () => {
  const r = E.monthRanges("2026-01-15", "2026-04-03");
  assert.deepEqual(r, [["2026-01-15", "2026-01-31"], ["2026-02-01", "2026-02-28"], ["2026-03-01", "2026-03-31"], ["2026-04-01", "2026-04-03"]]);
  assert.deepEqual(E.monthRanges("2028-02-01", "2028-03-10")[0], ["2028-02-01", "2028-02-29"], "閏年");
});

test("資料缺口會發出警告", () => {
  const bars = walk(300, 4); const cut = bars.filter((b, i) => i < 100 || i > 120);
  const r = E.analyze({ bars: cut, settings: E.clone(E.DEFAULTS), now: SAT });
  assert.ok(r.warnings.some(w => w.includes("少了") && w.includes("資料缺漏")));
});

function rawWithNight(convention) {
  // 交易日 11/24～11/26；夜盤開盤＝前一交易日日盤收盤，收盤＝當日日盤開盤
  const day = { "2026-11-23": [100, 105, 98, 104, 1000], "2026-11-24": [106, 112, 103, 110, 1000], "2026-11-25": [111, 115, 107, 108, 1000], "2026-11-26": [109, 120, 108, 118, 1000] };
  const raw = {}, ds = Object.keys(day);
  for (const d of ds) raw[d] = [["202612", ...day[d], "D"]];
  for (let i = 1; i < ds.length; i++) {
    const prev = day[ds[i - 1]], cur = day[ds[i]];
    const night = ["202612", prev[3] + 1, Math.max(prev[3], cur[0]) + 9, Math.min(prev[3], cur[0]) - 7, cur[0], 400, "N"];
    const label = convention === "start" ? ds[i - 1] : ds[i];
    raw[label].push(night);
  }
  return raw;
}
test("全日 K：夜盤併入所屬交易日（自動判斷夜盤日期標示方式）", () => {
  for (const conv of ["start", "trade"]) {
    const r = E.buildContinuous(rawWithNight(conv), "full");
    assert.equal(r.nightConvention, conv);
    const b = r.bars.find(x => x.d === "2026-11-25");      // 夜盤：11/24 15:00～11/25 05:00
    assert.equal(b.o, 111, "開盤＝夜盤開盤（前一日收盤 110 + 1）"); assert.equal(b.c, 108, "收盤＝日盤收盤");
    assert.equal(b.h, 120); assert.equal(b.l, 103); assert.equal(b.v, 1400, "量＝日盤＋夜盤");
    const d = E.buildContinuous(rawWithNight(conv), "day").bars.find(x => x.d === "2026-11-25");
    assert.equal(d.o, 111); assert.equal(d.h, 115); assert.equal(d.v, 1000, "只含日盤模式不併入");
  }
});
test("全日 K：盤中即時 K 合併夜盤；夜盤進行中另起下一交易日的未收盤 K", () => {
  const bars = walk(420, 9), last = bars.at(-1).d, T = E.nextTradingDays(last, 1)[0], Tn = T.replace(/-/g, "");
  const s = E.clone(E.DEFAULTS); assert.equal(s.kline, "full");
  const dayQ = { price: 21000, open: 20900, high: 21050, low: 20880, volume: 40000, date: Tn, time: "100000" };
  const nightQ = { price: 20910, open: 20700, high: 21200, low: 20650, volume: 30000, date: Tn, time: "045959" };
  const a = E.analyze({ bars, quote: dayQ, quotes: { day: dayQ, night: nightQ }, session: "day", settings: s, now: Date.parse(`${T}T10:00:00+08:00`) });
  assert.equal(a.series.dates.at(-1), T); assert.equal(a.series.close.at(-1), 21000); assert.equal(a.meta.barClosed, false);
  assert.equal(a.weekly !== undefined, true);
  // 夜盤 20:00：今日日盤已收（正式資料尚未更新）＋明日夜盤進行中 → 兩根未收盤 K，各計一次
  const eveN = { price: 21100, open: 21010, high: 21150, low: 20990, volume: 9000, date: Tn, time: "200000" };
  const b = E.analyze({ bars, quote: eveN, quotes: { day: dayQ, night: eveN }, session: "night", settings: s, now: Date.parse(`${T}T20:00:00+08:00`) });
  const T2 = E.nextTradingDays(T, 1)[0];
  assert.deepEqual(b.series.dates.slice(-2), [T, T2]); assert.equal(b.series.close.at(-1), 21100);
  assert.equal(b.meta.lastClosedBar, last);
  // 只含日盤模式：夜盤不併入
  s.kline = "day";
  const c = E.analyze({ bars, quote: eveN, quotes: { day: dayQ, night: eveN }, session: "night", settings: s, now: Date.parse(`${T}T20:00:00+08:00`) });
  assert.equal(c.series.dates.at(-1), last);
});

test("週末：K 線停在最後交易日、不加只含夜盤的 K，評分照常產生", () => {
  // 最後交易日 2026-11-27（週五）；週六中午，夜盤報價屬於下週一
  const bars = walk(420, 21).map((b, i, a) => ({ ...b, d: E.addDays("2026-11-27", 0) })), real = [];
  let d = "2026-11-27"; for (let i = 419; i >= 0; i--) { real.unshift({ ...bars[i], d }); do { d = E.addDays(d, -1); } while ([0, 6].includes(new Date(d + "T00:00:00Z").getUTCDay())); }
  const nightQ = { price: 20000, open: 19950, high: 20050, low: 19900, volume: 30000, date: "20261128", time: "045959" };
  const dayQ = { price: real.at(-1).c, open: real.at(-1).o, high: real.at(-1).h, low: real.at(-1).l, volume: 90000, date: "20261127", time: "134500" };
  for (const kline of ["full", "day"]) {
    const s = { ...E.clone(E.DEFAULTS), kline };
    const r = E.analyze({ bars: real, quote: nightQ, quotes: { day: dayQ, night: nightQ }, session: "night", settings: s, now: Date.parse("2026-11-28T12:00:00+08:00") });
    assert.equal(r.series.dates.at(-1), "2026-11-27"); assert.equal(r.meta.lastClosedBar, "2026-11-27"); assert.equal(r.meta.barClosed, true);
    assert.equal(r.meta.stale, false); assert.ok(r.score != null && r.coverage >= 80);
    assert.ok(r.warnings.some(w => w.includes("非交易時段")));
  }
  // 週六凌晨夜盤仍在交易 → 全日 K 加一根下週一的未收盤 K
  const r2 = E.analyze({ bars: real, quote: { ...nightQ, time: "023000" }, quotes: { day: dayQ, night: { ...nightQ, time: "023000" } }, session: "night", settings: E.clone(E.DEFAULTS), now: Date.parse("2026-11-28T02:30:00+08:00") });
  assert.equal(r2.series.dates.at(-1), "2026-11-30"); assert.equal(r2.meta.lastClosedBar, "2026-11-27");
});
test("國定假日：報價停在前幾天不算過期", () => {
  const bars = walk(420, 22); const last = bars.at(-1).d;
  const q = { price: bars.at(-1).c, date: last.replace(/-/g, ""), time: "134500" };
  const now = Date.parse(`${E.addDays(last, 4)}T10:00:00+08:00`);
  const r = E.analyze({ bars, quote: q, quotes: { day: q }, session: "day", settings: E.clone(E.DEFAULTS), now });
  assert.ok(!r.warnings.some(w => w.includes("分鐘未更新")));
});

test("連假：報價與歷史都停在最後交易日時，不視為過期", () => {
  const bars = walk(420, 23); const last = bars.at(-1).d;
  const q = { price: bars.at(-1).c, date: last.replace(/-/g, ""), time: "134500" };
  const now = Date.parse(`${E.nextTradingDays(last, 6).at(-1)}T10:00:00+08:00`);   // 6 個交易日後（農曆年）
  const r = E.analyze({ bars, quote: q, quotes: { day: q }, session: "day", settings: E.clone(E.DEFAULTS), now });
  assert.equal(r.meta.stale, false);
  const r2 = E.analyze({ bars: bars.slice(0, -3), quote: q, quotes: { day: q }, session: "day", settings: E.clone(E.DEFAULTS), now });
  assert.equal(r2.meta.stale, true, "報價比歷史新好幾天 → 歷史過期");
});

test("即時行情失敗的備援：用每日行情組出最近日盤與夜盤收盤（兩種夜盤日期標示都正確）", () => {
  for (const conv of ["start", "trade"]) {
    const raw = rawWithNight(conv);
    // 加一個 11/26 晚上開盤、屬於 11/27 交易日的夜盤（日盤 11/27 尚未公布）
    const extra = ["202612", 119, 125, 117, 123, 300, "N"]; (conv === "start" ? raw["2026-11-26"] : (raw["2026-11-27"] = [])).push(extra);
    const fb = E.quoteFromDaily(raw, "TMF");
    assert.equal(fb.day.price, 118); assert.equal(fb.day.date, "20261126"); assert.equal(fb.day.ref, 108); assert.equal(fb.day.fallback, true);
    assert.equal(fb.night.price, 123); assert.equal(fb.night.date, "20261127"); assert.equal(fb.night.time, "050000"); assert.equal(fb.night.ref, 118);
    assert.equal(fb.latest, fb.night);
  }
});
