const test = require("node:test"), assert = require("node:assert");
const fs = require("fs"), path = require("path");
const Engine = require("../engine.js"), M = require("../market.js");

test("parseDailyCsv 保留未平倉、結算價與全月份合計", () => {
  const buf = fs.readFileSync(path.join(__dirname, "fixtures/daily_cp950.csv"));
  const raw = Engine.parseDailyCsv(new TextDecoder("big5").decode(buf));
  const d = Object.keys(raw).sort()[0], D = raw[d].filter(r => r[6] === "D");
  assert.ok(D.length >= 1);
  assert.strictEqual(D[0][7], 80000); assert.strictEqual(D[0][8], 10657);
  assert.ok(D.every(r => r[9] === D[0][9]) && D[0][9] >= 80000);
  raw[d].filter(r => r[6] === "N").forEach(r => assert.strictEqual(r[7], null));
});

function mkRaw(n) {
  const raw = {}, spot = {}; let p = 20000, oi = 80000;
  for (let k = 0; k < n; k++) {
    const t = Date.UTC(2026, 0, 5) + k * 864e5, dt = new Date(t), w = dt.getUTCDay(); if (!w || w === 6) continue;
    const d = dt.toISOString().slice(0, 10), m = d.slice(0, 4) + d.slice(5, 7);
    p += Math.sin(k / 5) * 40; oi += Math.round(Math.cos(k / 7) * 500);
    const nm = String(+m + (m.endsWith("12") ? 89 : 1));
    raw[d] = [[m, p, p + 50, p - 50, p, 50000, "D", oi, p, oi + 3000], [nm, p + 20, p + 70, p - 30, p + 20, 3000, "D", 3000, p + 20, oi + 3000]];
    spot[d] = p - 30;
  }
  return { raw, spot };
}

test("未平倉分析：變化、百分位、價格與 OI 分類", () => {
  const { raw } = mkRaw(400), bars = Engine.buildContinuous(raw, "day").bars, a = M.oiAnalysis(raw, bars);
  assert.ok(a.available); assert.ok(a.pct252 >= 0 && a.pct252 <= 100); assert.ok(["upUp", "upDn", "dnUp", "dnDn", "none"].includes(a.classify.key));
  assert.strictEqual(M.priceOiClass(10, 100).key, "upUp"); assert.strictEqual(M.priceOiClass(-10, -100).key, "dnDn");
  assert.ok(M.priceOiClass(10, 100, true).lowConfidence);
  const old = {}; for (const d in raw) old[d] = raw[d].map(r => r.slice(0, 7));
  assert.strictEqual(M.oiAnalysis(old, bars).available, false);   // 舊快取沒有 OI，不可當 0
});

test("基差：近月實際合約收盤 − 加權指數；夜盤標示為估算", () => {
  const { raw, spot } = mkRaw(200), b = M.basisAnalysis(raw, spot, { price: 100, spot: 90, spotStale: true });
  assert.ok(b.available); assert.strictEqual(b.basis, 30); assert.ok(b.live.estimated); assert.ok(/估算/.test(b.live.note));
  assert.strictEqual(typeof b.settle.calDays, "number");
});

test("結算日：每月第三個星期三", () => {
  assert.strictEqual(M.thirdWed("202612"), "2026-12-16"); assert.strictEqual(M.thirdWed("202701"), "2027-01-20"); assert.strictEqual(M.thirdWed("202609"), "2026-09-16");
});

