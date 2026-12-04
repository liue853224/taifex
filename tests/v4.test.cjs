// v4.0 驗收情境：缺資料、極端波動、高分低風報比、低分快速轉強、多頭動能衰退、空頭反彈、假突破／假跌破、盤中未完成 K、轉倉、參數邊界、回測與決策一致、無前視
const test = require("node:test"), assert = require("node:assert/strict");
const E = require("../engine.js"), BT = require("../backtest.js"), V = require("../eval4.js"), RS = require("../research.js");
const { walk2 } = require("./phase2.test.cjs");
const S0 = () => { const s = E.clone(E.DEFAULTS); s.volume.source = "futures"; return s; };

test("P0 缺資料：只因正規化放大而跨過門檻 → 擋下；重要因子缺失 → 擋下", () => {
  const base = { score: 25, entry: 20, coverage: 85, minCoverage: 80 };
  assert.equal(BT.entryEligibility({ ...base, rawScore: 21.25 }).ok, true);
  const a = BT.entryEligibility({ ...base, rawScore: 18 }); assert.equal(a.ok, false); assert.ok(a.blocks.some(b => /跨過門檻/.test(b)));
  const b = BT.entryEligibility({ ...base, rawScore: 25, keyMissing: ["structure"] }); assert.equal(b.ok, false); assert.ok(b.blocks.some(x => /重要因子/.test(x)));
  // factorsAt 回傳原始分數與缺失清單（量價缺資料）
  const bars = walk2(500, 3), s = E.clone(E.DEFAULTS);   // spot 模式、沒有成交金額 → 量價缺
  const fa = E.factorsAt(E.prepare(bars, s), 480, { tc: 480 });
  assert.ok(fa.missing.includes("volume")); assert.ok(fa.coverage < 100);
  if (fa.score !== 0) assert.ok(Math.abs(fa.rawScore) < Math.abs(fa.score), "原始分數不放大");
});

test("MACD 候選規則：動能衰退給 0（不等於轉空）、零軸位置與柱體方向分開", () => {
  const mk = (dif, dea) => ({ s: { macd: { slow: 3, sig: 1, fadeBars: 3 } }, dif, dea, osc: dif.map((d, i) => d - dea[i]) });
  const n = 12, up = Array.from({ length: n }, (_, i) => i + 1);
  assert.equal(V.macdCand(mk(up.map(v => 10 + v * 2), up.map(v => 10 + v)), n - 1).score, 1, "零軸上正柱擴大");
  const os = [6, 6, 6, 6, 6, 6, 6, 6, 5, 4, 3, 2], shrink = mk(os.map(o => 10 + o), os.map(() => 10)), r = V.macdCand(shrink, n - 1);
  assert.equal(r.score, 0, "正柱連續縮小 → 0"); assert.match(r.why, /不等於轉空/);
  const neg = mk(up.map(v => -10 - v * 2), up.map(v => -10 - v)); assert.equal(V.macdCand(neg, n - 1).score, -1);
  const gc = mk([...Array(n - 1).fill(-5), -3], [...Array(n - 1).fill(-4), -4]); assert.equal(V.macdCand(gc, n - 1).score, 0.5, "零軸下黃金交叉");
});

test("週線候選：週中只用上一個已完成週（無前視）", () => {
  const bars = walk2(400, 5), s = S0(), ctx = E.prepare(bars, s);
  const wed = bars.findIndex((b, i) => i > 300 && new Date(b.d + "T00:00:00Z").getUTCDay() === 3);
  const w = V.weeklyCompleted(ctx, wed), k = ctx.wIdx[wed];
  assert.equal(w.week, ctx.wk[k - 1].w, "週三使用上一週");
  const fri = bars.findIndex((b, i) => i > wed && new Date(b.d + "T00:00:00Z").getUTCDay() === 5);
  assert.equal(V.weeklyCompleted(ctx, fri).week, ctx.wk[ctx.wIdx[fri]].w, "週五收盤後本週算完成");
});

