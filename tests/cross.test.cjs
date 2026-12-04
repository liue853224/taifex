// 評分負轉正輔助進場（v3.8）：回測、即時建議與持倉出場規則一致
const test = require("node:test"), assert = require("node:assert/strict");
const E = require("../engine.js"), BT = require("../backtest.js"), P = require("../positions.js");
const { walk2 } = require("./phase2.test.cjs");

const base = { capital: 1e9, lots: 1, riskPct: 0, mult: 10, marginPerLot: 0, commission: 0, taxRate: 0, slip: 0, minRR: 0, mode: "score",
  scoreEntry: 20, scoreExitThr: 10, scoreStopATR: 0, exits: { target: 0, trailATR: 0, maExit: 0, scoreExit: null, structureExit: false, maxHold: 0 } };

test("負轉正觸發條件：前一收盤 < 0、這次 > 0 且未達進場門檻；0 分不算轉正", () => {
  assert.equal(BT.crossTrigger(-5, 5, 20), true);
  assert.equal(BT.crossTrigger(-5, 0, 20), false);
  assert.equal(BT.crossTrigger(0, 5, 20), false);
  assert.equal(BT.crossTrigger(-5, 25, 20), false, "直接到門檻以上算一般進場");
  assert.equal(BT.crossTrigger(null, 5, 20), false);
});

test("回測：負轉正隔日開盤進場；回到出場門檻前用「進場評分 − 容忍」出場；關閉時不進場", () => {
  const bars = walk2(120, 3), ctx = E.prepare(bars, E.clone(E.DEFAULTS));
  const SC = Array(bars.length).fill(-30);
  SC[50] = -10; SC[51] = 5;            // 51 收盤負轉正 → 52 開盤進場
  SC[52] = 0; SC[53] = -10;            // 未跌破 5−20＝−15，不出場（一般規則 < 10 會出場）
  SC[54] = -16;                        // 跌破 −15 → 55 開盤出場
  const r = BT.simulate(ctx, null, SC, { ...base, scoreCross: true, scoreCrossTol: 20, from: 5, to: 100 });
  assert.equal(r.trades.length, 1); const t = r.trades[0];
  assert.equal(t.rule, "cross"); assert.equal(t.entryDate, bars[52].d); assert.equal(t.exitDate, bars[55].d); assert.match(t.reason, /負轉正/);
  assert.equal(BT.simulate(ctx, null, SC, { ...base, from: 5, to: 100 }).trades.length, 0, "預設關閉");
  // 回到出場門檻後改用一般規則
  const SC2 = SC.slice(); SC2[53] = 12; SC2[54] = 8;
  const r2 = BT.simulate(ctx, null, SC2, { ...base, scoreCross: true, scoreCrossTol: 20, from: 5, to: 100 });
  assert.equal(r2.trades[0].exitDate, bars[55].d); assert.match(r2.trades[0].reason, /低於出場門檻 10/);
  // 評分 ≥ 門檻時仍是一般進場
  const SC3 = Array(bars.length).fill(-30); SC3[50] = -10; SC3[51] = 25; SC3[52] = 5;
  const r3 = BT.simulate(ctx, null, SC3, { ...base, scoreCross: true, from: 5, to: 100 });
  assert.equal(r3.trades[0].rule, "score");
});

test("設定驗證與持倉欄位", () => {
  const s = E.clone(E.DEFAULTS); assert.equal(s.scoreStrategy.cross, false); assert.equal(s.scoreStrategy.crossTol, 20);
  s.scoreStrategy.cross = "yes"; assert.ok(E.validate(s).some(x => /負轉正/.test(x)));
  const pos = { product: "TMF", contract: "202612", side: "long", lots: 1, avg: 20000, openedAt: "2026-11-27T09:00:00+08:00", stop: { method: "none" }, entryRule: "cross", entryScore: 5 };
  const o = P.open(P.empty(), pos); assert.ok(!o.error, o.error); assert.equal(P.toEngine(o.position).entryRule, "cross"); assert.equal(P.toEngine(o.position).entryScore, 5);
  assert.ok(P.open(P.empty(), { ...pos, entryRule: "magic" }).error);
});