test("三大法人 CSV：依表頭解析，大台約當不直接加總口數", () => {
  const head = "日期,商品名稱,身份別,多方交易口數,多方交易契約金額(千元),空方交易口數,空方交易契約金額(千元),多空交易口數淨額,多空交易契約金額淨額(千元),多方未平倉口數,多方未平倉契約金額(千元),空方未平倉口數,空方未平倉契約金額(千元),多空未平倉口數淨額,多空未平倉契約金額淨額(千元)";
  const rows = ["2026/11/27,臺股期貨,外資,1,1,1,1,0,0,20000,1,40000,1,-20000,-1", "2026/11/27,小型臺指期貨,外資,1,1,1,1,0,0,1,1,1,1,4000,1",
    "2026/11/27,微型臺指期貨,外資,1,1,1,1,0,0,1,1,1,1,2000,1", "2026/11/27,臺股期貨,投信,1,1,1,1,0,0,1,1,1,1,3000,1", "2026/11/27,電子期貨,外資,1,1,1,1,0,0,1,1,1,1,999,1"];
  const x = M.parseFutInst([head, ...rows].join("\n"));
  assert.strictEqual(x["2026-11-27"].TX.fini.netOI, -20000); assert.strictEqual(x["2026-11-27"].TX.fini.longOI, 20000);
  assert.strictEqual(M.txEq(x["2026-11-27"], "fini"), -20000 + 1000 + 100);
  assert.ok(!x["2026-11-27"].電子);
  assert.throws(() => M.parseFutInst("<html>錯誤</html>"));
  assert.deepStrictEqual(M.parseFutInst("<html>查無資料</html>"), {});
});

test("BFI82U 與 MI_INDEX 解析（新舊 JSON 格式）", () => {
  const b = M.parseBFI82U({ stat: "OK", fields: ["單位名稱", "買進金額", "賣出金額", "買賣差額"], data: [["自營商(自行買賣)", "1", "1", "100"], ["投信", "1", "1", "-50"], ["外資及陸資(不含外資自營商)", "1", "1", "1,000,000"], ["外資自營商", "1", "1", "500"], ["合計", "1", "1", "999"]] });
  assert.strictEqual(b.fini, 1000500); assert.strictEqual(b.sitc, -50); assert.strictEqual(b.dealer, 100);
  const j = { stat: "OK", tables: [{ title: "價格指數", fields: ["a"], data: [["x"]] }, { title: "漲跌證券數合計", fields: ["類型", "整體市場", "股票"], data: [["上漲(漲停)", "9,000(50)", "600(20)"], ["下跌(跌停)", "5,000(3)", "300(1)"], ["持平", "100", "50"], ["未成交", "10", "5"], ["無比價", "1", "1"]] }] };
  const r = M.parseBreadth(j); assert.deepStrictEqual([r.up, r.limitUp, r.down, r.limitDown, r.flat], [600, 20, 300, 1, 50]);
  assert.strictEqual(M.parseBreadth({ stat: "很抱歉，沒有符合條件的資料!" }), null);
});

test("市場廣度：缺 MA20/MA60/新高新低不以 0 分計，覆蓋率 45%", () => {
  const days = {}; for (let k = 0; k < 15; k++) days[`2026-11-${String(k + 1).padStart(2, "0")}`] = { up: 600 + k * 10, down: 300, flat: 50 };
  const a = M.breadthAnalysis(days); assert.strictEqual(a.coverage, 45); assert.strictEqual(a.formal, false); assert.ok(a.score > 0);
  assert.ok(a.items.filter(x => x.score == null).length === 3);
});

test("籌碼評分：-100～+100，缺資料排除並揭露覆蓋率", () => {
  const inst = {}; for (let k = 0; k < 60; k++) { const d = new Date(Date.UTC(2026, 6, 1) + k * 864e5).toISOString().slice(0, 10); inst[d] = { TX: { fini: { netOI: -30000 + k * 300 } }, MTX: { fini: { netOI: 400 } }, TMF: { fini: { netOI: 2000 } } }; }
  const c = M.chipAnalysis(inst, {}, null, []);
  assert.ok(c.available); assert.ok(c.score >= -100 && c.score <= 100); assert.strictEqual(c.coverage, 50);
  assert.ok(c.items.find(x => x.key === "level").score > 0);
});