test("生命週期：低分快速轉強＝負分改善；多頭動能衰退；單日變化不算", () => {
  const s = S0();
  assert.equal(V.lifecycle([-60, -55, -50, -40, -30, -20, -10], 6, s).stage, "負分改善");
  assert.equal(V.lifecycle([-10, -5, 0, 3, 6, 10, 15], 6, s).stage, "初步轉強");
  assert.equal(V.lifecycle([55, 58, 60, 55, 50, 45, 40], 6, s).stage, "動能衰退");
  assert.notEqual(V.lifecycle([40, 40, 40, 40, 40, 40, 20], 6, s).stage, "動能衰退", "單日下降不算（需連續 2 日以上惡化）");
  assert.equal(V.lifecycle([40, 40, 50, 45, 30, 15, 5], 6, s).stage, "轉弱確認");
  const L = V.lifecycle([-5, -2, 3], 2, s); assert.equal(L.negToPos, true);
});

test("市場狀態：空頭反彈／跌深反彈、遲滯確認避免單日切換", () => {
  const bars = walk2(700, 11), s = S0(), ctx = E.prepare(bars, s), ser = BT.series(E, ctx);
  const R = V.regimeSeries(ctx, ser.SC, 0, ctx.last, s);
  let flips = 0; for (let i = 2; i <= ctx.last; i++) if (R[i] && R[i - 1] && R[i - 2] && R[i].state !== R[i - 1].state && R[i - 1].state !== R[i - 2].state) flips++;
  assert.equal(flips, 0, "連續兩天切換狀態不應發生（確認 3 天）");
  // 人工 TS：深度負分後 5 日回升 ≥ 20
  const TS = ser.SC.slice(); const i = ctx.last; for (let k = 0; k <= 25; k++) TS[i - k] = -70; TS[i] = -45;
  const raw = V.regimeRaw(ctx, TS, i, s); assert.ok(["跌深反彈", "空頭衰退"].includes(raw.state), raw.state);
  const st = new Set(R.filter(Boolean).map(r => r.state)); assert.ok(st.size >= 3);
});

test("進場品質：高分但低風報比 → 不給買進；缺停損 → 無法完整評估、不給正式買進", () => {
  const s = S0();
  const Q = { score: 80, complete: true, missing: [], rrMethod: "target", rr: 0.8, flags: {}, resistance: { price: 100 }, stopATR: 1, type: "回測" };
  const d = V.decideFlat({ ts: 70, quality: Q, regime: { state: "多頭延續", dir: 1 }, life: { stage: "趨勢延續" }, blocks: [] }, s);
  assert.notEqual(d.signal, "買進"); assert.equal(d.signal, "等待回測");
  const d2 = V.decideFlat({ ts: 70, quality: { ...Q, rr: 3 }, regime: { state: "多頭延續" }, life: {}, blocks: [] }, s); assert.equal(d2.signal, "買進"); assert.ok(d2.reasons.length <= 3);
  const d3 = V.decideFlat({ ts: 70, quality: { ...Q, rr: null, rrMethod: null, complete: false, missing: ["有效停損位置"] }, regime: { state: "多頭延續" }, life: {}, blocks: [] }, s);
  assert.equal(d3.signal, "觀望"); assert.equal(d3.formal, false);
  const d4 = V.decideFlat({ ts: 70, quality: { ...Q, rr: 3 }, regime: { state: "多頭衰退" }, life: {}, blocks: [] }, s); assert.notEqual(d4.signal, "買進", "多頭衰退不追");
  const d5 = V.decideFlat({ ts: 70, quality: { ...Q, rr: 3 }, regime: { state: "多頭延續" }, life: {}, blocks: ["資料過期"] }, s); assert.equal(d5.signal, "觀望");
  const d6 = V.decideFlat({ ts: -30, quality: Q, regime: { state: "跌深反彈", dir: 0 }, life: { stage: "負分改善" }, blocks: [] }, s); assert.equal(d6.signal, "等待反轉");
  // 實際 quality()：做多與做空對稱，分數在 0～100
  const bars = walk2(600, 9), ctx = E.prepare(bars, s), ser = BT.series(E, ctx);
  for (const i of [300, 400, 500, ctx.last]) for (const side of [1, -1]) { const q = V.quality(ctx, i, ser.SC, side, s); if (q.score != null) assert.ok(q.score >= 0 && q.score <= 100); if (q.stop == null) assert.ok(q.missing.includes("有效停損位置")); }
});

