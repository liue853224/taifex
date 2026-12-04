// v4.1 一致性修正：交易計畫共用、口數約束、模型切換、空單、回測與即時一致、停損檢查、不自動改寫持倉
const test = require("node:test"), assert = require("node:assert/strict");
const E = require("../engine.js"), BT = require("../backtest.js"), V = require("../eval4.js");
const { walk2 } = require("./phase2.test.cjs");
const S0 = () => { const s = E.clone(E.DEFAULTS); s.volume.source = "futures"; s.scoreStrategy.useLive = false; return s; };
const AT = (bars, s, extra = {}) => E.analyze({ bars, settings: s, ohlc: true, historyComplete: true, now: Date.parse(bars.at(-1).d + "T20:00:00+08:00"), ...extra });
// 找出評分門檻會給「買進」的一天（合成資料）
const BARS = walk2(700, 21);
const findLong = (s, pred = R => R.advice.action === "long") => { for (let i = BARS.length - 1; i > 450; i -= 3) { const b = BARS.slice(0, i + 1), R = AT(b, s); if (pred(R)) return { b, R }; } return null; };
const LONG = findLong(S0());

test("1. 允許口數為 0 時不能正式買進（兩種決策模型都一樣）", () => {
  assert.ok(LONG, "測試資料要有買進日"); assert.equal(LONG.R.plan.signal, "買進"); assert.equal(LONG.R.plan.lotsText, "未設定");
  const s = S0(); s.risk.maxLossNT = 1; const R = AT(LONG.b, s);
  assert.equal(R.plan.allowedLots, 0); assert.notEqual(R.plan.signal, "買進"); assert.equal(R.plan.formal, false); assert.notEqual(R.advice.action, "long");
  assert.match(R.plan.blocks[0], /不足以交易 1 口/); assert.notEqual(R.v4.decision.signal, "買進");
  // 每口風險用設定的成本，不是固定 40 元
  const s2 = S0(); s2.costs.commission = 100; s2.costs.slipPts = 3; const R2 = AT(LONG.b, s2);
  assert.ok(R2.plan.perLotNT > LONG.R.plan.perLotNT);
  const exp = BT.perLotRisk({ entry: R2.plan.entryRef, stop: R2.plan.stop.price, mult: 200, slip: 3, commission: 100, taxRate: s2.costs.taxRate });
  assert.ok(Math.abs(R2.plan.perLotNT - exp) <= 1, `${R2.plan.perLotNT} vs ${exp}`);
  // 預算足夠時照常買進
  const s3 = S0(); s3.risk.maxLossNT = 1e9; assert.equal(AT(LONG.b, s3).plan.signal, "買進");
});

test("2. 模型切換：決策分數、資格、交易計畫都用選定模型", () => {
  const s = S0(); s.v4.trendModel = "v4c";
  let mism = null;
  for (let i = BARS.length - 1; i > 450; i -= 2) { const b = BARS.slice(0, i + 1), R3 = AT(b, S0()), R4 = AT(b, s);
    assert.equal(R4.scoreStrategy.decisionScore, R4.v4.trend.score, "決策分數＝候選模型分數"); assert.equal(R4.plan.models.trend, "v4c");
    if (R3.advice.action === "long" && R4.scoreStrategy.decisionScore < s.scoreStrategy.entry) { mism = R4; break; } }
  if (mism) assert.notEqual(mism.advice.action, "long", "原模型 ≥ 門檻、候選模型 < 門檻時不能買進");
});

test("3. 持有空單時不被當成空手，也不給買進或減碼的矛盾建議", () => {
  const b = LONG.b, P = b.at(-1).c;
  const R = AT(b, S0(), { position: { side: "short", avg: P + 50, lots: 1, date: b.at(-5).d, stopCurrent: P + 1e6 } });
  assert.equal(R.plan.position, "short"); assert.equal(R.plan.signal, "空單持倉"); assert.equal(R.advice.action, "short");
  assert.equal(R.v4.decision.holding, true); assert.equal(R.result, undefined); assert.equal(R.position.action, R.advice.label); assert.notEqual(R.position.action, "減碼");
});