test("外部市場：盤中未收盤的 K 棒不計分；VIX 方向相反", () => {
  const t = [], c = []; for (let k = 0; k < 40; k++) { t.push(1.7e9 + k * 86400); c.push(100 + k); }
  const meta = { regularMarketTime: t[39], currentTradingPeriod: { regular: { start: t[39] - 3600, end: t[39] + 3600 } } };
  const up = M.extItem(M.EXT[0], { meta, t, c }, t[39] * 1000);
  assert.ok(up.marketOpen); assert.strictEqual(up.closePrice, 138); assert.strictEqual(up.price, 139); assert.ok(up.score > 0);
  const vix = M.extItem(M.EXT.find(x => x.sym === "^VIX"), { meta, t, c }, t[39] * 1000); assert.ok(vix.score < 0);
  const R = M.extAnalysis([up, vix], t[39] * 1000); assert.ok(R.coverage === 40 && !R.formal);
});

test("事件日曆：結算日、FOMC、自訂事件；不給多空分數", () => {
  const ev = M.events("2026-11-29", "2026-12-10 美國 CPI;bad line", 30);
  assert.ok(ev.some(e => e.date === "2026-12-16" && /結算/.test(e.name)));
  assert.ok(ev.some(e => e.date === "2026-12-09" && /FOMC/.test(e.name)));
  assert.ok(ev.some(e => e.name === "美國 CPI")); assert.ok(ev.every(e => e.score === undefined));
});

test("PCR CSV", () => {
  const p = M.parsePcr("日期,賣權成交量,買權成交量,買賣權成交量比率%,賣權未平倉量,買權未平倉量,買賣權未平倉量比率%\n2026/11/27,100,200,50.00,300,200,150.00");
  assert.strictEqual(p["2026-11-27"].oiPcr, 150); assert.strictEqual(p["2026-11-27"].volPcr, 50);
});

test("9. 跨來源日期錯開或商品缺漏時，不產生假完整評分", () => {
  const day = (tx, mtx, tmf) => ({ TX: { fini: { netOI: tx } }, ...(mtx == null ? {} : { MTX: { fini: { netOI: mtx } } }), ...(tmf == null ? {} : { TMF: { fini: { netOI: tmf } } }) });
  assert.equal(M.txEq(day(-1000, 400, 200), "fini", "2026-11-27"), -1000 + 100 + 10);
  assert.equal(M.txEq(day(-1000, 400, null), "fini", "2026-11-27"), null, "微台缺資料 → 不計算");
  assert.equal(M.txEq(day(-1000, 400, null), "fini", "2024-07-26"), -900, "微台上市前不需要");
  const inst = {}; for (let k = 0; k < 40; k++) { const d = new Date(Date.UTC(2026, 9, 1) + k * 864e5).toISOString().slice(0, 10); inst[d] = day(-20000 + k * 100, 400, 2000); }
  const last = Object.keys(inst).sort().pop(), bfi = {}; for (let k = 0; k < 10; k++) bfi[new Date(Date.parse(last) - (k + 1) * 864e5).toISOString().slice(0, 10)] = { fini: 1e9 };
  const c = M.chipAnalysis(inst, bfi, { available: true, date: "2026-01-01", classify: { s: 1, text: "x" } }, []);
  assert.equal(c.items.find(x => x.key === "spotTrend").score, null, "現貨法人日期落後 → 不納入");
  assert.equal(c.items.find(x => x.key === "priceOi").score, null, "OI 日期不同 → 不納入");
  assert.ok(c.coverage < 80 && !c.formal); assert.equal(c.dates.cutoff, last);
  inst[last] = day(-20000, 400, null); assert.equal(M.chipAnalysis(inst, {}, null, []).items.find(x => x.key === "futChange").score, null);
});