test("持倉決策獨立：品質下降不等於出場；停損／出場訊號／結構失效才出場", () => {
  const s = S0(), base = { ts: 40, regime: { state: "多頭延續" }, life: { stage: "趨勢延續" }, quality: { score: 10, bias20Pct: 50 } };
  assert.equal(V.decideHold(base, s).signal, "持有");
  assert.equal(V.decideHold({ ...base, stopHit: true }, s).signal, "出場");
  assert.equal(V.decideHold({ ...base, structureFail: "收盤跌破前低" }, s).signal, "出場");
  assert.equal(V.decideHold({ ...base, regime: { state: "多頭衰退" } }, s).signal, "轉弱警示");   // v4.2：減碼規則未定義，只顯示警示
  assert.equal(V.decideHold({ ...base, unreliable: true }, s).uncertain, true);
});

test("極端波動：ATR 百分位高 → 市場風險高；風險與資料可信度分開", () => {
  const bars = walk2(500, 4); for (let k = 480; k < 500; k++) { const b = bars[k]; b.h = b.c * 1.08; b.l = b.c * 0.92; }
  const s = S0(), ctx = E.prepare(bars, s), ser = BT.series(E, ctx), q = V.quality(ctx, 499, ser.SC, 1, s);
  const r = V.marketRisk(ctx, 499, q, s); assert.equal(r.level, "高");
  const rel = V.reliability({ complete: true, dataState: "ok", quoteSource: "Yahoo 股市", coverage: 100, minCoverage: 80, keyMissing: [] }); assert.equal(rel.level, "可信");
  const unk = V.reliability({ coverage: 100, minCoverage: 80, keyMissing: [] }); assert.equal(unk.level, "未完全確認", "完整性、更新狀態、來源未提供時不能當成可信"); assert.ok(unk.unknown.includes("資料完整性"));
  assert.match(r.label, /已評估 \d／6 項/); assert.ok(r.missing.includes("外部與事件"));
  assert.equal(V.reliability({ complete: true, coverage: 100, stale: true }).level, "不可用");
  assert.equal(r.items.find(x => x.name === "外部與事件").lvl, null, "沒有可靠資料來源 → N/A");
});

test("假突破／假跌破辨識", () => {
  const bars = walk2(400, 6), s = S0(); const ctx0 = E.prepare(bars, s), i = 380, R = V.levelsFor(ctx0, i - 3, ctx0.C[i - 3]).R;
  if (!R) return;   // 這組資料沒有可用壓力則略過
  const lvl = R.p; bars[i - 2].c = lvl * 1.01; bars[i - 2].h = lvl * 1.012; bars[i - 1].c = lvl * 0.995; bars[i].c = lvl * 0.99; bars[i].h = Math.max(bars[i].h, bars[i].c); bars[i].l = Math.min(bars[i].l, bars[i].c);
  const ctx = E.prepare(bars, s), vp = V.volumePatterns(ctx, i);
  assert.ok(vp.items.some(x => /假突破/.test(x)), JSON.stringify(vp.items));
});