test("4. 建議、採用停損、風報比與口數來自同一份交易計畫", () => {
  const R = LONG.R, P = R.plan, s = S0();
  const chosen = P.stop.alternatives.find(a => a.chosen); assert.equal(chosen.key, "atr"); assert.equal(chosen.price, P.stop.price);
  assert.match(R.advice.why, new RegExp(String(P.stop.price))); assert.equal(P.rrGate, false); assert.match(P.rrNote, /不以風報比/);
  if (P.rr != null) assert.equal(P.rr, Math.round((P.target - P.entryRef) / (P.entryRef - P.stop.price) * 100) / 100);
  const s4 = S0(); s4.v4.decisionModel = "v4"; const R4 = AT(LONG.b, s4);
  assert.equal(R4.plan.stop.method, "tech"); assert.equal(R4.plan.stop.price, R4.v4.quality.stop); assert.equal(R4.plan.signal, R4.v4.decision.signal); assert.equal(R4.plan.rrGate, true);
  assert.ok(R.plan.pending.some(x => /未設定單筆最大虧損/.test(x))); assert.ok(R.plan.pending.some(x => /不是保證的最大虧損/.test(x)));
});

test("5. 缺資料、過期資料與未驗證來源都擋下正式買進", () => {
  const b = LONG.b, last = b.at(-1).d;
  const stale = AT(b, S0(), { now: Date.parse(E.addDays(last, 9) + "T10:00:00+08:00"), quote: { price: b.at(-1).c, date: last.replace(/-/g, ""), time: "133000", ref: b.at(-1).c } });
  assert.notEqual(stale.plan.signal, "買進");
  const s = S0(); s.trustYahoo = false; s.scoreStrategy.useLive = true; const nd = E.nextTradingDays(last, 1)[0];
  const y = AT(b, s, { now: Date.parse(nd + "T10:00:00+08:00"), session: "day", quote: { price: b.at(-1).c * 1.01, open: b.at(-1).c, high: b.at(-1).c * 1.02, low: b.at(-1).c * 0.99, ref: b.at(-1).c, date: nd.replace(/-/g, ""), time: "100000", fallback: true, yahoo: true } });
  // v4.3.1：未設定為可用的 Yahoo 報價不作盤中正式判斷；已完成的收盤訊號獨立保留（不被盤中報價覆蓋）
  assert.equal(y.plan.basis, "close"); assert.equal(y.scoreStrategy.decisionScore, y.scoreStrategy.closeScore);
  assert.ok(y.quality.liveProvisional == null || y.quality.liveProvisional.score != null);
  const rel = V.reliability({ coverage: 100, minCoverage: 80, keyMissing: [] }); assert.notEqual(rel.level, "可信");
  assert.equal(V.decideFlat({ ts: 50, quality: { missing: ["有效停損位置"], flags: {} }, regime: { state: "多頭延續" }, life: {}, blocks: [] }, S0()).signal, "觀望");
});

test("6. 回測與即時：綜合決策用同一個進場閘門、技術停損、結構出場；口數上限一致", () => {
  const s = S0(), ctx = E.prepare(BARS, s), ser = BT.series(E, ctx), X = V.series4(ctx, ser, s);
  const base = { capital: 1e9, lots: 1, riskPct: 0, mult: 10, commission: 0, taxRate: 0, slip: 0, minRR: 0, mode: "score", scoreEntry: 20, scoreExitThr: 10, scoreStopATR: 2,
    exits: { target: 0, trailATR: 0, maExit: 0, scoreExit: null, structureExit: false, maxHold: 0 }, from: 300, to: ctx.last, minCoverage: 80, rrMin: s.rr.min };
  const r = BT.simulate(ctx, null, X.TS, require("../research.js").comboCfg(base, X));
  for (const t of r.trades) { const k = BARS.findIndex(b => b.d === t.signalDate); assert.equal(X.D[k], "買進"); assert.equal(t.stop0, Math.round(X.GSTOP[k] * 100) / 100 - 0 || t.stop0); }
  assert.ok(r.trades.every(t => t.rule === "v4"));
  // 單筆最大虧損 1 元 → 回測也不進場
  const z = BT.simulate(ctx, null, ser.SC, { ...base, maxLossNT: 1, COV: ser.COV, RAW: ser.RAW, KEY: ser.KEY });
  assert.equal(z.trades.length, 0); assert.ok(z.stats.cancelLog.some(c => /單筆最大虧損不足/.test(c.reason)));
  // 即時交易計畫與回測用同一個每口風險公式
  assert.equal(typeof BT.perLotRisk, "function"); assert.equal(BT.lotsByLoss(0, 1000), null); assert.equal(BT.lotsByLoss(999, 1000), 0); assert.equal(BT.lotsByLoss(2500, 1000), 2);
});