test("個股收盤（ALLBUT0999）解析：只留一般股票、參考價、不比價", () => {
  const F = ["證券代號", "證券名稱", "成交股數", "成交筆數", "成交金額", "開盤價", "最高價", "最低價", "收盤價", "漲跌(+/-)", "漲跌價差", "最後揭示買價", "最後揭示買量", "最後揭示賣價", "最後揭示賣量", "本益比"];
  const row = (c, cl, sg, df) => [c, "x", "1", "1", "1", "1", "1", "1", cl, sg, df, "", "", "", "", ""];
  const j = { stat: "OK", tables: [{ title: "漲跌證券數合計", fields: ["類型", "整體市場", "股票"], data: [] }, { title: "每日收盤行情", fields: F, data: [
    row("0050", "191.70", "<p style= color:red>+</p>", "4.45"), row("2330", "1,050.00", "<p style= color:red>+</p>", "10.00"), row("2317", "200.00", "<p style= color:green>-</p>", "2.50"),
    row("1101", "40.00", "<p> </p>", "0.00"), row("2881A", "60", "<p> </p>", "0.00"), row("9999", "10.00", "<p>X</p>", "0.00"), row("1234", "--", "<p> </p>", "0.00")] }] };
  const s = M.parseStocks(j);
  assert.deepStrictEqual(s["2330"], [1050, 1040]); assert.deepStrictEqual(s["2317"], [200, 202.5]); assert.deepStrictEqual(s["1101"], [40, 40]);
  assert.deepStrictEqual(s["9999"], [10, null]); assert.strictEqual(s["1234"], null);
  assert.ok(!("0050" in s) && !("2881A" in s));
  assert.strictEqual(M.parseStocks({ stat: "很抱歉，沒有符合條件的資料!" }), null);
});

test("站上 MA20／MA60：除權息還原、缺資料不計 0 分、缺交易日不計分", () => {
  const ds = []; let t = Date.parse("2026-08-03T00:00:00Z"); while (ds.length < 60) { const d = new Date(t), w = d.getUTCDay(); if (w && w < 6) ds.push(d.toISOString().slice(0, 10)); t += 864e5; }
  const days = {};
  ds.forEach((d, k) => {
    const A = 100 + k;                               // 一路上漲 → 站上
    const B = 200 - k;                               // 一路下跌 → 跌破
    const C = k < 50 ? 100 : 90;                     // 第 50 天除息 10 元，價格其實沒變 → 還原後不在均線之上（持平）
    days[d] = { "1111": [A, k ? A - 1 : A], "2222": [B, k ? B + 1 : B], "3333": [C, k === 50 ? 90 : C] };
    if (k === 30) delete days[d]["2222"];          // 停牌一天：MA60 排除，MA20 照算
    if (k === 31) days[d]["2222"][1] = 200 - 29;   // 復牌日參考價＝停牌前最後收盤
  });
  const r = M.stockMA(days, 0);
  assert.strictEqual(r.ma20.n, 3); assert.strictEqual(r.ma20.above, 1);   // 1111 站上；3333 還原後持平不算站上
  assert.strictEqual(r.ma60.n, 2); assert.strictEqual(r.ma60.skip, 1);
  assert.strictEqual(r.adjusted, 1);
  assert.deepStrictEqual(r.nhnl, { nh: 1, nl: 0, n: 2 });   // 1111 新高；3333 持平不算；2222 缺一天排除
  assert.strictEqual(M.breadthAnalysis({}, null, r).available, false);
  const br = {}; ds.slice(-15).forEach(d => { br[d] = { up: 600, down: 300, flat: 50 }; });
  const a = M.breadthAnalysis(br, null, r);
  assert.strictEqual(a.coverage, 100); assert.strictEqual(a.items.find(x => x.key === "nhnl").score, 10); const it = a.items.find(x => x.key === "ma20"); assert.strictEqual(it.score, Math.round((100 / 3 - 50) * 2));
  const g = M.breadthAnalysis(br, null, M.stockMA(days, 2)); assert.strictEqual(g.items.find(x => x.key === "ma20").score, null); assert.strictEqual(g.coverage, 45);
  const s = M.breadthAnalysis(br, null, M.stockMA(Object.fromEntries(ds.slice(-30).map(d => [d, days[d]])), 0));
  assert.notStrictEqual(s.items.find(x => x.key === "ma20").score, null); assert.strictEqual(s.items.find(x => x.key === "ma60").score, null);
});
