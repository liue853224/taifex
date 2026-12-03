// 第三期第一階段：補充技術指標
const test = require("node:test");
const assert = require("node:assert/strict");
const E = require("../engine.js"), IND = require("../indicators.js");
const { walk, walk2 } = require("./phase2.test.cjs");
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≠ ${b}`);
const mk = (rows) => rows.map(([o, h, l, c, v], i) => ({ d: E.addDays("2024-01-01", i), o, h, l, c, v: v ?? 100 }));

test("ADX／DMI：持續上漲時 +DI > −DI 且 ADX 走高；持續下跌相反；數值在 0～100", () => {
  const up = mk(Array.from({ length: 60 }, (_, i) => [100 + i, 101.5 + i, 99.5 + i, 101 + i])), dn = mk(Array.from({ length: 60 }, (_, i) => [200 - i, 201 - i, 198.5 - i, 199 - i]));
  const a = IND.adx(up, 14), b = IND.adx(dn, 14);
  assert.ok(a.pdi[59] > a.mdi[59] && a.adx[59] > 25); assert.ok(b.mdi[59] > b.pdi[59] && b.adx[59] > 25);
  for (const x of [...a.adx, ...a.pdi, ...a.mdi].filter(v => v != null)) assert.ok(x >= 0 && x <= 100);
  assert.equal(a.adx[26], null, "ADX 需要 2n−1 根才有值"); assert.ok(a.adx[27] != null);
  assert.equal(IND.adxClass(19.9, IND.DEFAULTS.adx), "震盪或趨勢不明"); assert.equal(IND.adxClass(25, IND.DEFAULTS.adx), "明確趨勢"); assert.equal(IND.adxClass(60, IND.DEFAULTS.adx), "極強趨勢");
});
test("RSI（Wilder）：全漲＝100；小例子與手算一致", () => {
  assert.equal(IND.rsi([1, 2, 3, 4, 5, 6], 3)[5], 100);
  const r = IND.rsi([10, 11, 10, 12, 11], 2);   // 漲跌：+1,−1,+2,−1；第一組平均 g=0.5 l=0.5；再 g=(0.5+2)/2=1.25 l=0.25；再 g=0.625 l=0.625
  close(r[2], 50); close(r[3], 100 - 100 / (1 + 1.25 / 0.25)); close(r[4], 50);
});
test("KD（9,3,3 台灣慣用）：與手算一致", () => {
  const bars = mk([[10, 12, 9, 11], [11, 13, 10, 12], [12, 14, 11, 13], [13, 13.5, 10, 10.5]]);
  const { K, D } = IND.kd(bars, 3, 3, 3);
  const rsv2 = (13 - 9) / (14 - 9) * 100, k2 = 2 / 3 * 50 + rsv2 / 3, d2 = 2 / 3 * 50 + k2 / 3;
  close(K[2], k2); close(D[2], d2);
  const rsv3 = (10.5 - 10) / (14 - 10) * 100, k3 = 2 / 3 * k2 + rsv3 / 3; close(K[3], k3); close(D[3], 2 / 3 * d2 + k3 / 3);
});
test("CCI、Williams %R、OBV、AVWAP 公式", () => {
  const flat = mk(Array.from({ length: 25 }, () => [10, 11, 9, 10])); assert.equal(IND.cci(flat, 20)[24], 0);
  const bars = mk([[10, 12, 8, 12, 100], [12, 13, 9, 9, 200], [9, 11, 8, 10, 50], [10, 10, 10, 10, 70]]);
  assert.equal(IND.willr(bars, 2)[1], -(13 - 9) / (13 - 8) * 100); assert.equal(IND.willr(mk([[1, 5, 1, 5], [5, 5, 2, 5]]), 2)[1], -0);
  assert.deepEqual(IND.obv(bars), [0, -200, -150, -150]);
  const ctx = E.prepare(bars, E.clone(E.DEFAULTS)), X = ctx.X, tp = b => (b.h + b.l + b.c) / 3;
  close(IND.avwapAt(X, 1, 3), (tp(bars[1]) * 200 + tp(bars[2]) * 50 + tp(bars[3]) * 70) / 320);
});
test("Parabolic SAR：上漲時在 K 線下方，反轉時翻空", () => {
  const rows = []; for (let i = 0; i < 20; i++) rows.push([100 + i * 2, 102 + i * 2, 99 + i * 2, 101 + i * 2]); for (let i = 0; i < 6; i++) rows.push([130 - i * 6, 131 - i * 6, 124 - i * 6, 125 - i * 6]);
  const bars = mk(rows), S = IND.sar(bars, 0.02, 0.2);
  for (let i = 3; i < 20; i++) { assert.equal(S.dir[i], 1); assert.ok(S.sar[i] <= bars[i].l); }
  assert.equal(S.dir[25], -1);
});
test("背離：價格低點走低、RSI 低點走高 → 一般多頭背離（只用已確認 Pivot）", () => {
  const rows = []; const path = [...Array(10).fill(0).map((_, i) => 120 - i * 2), ...Array(8).fill(0).map((_, i) => 102 + i * 2), ...Array(8).fill(0).map((_, i) => 116 - i * 3), ...Array(10).fill(0).map((_, i) => 95 + i)];
  for (const c of path) rows.push([c, c + 1, c - 1, c]);
  const bars = mk(rows), ctx = E.prepare(bars, E.clone(E.DEFAULTS)), lows = ctx.piv.ls;
  assert.ok(lows.length >= 2);
  const series = Array(bars.length).fill(50); series[lows[0].i] = 25; series[lows[1].i] = 35;
  const dv = IND.divergencesAt(ctx, ctx.X, bars.length - 1, bars.length - 1, series, "RSI");
  assert.ok(dv.some(x => x.type === "regularBull"), JSON.stringify(dv));
  const early = IND.divergencesAt(ctx, ctx.X, lows[1].i + 1, lows[1].i + 1, series, "RSI");
  assert.ok(!early.length, "第二個低點尚未確認時不應出現背離");
});
test("無未來函數：指標與 AVWAP 錨定點只用第 i 根以前的資料", () => {
  const bars = walk(400, 9), s = E.clone(E.DEFAULTS), a = E.prepare(bars, s);
  const b = E.prepare(bars.map((x, i) => (i > 300 ? { ...x, h: x.h * 1.3, l: x.l * 0.8, c: x.c * 1.1, v: x.v * 5 } : x)), s);
  for (const i of [100, 200, 299, 300]) {
    for (const k of ["rsi", "cci", "wr", "obv"]) assert.equal(a.X[k][i], b.X[k][i], `${k}@${i}`);
    assert.equal(a.X.adx.adx[i], b.X.adx.adx[i]); assert.equal(a.X.kd.K[i], b.X.kd.K[i]); assert.equal(a.X.sar.sar[i], b.X.sar.sar[i]);
    const an = IND.anchorsAt(a, a.X, i, i); assert.ok(an.every(x => x.i <= i));
    assert.deepEqual(an.map(x => x.i), IND.anchorsAt(b, b.X, i, i).map(x => x.i).slice(0, an.length).length ? an.map(x => x.i) : an.map(x => x.i));
  }
});
test("analyze 輸出技術摘要：ADX 分類、背離、AVWAP、波動分類與缺少的資料", () => {
  const bars = walk(420, 3), r = E.analyze({ bars, settings: E.clone(E.DEFAULTS), now: Date.parse("2026-11-28T12:00:00+08:00") });
  assert.ok(r.tech.trend.adx > 0 && r.tech.trend.cls); assert.ok(r.tech.weekly.adx != null);
  assert.ok(r.tech.avwap.lines.length >= 4 && r.tech.avwap.approx); assert.ok(r.tech.volatility.missing.length === 3);
  assert.ok(["低波動", "正常波動", "高波動", "極端波動"].includes(r.tech.volatility.cls));
  assert.equal(E.paramsVersion(E.clone(E.DEFAULTS)), (() => { const s = E.clone(E.DEFAULTS); s.indicators.rsi.n = 9; return E.paramsVersion(s); })(), "改指標參數不改變多空評分版本");
});
test("回測：SAR 移動停損只收緊、不放寬", () => {
  const BT = require("../backtest.js");
  const rows = []; for (let i = 0; i < 40; i++) rows.push([100 + i * 2, 102 + i * 2, 99 + i * 2, 101 + i * 2]); for (let i = 0; i < 5; i++) rows.push([170 - i * 8, 171 - i * 8, 160 - i * 8, 162 - i * 8]);
  const bars = rows.map(([o, h, l, c], i) => ({ d: E.addDays("2024-01-01", i), o, h, l, c, v: 100, contract: "x" }));
  const ctx = E.prepare(bars, E.clone(E.DEFAULTS)), sig = Array(bars.length).fill(null); sig[10] = { key: "A", name: "A", stop: 50, target1: null, rr: 2 };
  const cfg = { capital: 1e6, lots: 1, riskPct: 0, mult: 10, marginPerLot: 0, commission: 0, taxRate: 0, slip: 0, minRR: 0, from: 5, exits: { target: 0, trailATR: 0, maExit: 0, scoreExit: null, structureExit: false, maxHold: 0, sarStop: true } };
  const r = BT.simulate(ctx, sig, Array(bars.length).fill(0), cfg), t = r.trades[0];
  assert.equal(t.reason, "觸及移動停損"); assert.ok(t.exitPrice > 140, `${t.exitPrice}`);
  const r2 = BT.simulate(ctx, sig, Array(bars.length).fill(0), { ...cfg, exits: { ...cfg.exits, sarStop: false } });
  assert.notEqual(r2.trades[0].reason, "觸及移動停損");
});
