// 第三、四階段：回測引擎
const test = require("node:test");
const assert = require("node:assert/strict");
const E = require("../engine.js"), BT = require("../backtest.js");
const { walk, walk2 } = require("./phase2.test.cjs");

/** 平穩 K 線（收盤 100），再覆寫指定日期的開高低收。 */
function flat(n, over = {}) {
  const bars = []; let d = "2024-01-01";
  for (let i = 0; i < n; i++) { do { d = E.addDays(d, 1); } while ([0, 6].includes(new Date(d + "T00:00:00Z").getUTCDay()));
    bars.push({ d, o: 100, h: 101, l: 99, c: 100, v: 1000, contract: "202401", ...(over[i] || {}) }); }
  return bars;
}
const base = { capital: 100000, lots: 1, riskPct: 0, mult: 10, marginPerLot: 0, commission: 20, taxRate: 0.00002, slip: 1, minRR: 0, exits: { target: 1, trailATR: 0, maExit: 0, scoreExit: null, structureExit: false, maxHold: 0 } };
const run = (bars, sigAt, sig, cfg = {}) => { const ctx = E.prepare(bars, E.clone(E.DEFAULTS)); const S = Array(bars.length).fill(null); S[sigAt] = { key: "A", name: "策略 A", ...sig };
  return BT.simulate(ctx, S, Array(bars.length).fill(10), { ...base, from: 5, to: bars.length - 1, ...cfg }); };