test("盤中未完成 K：v4 以即時評分判斷並標示；轉倉：資料可信度顯示轉倉後天數", () => {
  const bars = walk2(500, 7); bars.forEach((b, i) => { b.contract = i < 498 ? "202611" : "202612"; });
  const s = S0(), last = bars.at(-1).d, nd = E.nextTradingDays(last, 1)[0], now = Date.parse(nd + "T10:00:00+08:00"); s.scoreStrategy.useLive = true;
  const q = { price: bars.at(-1).c * 1.01, open: bars.at(-1).c, high: bars.at(-1).c * 1.012, low: bars.at(-1).c * 0.998, ref: bars.at(-1).c, volume: 50000, date: nd.replace(/-/g, ""), time: "100000", contract: "202612" };   // v4.3.1：已核對報價才用盤中判斷
  const R = E.analyze({ bars, quote: q, session: "day", settings: s, now, ohlc: true, historyComplete: true });
  assert.ok(!R.v4.error, R.v4.error); assert.equal(R.v4.basis, "live");
  assert.ok(R.v4.reliability.items.some(x => x.name === "日 K" && /未收盤/.test(x.v)));
  assert.ok(R.v4.reliability.items.some(x => x.name === "轉倉" && /轉倉後第/.test(x.v)));
});

test("參數邊界：超出上下限、權重總和 0、門檻順序錯誤都被拒絕", () => {
  const s = S0(); assert.deepEqual(E.validate(s), []);
  const bad = (f, re) => { const x = E.clone(s); f(x); assert.ok(E.validate(x).some(e => re.test(e)), re); };
  bad(x => { x.v4.quality.buy = 150; }, /可買進門檻/);
  bad(x => { x.v4.quality.wRR = 0; x.v4.quality.wHeat = 0; x.v4.quality.wSup = 0; x.v4.quality.wMom = 0; }, /權重總和/);
  bad(x => { x.v4.quality.wait = 70; }, /分級門檻/);
  bad(x => { x.v4.trendModel = "v9"; }, /趨勢評分模型/);
  bad(x => { x.v4.regime.confirm = 0; }, /確認天數/);
  bad(x => { x.risk.maxLossNT = -1; }, /最大虧損/);
});

test("回測與即時決策一致：同一天收盤，series4 的決策＝analyze 的 v4 決策", () => {
  const bars = walk2(620, 8), s = S0(), ctx = E.prepare(bars, s), ser = BT.series(E, ctx), X = V.series4(ctx, ser, s);
  let checked = 0;
  for (const i of [560, 580, 600, 619]) {
    const b = bars.slice(0, i + 1), now = Date.parse(bars[i].d + "T20:00:00+08:00");
    const R = E.analyze({ bars: b, settings: { ...s, scoreStrategy: { ...s.scoreStrategy, useLive: false } }, ohlc: true, now, historyComplete: true });
    if (R.v4.error || !R.v4.decision) continue;
    assert.equal(R.v4.trend.score, X.TS[i]); assert.equal(R.v4.quality.score, X.Q[i]);
    if (R.v4.reliability.level === "可信") { assert.equal(R.v4.decision.signal, X.D[i], `${bars[i].d}`); checked++; }
  }
  assert.ok(checked >= 2);
  // GATE 回測只在 decideFlat＝買進 的隔日進場
  const r = BT.simulate(ctx, null, X.TS, { capital: 1e9, lots: 1, riskPct: 0, mult: 10, commission: 0, taxRate: 0, slip: 0, minRR: 0, mode: "score", scoreEntry: 20, scoreExitThr: 10, scoreStopATR: 0, exits: {}, from: 100, to: ctx.last, GATE: X.GATE, COV: X.COV, RAW: X.RAW, KEY: X.KEY });
  for (const t of r.trades) assert.equal(X.D[bars.findIndex(b => b.d === t.signalDate)], "買進");
});