test("7. 邊界：跳空跌破停損取消進場、僅 1 口、缺停損、沒有目標價", () => {
  const bars = walk2(300, 4), s = S0(), ctx = E.prepare(bars, s), SC = Array(bars.length).fill(-30), GATE = Array(bars.length).fill(false), GSTOP = Array(bars.length).fill(null);
  SC[200] = 50; GATE[200] = true; GSTOP[200] = bars[201].o + 10;   // 隔日開盤已低於停損
  const r = BT.simulate(ctx, null, SC, { capital: 1e9, lots: 1, riskPct: 0, mult: 10, commission: 0, taxRate: 0, slip: 0, minRR: 0, mode: "score", scoreEntry: 20, scoreExitThr: 10, scoreStopATR: 0, exits: {}, from: 50, to: 290, GATE, GSTOP });
  assert.equal(r.trades.length, 0); assert.ok(r.stats.cancelLog.some(c => /跳空低於停損/.test(c.reason)));
  // 缺停損＋有預算 → 擋下
  const s2 = S0(); s2.scoreStrategy.stopATR = 0; s2.risk.maxLossNT = 1e9; const R = AT(LONG.b, s2);
  assert.equal(R.plan.stop.price, null); assert.notEqual(R.plan.signal, "買進"); assert.match(R.plan.blocks[0], /沒有可用的停損/);
  // 剛好 1 口
  const one = Math.round(LONG.R.plan.perLotNT) + 1, s3 = S0(); s3.risk.maxLossNT = one; assert.equal(AT(LONG.b, s3).plan.allowedLots, 1);
  // 沒有目標價 → 風報比為空，不虛構
  if (LONG.R.plan.target == null) assert.equal(LONG.R.plan.rr, null);
});

test("8. 停損檢查：盤中曾跌破後反彈要提示；進場當日無法判斷先後", () => {
  const b = BARS.slice(0, 600).map(x => ({ ...x })), d0 = b[590].d, P = b.at(-1).c;
  b[595].l = P - 5000;   // 進場後某天曾大跌、之後反彈
  const R = AT(b, S0(), { position: { side: "long", avg: P, lots: 1, date: d0, stopCurrent: P - 3000, stopSince: d0 + "T10:00:00+08:00" } });
  assert.ok(R.advice.conditions.some(c => c.key === "stopHit" && /曾越過停損/.test(c.why)));
  const b2 = BARS.slice(0, 600).map(x => ({ ...x })); b2[590].l = P - 5000;
  const R2 = AT(b2, S0(), { position: { side: "long", avg: P, lots: 1, date: b2[590].d, stopCurrent: P - 3000, stopSince: b2[590].d + "T10:00:00+08:00" } });
  assert.ok(R2.advice.conditions.some(c => c.key === "stopUnknown" && /無法判斷/.test(c.why)));
});

test("9. 所有建議都不會改動傳入的持倉資料", () => {
  const pos = { side: "long", avg: LONG.b.at(-1).c, lots: 2, date: LONG.b.at(-10).d, stopCurrent: LONG.b.at(-1).c - 500, contract: null };
  const before = JSON.stringify(pos); AT(LONG.b, S0(), { position: pos }); assert.equal(JSON.stringify(pos), before);
  const sh = { side: "short", avg: 1, lots: 1 }, b2 = JSON.stringify(sh); AT(LONG.b, S0(), { position: sh }); assert.equal(JSON.stringify(sh), b2);
  assert.match(LONG.R.plan.noAutoFill, /不會自動/);
});