test("成交：訊號隔日開盤＋滑價進場；觸及目標以目標價−滑價出場；成本與損益計算", () => {
  const bars = flat(40, { 11: { o: 100, h: 101, l: 99.5, c: 100 }, 12: { o: 101, h: 111, l: 100, c: 110 } });
  const r = run(bars, 10, { stop: 95, target1: 110, rr: 2 });
  const t = r.trades[0];
  assert.equal(t.entryDate, bars[11].d); assert.equal(t.entryPrice, 101); assert.equal(t.exitPrice, 109); assert.equal(t.reason, "達到目標");
  const cost = 2 * 20 + 0.00002 * 101 * 10 + 0.00002 * 109 * 10;
  // v4.3.1：帳本保留完整精度（顯示時才取整）
  assert.equal(t.gross, (109 - 101) * 10); assert.ok(Math.abs(t.net - (80 - cost)) < 1e-9); assert.ok(Math.abs(t.cost - cost) < 1e-9);
  assert.equal(t.slippageCost, 2 * 1 * 10, "進出場各 1 點滑價（已含在成交價）");
  assert.equal(r.metrics.final, Math.round(100000 + 80 - cost)); assert.equal(t.holdDays, 2);
});
test("跳空停損：開盤直接低於停損，用開盤價出場，不假設在停損價成交", () => {
  const bars = flat(40, { 12: { o: 90, h: 92, l: 88, c: 91 } });
  const t = run(bars, 10, { stop: 95, target1: 110, rr: 2 }).trades[0];
  assert.equal(t.reason, "開盤跳空跌破停損"); assert.equal(t.exitPrice, 89); assert.equal(t.points, 89 - 101);
});
test("同一根 K 同時觸及停損與目標：保守採停損", () => {
  const bars = flat(40, { 12: { o: 100, h: 112, l: 94, c: 105 } });
  const t = run(bars, 10, { stop: 95, target1: 110, rr: 2 }).trades[0];
  assert.equal(t.reason, "同日觸及停損與目標（保守採停損）"); assert.equal(t.exitPrice, 94);
});
test("跳空進場：開盤低於停損或跳空後風報比不足 → 取消進場", () => {
  const a = run(flat(40, { 11: { o: 94, h: 95, l: 93, c: 94 } }), 10, { stop: 95, target1: 110, rr: 2 });
  assert.equal(a.trades.length, 0); assert.equal(a.metrics.canceled, 1);
  const b = run(flat(40, { 11: { o: 106, h: 107, l: 105, c: 106 } }), 10, { stop: 95, target1: 110, rr: 2 }, { minRR: 2 });
  assert.equal(b.trades.length, 0); assert.match(b.stats.cancelLog[0].reason, /風報比/);
});
test("最大回撤用逐日盯市淨值：持倉中的浮虧也要算進去", () => {
  const over = {}; for (let i = 12; i < 20; i++) over[i] = { o: 80, h: 81, l: 79, c: 80 }; over[20] = { o: 80, h: 131, l: 80, c: 130 };
  const r = run(flat(40, over), 10, { stop: null, target1: 120, rr: 2 });
  assert.ok(r.trades[0].net > 0, "平倉是獲利"); assert.ok(r.metrics.maxDD >= (101 - 80) * 10 - 1, `MDD ${r.metrics.maxDD}`);
});
test("轉倉：跨月持倉計入轉倉成本；損益點數用連續序列，顯示價格換回原始合約價", () => {
  const over = {}; for (let i = 15; i < 40; i++) over[i] = { contract: "202402", adj: 0 }; for (let i = 0; i < 15; i++) over[i] = { contract: "202401", adj: 5 };
  const bars = flat(40, over).map(b => ({ ...b }));
  const r = run(bars, 10, { stop: 90, target1: null, rr: 2 }, { exits: { ...base.exits, target: 0, maxHold: 10 } });
  const t = r.trades[0]; assert.equal(t.rolls, 1); assert.equal(t.entryPrice, 101 - 5);
  const rollCost = 2 * 20 + 0.00002 * 10 * ((100 - 5) + 100) + 2 * 1 * 10; assert.ok(Math.abs(t.cost - Math.round(2 * 20 + 0.00002 * 10 * (96 + 99) + rollCost)) <= 1, `${t.cost}`);
});
test("ATR 移動停損只往上調；最大持倉天數出場於隔日開盤", () => {
  const over = {}; for (let i = 11; i < 40; i++) over[i] = { o: 100 + (i - 11) * 2, h: 101 + (i - 11) * 2, l: 99 + (i - 11) * 2, c: 100 + (i - 11) * 2 };
  over[25] = { o: 128, h: 129, l: 110, c: 112 };
  const r = run(flat(40, over), 10, { stop: 90, target1: null, rr: 2 }, { exits: { ...base.exits, target: 0, trailATR: 1 } });
  assert.equal(r.trades[0].reason, "觸及移動停損"); assert.ok(r.trades[0].exitPrice > 90);
  const m = run(flat(40), 10, { stop: 90, target1: null, rr: 2 }, { exits: { ...base.exits, target: 0, maxHold: 5 } });
  assert.equal(m.trades[0].holdDays, 6); assert.match(m.trades[0].reason, /持倉滿 5/);
});
test("保證金與單筆風險上限：不足 1 口時不進場並計數", () => {
  const r = run(flat(40), 10, { stop: 50, target1: 200, rr: 2 }, { riskPct: 0.3 });   // 風險 51 點×10 = 510 元 > 資金 0.3%（300 元）
  assert.equal(r.trades.length, 0); assert.equal(r.metrics.marginFail, 1);
  const m = run(flat(40), 10, { stop: 95, target1: 200, rr: 2 }, { marginPerLot: 200000 });
  assert.equal(m.metrics.marginFail, 1);
});
test("歷史資料不足：回傳錯誤而非空績效", () => {
  const ctx = E.prepare(flat(15), E.clone(E.DEFAULTS));
  assert.ok(BT.simulate(ctx, Array(15).fill(null), Array(15).fill(0), { ...base, from: 5, to: 14 }).error);
});
test("績效指標公式：Profit Factor、期望值、連續虧損", () => {
  const tr = [100, -50, -30, 200, -20].map((net, k) => ({ net, points: net / 10, holdDays: 2, cost: 10 }));
  const eq = [{ d: "2024-01-01", eq: 1000, inPos: false }, { d: "2025-01-01", eq: 1200, inPos: true }];
  const m = BT.metrics(1000, tr, eq, { canceled: 0, marginFail: 0 });
  assert.equal(m.profitFactor, Math.round(300 / 100 * 100) / 100); assert.equal(m.winRate, 40);
  assert.equal(m.expectancy, Math.round(0.4 * 150 - 0.6 * (100 / 3))); assert.equal(m.maxConsecLosses, 2);
});
test("完整流程：評分策略回測（≥進場門檻隔日進場、<出場門檻隔日出場、ATR 停損）；不使用未來資料", () => {
  const bars = walk2(700, 1), s = E.clone(E.DEFAULTS);
  const ctx = E.prepare(bars, s), ser = BT.series(E, ctx), SS = s.scoreStrategy;
  const cfg = { capital: 300000, lots: 1, riskPct: 100, mult: 10, marginPerLot: 17000, commission: 20, taxRate: 0.00002, slip: 1, from: 330, mode: "score", scoreEntry: SS.entry, scoreExitThr: SS.exit, scoreStopATR: SS.stopATR, exits: { maxHold: 0 } };
  const r = BT.simulate(ctx, null, ser.SC, cfg);
  assert.ok(r.trades.length > 0);
  for (const t of r.trades) { assert.ok(t.entryDate > t.signalDate); const si = bars.findIndex(b => b.d === t.signalDate); assert.ok(ser.SC[si] >= SS.entry);
    assert.ok(t.stop0 != null && t.stop0 < t.entryPrice); assert.ok(/出場門檻|停損|回測結束/.test(t.reason), t.reason); }
  const ns = BT.simulate(ctx, null, ser.SC, { ...cfg, scoreStopATR: 0 }); assert.ok(ns.trades.every(t => t.stop0 == null));
  // 改動未來資料不影響更早的交易
  const cut = 550, bars2 = bars.map((b, i) => (i > cut ? { ...b, c: b.c * 1.2, h: b.h * 1.2, l: b.l * 1.2, o: b.o * 1.2 } : b));
  const ctx2 = E.prepare(bars2, s), ser2 = BT.series(E, ctx2), r2 = BT.simulate(ctx2, null, ser2.SC, cfg);
  const early = x => x.trades.filter(t => t.exitDate <= bars[cut].d).map(t => [t.entryDate, t.exitDate, t.net]);
  assert.deepEqual(early(r2), early(r));
  const bh = BT.simulate(ctx, null, ser.SC, { ...cfg, mode: "buyhold" });
  assert.equal(bh.trades.length, 1); assert.equal(bh.trades[0].reason, "回測結束平倉");
});
test("評分有效性：各區間樣本數加總＝全部；報酬計算", () => {
  const bars = walk(600, 7), ctx = E.prepare(bars, E.clone(E.DEFAULTS)), ser = BT.series(E, ctx);
  const p = BT.scorePerformance(ctx, ser.SC, { from: 300 });
  const sum = p.rows.filter(r => ["strongBear", "bear", "neutral", "bull", "strongBull"].includes(r.group)).reduce((a, r) => a + r.samples, 0);
  assert.equal(sum, p.rows.find(r => r.group === "all").samples);
  assert.match(p.note, /重疊/);
});
test("樣本外切分與 Walk-forward 視窗：依時間順序、不重疊、測試段在訓練段之後", () => {
  const sp = BT.split(100, 1099); assert.deepEqual(sp.train, [100, 799]); assert.deepEqual(sp.test, [800, 1099]);
  const bars = walk(1300, 2), w = BT.wfWindows(bars, 300, 1299, 24, 6);
  assert.ok(w.length >= 2); for (const x of w) { assert.ok(x.train[1] < x.test[0]); assert.ok(x.train[0] < x.train[1]); }
  for (let k = 1; k < w.length; k++) assert.ok(w[k].test[0] > w[k - 1].test[0]);
  assert.throws(() => BT.grid("a", [1, 2, 3, 4, 5, 6], "b", [1, 2, 3, 4, 5, 6]), /上限/);
  assert.equal(BT.grid("a", [1, 2], "b", [3, 4, 5]).length, 6);
  assert.equal(BT.objective({ trades: 3, netPnL: 100, maxDD: 10 }), -Infinity);
});