test("即時建議：收盤負轉正時（開啟才）提示可考慮買進；持倉依負轉正出場線判斷", () => {
  const bars = walk2(700, 5), s = E.clone(E.DEFAULTS); s.scoreStrategy.useLive = false;
  const ctx = E.prepare(bars, s), pts = E.scoreHistory(ctx, 400).points;
  const k = pts.findIndex((p, j) => j > 0 && pts[j - 1].score < 0 && p.score > 0 && p.score < 9.9 && p.coverage >= s.minCoverage && p.i === pts[j - 1].i + 1);
  assert.ok(k > 0, "測試資料裡要有負轉正日"); const i = pts[k].i, b = bars.slice(0, i + 1), now = Date.parse(bars[i].d + "T20:00:00+08:00");
  const off = E.analyze({ bars: b, settings: s, ohlc: true, now });
  assert.notEqual(off.advice.action, "long");
  s.scoreStrategy.cross = true;
  const on = E.analyze({ bars: b, settings: s, ohlc: true, now });
  assert.equal(on.advice.action, "long"); assert.equal(on.advice.rule, "cross"); assert.equal(on.scoreStrategy.crossNow, true);
  // 持倉：用負轉正進場、還沒回到出場門檻、評分在出場線之上 → 不出場（一般規則在 < 10 會出場）
  const pos = { side: "long", avg: b[i].c, lots: 1, date: b[i].d, stopInitial: b[i].c - 500, entryRule: "cross", entryScore: pts[k].score };
  const h = E.analyze({ bars: b, settings: s, ohlc: true, now, position: pos });
  assert.equal(h.scoreStrategy.crossPosition.reached, false); assert.ok(!h.advice.conditions.some(c => c.key === "exitSignal"));
  // 容忍 0、進場評分 9.9（仍低於出場門檻 10）：出場線 9.9 高於現在評分 → 負轉正出場訊號
  const s0 = E.clone(s); s0.scoreStrategy.crossTol = 0;
  const h2 = E.analyze({ bars: b, settings: s0, ohlc: true, now, position: { ...pos, entryScore: 9.9 } });
  assert.ok(h2.advice.conditions.some(c => c.key === "exitSignal" && /負轉正/.test(c.why)));
  // 缺進場評分 → 提示並改用一般規則
  const h3 = E.analyze({ bars: b, settings: s, ohlc: true, now, position: { ...pos, entryScore: null } });
  assert.ok(h3.advice.conditions.some(c => c.key === "crossInfo"));
});

test("評分快速回升提醒：與歷史收盤評分一致，只提醒不改建議", () => {
  const bars = walk2(700, 5), s = E.clone(E.DEFAULTS); s.scoreStrategy.useLive = false;
  const ctx = E.prepare(bars, s), pts = E.scoreHistory(ctx, 400).points;
  const k = pts.findIndex((p, j) => j >= 3 && p.score != null && pts[j - 3].score != null && p.i === pts[j - 3].i + 3 && p.score - pts[j - 3].score >= 15 && p.score < 20);
  assert.ok(k > 0, "測試資料裡要有快速回升日"); s.scoreStrategy.jumpRise = Math.floor(pts[k].score - pts[k - 3].score); const i = pts[k].i, b = bars.slice(0, i + 1), now = Date.parse(bars[i].d + "T20:00:00+08:00");
  const R = E.analyze({ bars: b, settings: s, ohlc: true, now }), j = R.scoreStrategy.jump;
  assert.equal(j.hit, true); assert.equal(j.days, 3); assert.ok(Math.abs(j.delta - (pts[k].score - pts[k - 3].score)) < 0.02);
  s.scoreStrategy.jumpAlert = false;
  const R2 = E.analyze({ bars: b, settings: s, ohlc: true, now });
  assert.equal(R2.scoreStrategy.jump.hit, false); assert.equal(R2.advice.action, R.advice.action); assert.equal(R2.advice.label, R.advice.label);
});

test("斜率連續分數：預設關閉；開啟後分數落在 ±1 且非五級", () => {
  assert.equal(E.DEFAULTS.deduction.slopeContinuous, false);
  const bars = walk2(500, 7), s = E.clone(E.DEFAULTS); s.deduction.slopeContinuous = true;
  assert.deepEqual(E.validate(s), []);
  const pts = E.scoreHistory(E.prepare(bars, s), 300).points, s0 = E.scoreHistory(E.prepare(bars, E.clone(E.DEFAULTS)), 300).points;
  assert.equal(pts.length, s0.length);
  const R = E.analyze({ bars, settings: s, ohlc: true, now: Date.parse(bars.at(-1).d + "T20:00:00+08:00") }), f = R.factors.find(x => x.key === "slope");
  assert.ok(f.score >= -1 && f.score <= 1); assert.ok(/連續分數/.test(f.reason));
  const bad = E.clone(E.DEFAULTS); bad.deduction.slopeContinuous = "yes"; assert.ok(E.validate(bad).join("").includes("斜率連續分數"));
  assert.ok(pts.some((p, k) => p.score !== s0[k].score), "開啟後歷史評分應該不同");
});