test("無前視：截斷未來資料後，過去的趨勢分數、市場狀態、品質、決策不變", () => {
  const bars = walk2(620, 12), s = S0();
  const full = (() => { const c = E.prepare(bars, s), r = BT.series(E, c); return V.series4(c, r, s); })();
  const cut = 560, part = (() => { const b = bars.slice(0, cut + 1), c = E.prepare(b, s), r = BT.series(E, c); return V.series4(c, r, s); })();
  let diff = 0; for (let i = 300; i <= cut; i++) if (full.TS[i] !== part.TS[i] || full.Q[i] !== part.Q[i] || full.D[i] !== part.D[i] || (full.REG[i] && full.REG[i].state) !== (part.REG[i] && part.REG[i].state)) diff++;
  assert.equal(diff, 0);
});

test("統計工具：相關係數、分數區間報酬、消融、基準、MFE／MAE 可執行且樣本不足有標記", () => {
  assert.equal(RS.pearson([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [2, 4, 6, 8, 10, 12, 14, 16, 18, 20]).r, 1);
  assert.equal(RS.spearman([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [1, 4, 9, 16, 25, 36, 49, 64, 81, 100]).r, 1);
  const bars = walk2(620, 8), s = S0(), ctx = E.prepare(bars, s), ser = BT.series(E, ctx), X = V.series4(ctx, ser, s), idx = []; for (let i = 300; i <= ctx.last; i++) idx.push(i);
  const cfg = { capital: 3e5, lots: 1, riskPct: 0, mult: 10, commission: 20, taxRate: 0.00002, slip: 1, minRR: 0, mode: "score", scoreEntry: 20, scoreExitThr: 10, scoreStopATR: 2, exits: {}, from: 300, to: ctx.last, minCoverage: 80 };
  const cm = RS.corrMatrix(ser.FS, Object.keys(s.weights), idx); assert.equal(cm.pearson.length, 8); assert.equal(cm.pearson[0][0], 1);
  const fw = RS.forwardStats(ctx, X.TS, idx); assert.equal(fw.buckets.length, 5); assert.ok(fw.buckets.some(b => b.h.some(c => c.lowN)));
  const ab = RS.ablation(BT, ctx, ser, cfg); assert.equal(ab.rows.length, 8);
  const bm = RS.benchmarks(BT, ctx, ser, X, cfg); assert.ok(bm.length >= 5 && bm.every(b => b.error || b.net != null));
  const ex = RS.excursions(ctx, bm[3].trades, X.REG); assert.equal(ex.n, bm[3].trades.length);
  assert.equal(RS.costStress(BT, ctx, ser.SC, cfg, { COV: ser.COV }).length, 5);
});

test("敏感度穩健度：訓練與樣本外都賺且相鄰相近＝穩健；相鄰差很多＝孤峰", () => {
  const m = (tr, te) => ({ tr: { netPnL: tr }, te: { netPnL: te } });
  const rows = [m(10, 40), m(10, 50), m(10, 45), m(10, 2), m(10, 100), m(10, 1), m(-5, 30)];
  const RB = BT.robustness(rows, k => [rows[k - 1], rows[k + 1]].filter(Boolean));
  assert.equal(RB[1].label, "穩健"); assert.match(RB[4].label, /孤峰/); assert.match(RB[6].label, /不穩/);
  assert.ok(BT.SENS_PARAMS.some(p => p[0] === "pivot.lookback")); assert.ok(BT.affectsScore("pivot.lookback"));
});

test("春節休市不提示資料缺漏；其他長缺口照常提示", () => {
  const mk = ds => ds.map(d => ({ d }));
  assert.equal(E.gapCheck(mk(["2026-02-11", "2026-02-23"])).length, 0, "2026 春節");
  assert.equal(E.gapCheck(mk(["2024-02-05", "2024-02-15"])).length, 0, "2024 春節");
  assert.equal(E.gapCheck(mk(["2026-05-04", "2026-05-15"])).length, 1, "非春節的 8 個平日缺口要提示");
  assert.equal(E.gapCheck(mk(["2026-01-20", "2026-03-10"])).length, 1, "春節附近但缺太多天仍要提示");
});
