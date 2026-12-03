// 外部審查回歸情境（v3.6）
const test = require("node:test"), assert = require("node:assert/strict");
const E = require("../engine.js"), BT = require("../backtest.js");
const { walk2 } = require("./phase2.test.cjs");

const bars = walk2(700, 5), S = () => E.clone(E.DEFAULTS);
function findEntryDay(s) {   // 收盤評分 ≥ 進場門檻、覆蓋率足夠的某一天
  const ctx = E.prepare(bars, s), pts = E.scoreHistory(ctx, 400).points;
  const p = pts.find(x => x.score >= s.scoreStrategy.entry && x.coverage >= s.minCoverage); assert.ok(p, "測試資料裡要有達標日"); return p.i;
}

test("1. 過期報價且評分達標：不得發出正式進場", () => {
  const s = S(), i = findEntryDay(s), d = E.nextTradingDays(bars[i].d, 1)[0], b = bars.slice(0, i + 1), last = b[i];
  const q = { price: last.c, open: last.c, high: last.c, low: last.c, volume: 1000, date: d.replace(/-/g, ""), time: "090000" };
  const now = Date.parse(d + "T11:00:00+08:00");   // 報價停在 09:00，已過兩小時
  const R = E.analyze({ bars: b, quote: q, quotes: { day: q }, session: "day", now, settings: s, ohlc: true });
  assert.equal(R.meta.stale, true); assert.notEqual(R.advice.action, "long"); assert.ok(R.scoreStrategy.eligibility.blocks.includes("資料過期"));
  // 同一天收盤後、沒有過期 → 依收盤評分可以進場
  const R2 = E.analyze({ bars: b, settings: s, ohlc: true, now: Date.parse(bars[i].d + "T20:00:00+08:00") });
  assert.equal(R2.advice.action, "long");
});

test("1b. 交易時段內報價停在兩天前：狀態未知，不推定為休市，也不發出正式進場", () => {
  const s = S(), i = findEntryDay(s), b = bars.slice(0, i + 1), last = b[i];
  const q = { price: last.c, date: last.d.replace(/-/g, ""), time: "134500", fallback: true };
  const later = E.nextTradingDays(last.d, 3)[2], now = Date.parse(later + "T10:00:00+08:00");
  const R = E.analyze({ bars: b, quote: q, quotes: E.quotesMap({ session: "day", quote: q }), session: "day", now, settings: s, ohlc: true });
  assert.equal(R.meta.dataState === "unknown" || R.meta.stale, true); assert.notEqual(R.advice.action, "long");
});

test("2. 波動變大：既有多單的停損不得被放寬（固定停損用進場 ATR；移動停損只收緊）", () => {
  const s = S(), i = 600, b = bars.slice(0, i + 1), pos = { side: "long", avg: b[580].o, lots: 1, date: b[580].d };
  const R1 = E.analyze({ bars: b, settings: s, ohlc: true, position: pos, now: Date.parse(b[i].d + "T20:00:00+08:00") });
  // 之後 5 天波動放大三倍（高低差擴大），重新計算
  const wild = bars.slice(0, i + 6).map((x, k) => (k > i ? { ...x, h: x.c * 1.04, l: x.c * 0.995 } : x));
  const R2 = E.analyze({ bars: wild, settings: s, ohlc: true, position: pos, now: Date.parse(wild[i + 5].d + "T20:00:00+08:00") });
  assert.ok(R2.indicators.atr > R1.indicators.atr);
  assert.equal(R2.position.stop.initial, R1.position.stop.initial, "固定停損不隨今天的 ATR 改變");
  const s3 = S(); s3.scoreStrategy.trailATR = 2;
  const T1 = E.analyze({ bars: b, settings: s3, ohlc: true, position: pos, now: Date.parse(b[i].d + "T20:00:00+08:00") });
  const T2 = E.analyze({ bars: wild, settings: s3, ohlc: true, position: pos, now: Date.parse(wild[i + 5].d + "T20:00:00+08:00") });
  assert.ok(T2.position.stop.current >= T1.position.stop.current, "移動停損只能收緊");
  assert.equal(BT.trailStop(100, 90, 10, 2), 100); assert.equal(BT.trailStop(100, 130, 10, 2), 110);
});

test("3. 未輸入實際持倉：即使策略假設持倉是多單，也不顯示「續抱」或「出場」", () => {
  const s = S();
  for (let i = 420; i < 700; i += 5) {
    const R = E.analyze({ bars: bars.slice(0, i + 1), settings: s, ohlc: true, now: Date.parse(bars[i].d + "T20:00:00+08:00") });
    assert.ok(!["hold", "exit"].includes(R.advice.action)); assert.ok(!/你的多單/.test(R.advice.label));
  }
});

test("4. 即時建議與回測對同一組資料品質產生一致的進場資格（覆蓋率不足 → 都不進場）", () => {
  const s = S(); s.minCoverage = 101;   // 任何一天覆蓋率都不足
  const i = findEntryDay(S()), R = E.analyze({ bars: bars.slice(0, i + 1), settings: s, ohlc: true, now: Date.parse(bars[i].d + "T20:00:00+08:00") });
  assert.notEqual(R.advice.action, "long"); assert.ok(R.scoreStrategy.eligibility.blocks.some(x => /覆蓋率/.test(x)));
  const ctx = E.prepare(bars, s), ser = BT.series(E, ctx);
  const cfg = { mode: "score", scoreEntry: 20, scoreExitThr: 10, scoreStopATR: 2, COV: ser.COV, minCoverage: 101, from: 330, capital: 300000, lots: 1, riskPct: 0, mult: 10, marginPerLot: 0, exits: { maxHold: 0 } };
  const r = BT.simulate(ctx, null, ser.SC, cfg);
  assert.equal(r.trades.length, 0); assert.ok(r.metrics.ineligible > 0);
  const ok = BT.simulate(ctx, null, ser.SC, { ...cfg, minCoverage: 80 }); assert.ok(ok.trades.length > 0);
  assert.deepEqual(BT.entryEligibility({ score: 30, entry: 20, coverage: 70, minCoverage: 80 }).ok, false);
  assert.deepEqual(BT.entryEligibility({ score: 30, entry: 20, coverage: 90, minCoverage: 80, basis: "live", sourceVerified: false }).ok, false);
});

test("回測口數：每口風險含停損距離、停損滑價與費稅", () => {
  const s = S(), ctx = E.prepare(bars, s), ser = BT.series(E, ctx);
  const base = { mode: "score", scoreEntry: 20, scoreExitThr: 10, scoreStopATR: 2, from: 330, capital: 300000, lots: 50, mult: 10, marginPerLot: 0, commission: 20, taxRate: 0.00002, slip: 1, exits: { maxHold: 0 } };
  const r = BT.simulate(ctx, null, ser.SC, { ...base, riskPct: 2 });
  for (const t of r.trades) { const per = (t.entryPrice - t.stop0) * 10 + 10 + 40 + 0.00002 * 10 * (t.entryPrice + t.stop0); assert.ok(t.lots * per <= 300000 * 0.02 * 1.6 + 1e-6 || t.lots === 1); }
});

test("6. Walk-forward 使用候選自己的參數；全部候選交易不足時不挑「最佳」", () => {
  const s = S(), ctx = E.prepare(bars, s), ser = BT.series(E, ctx);
  const mk = (en, ex) => ({ combo: { e: en, x: ex }, ctx, ser, cfg: { mode: "score", scoreEntry: en, scoreExitThr: ex, scoreStopATR: 0, capital: 300000, lots: 1, riskPct: 0, mult: 10, marginPerLot: 0, COV: ser.COV, minCoverage: 80, exits: { maxHold: 0 } } });
  const wins = [{ train: [330, 520], test: [521, 699] }];
  const a = BT.walkForward([mk(20, 10)], wins, 1)[0], b = BT.walkForward([mk(60, 50)], wins, 1)[0];
  if (a.test && b.test) assert.notEqual(JSON.stringify(a.test), JSON.stringify(b.test), "不同候選要產生不同交易");
  assert.equal(a.used.scoreEntry, 20);
  const none = BT.walkForward([mk(20, 10), mk(25, 10)], wins, 10000)[0];
  assert.equal(none.best, null); assert.equal(none.test, null);
});

test("10. 歷史資料修訂（同日期、同根數）會改變快取鍵；缺口依平日數判斷", () => {
  const b = bars.slice(0, 50), h1 = E.barsHash(b), b2 = b.map((x, k) => (k === 10 ? { ...x, c: x.c + 1 } : x));
  assert.notEqual(E.barsHash(b2), h1); assert.equal(E.barsHash(b.map(x => ({ ...x }))), h1);
  const g = E.gapCheck([{ d: "2026-01-02" }, { d: "2026-01-05" }, { d: "2026-01-14" }]);
  assert.equal(g.length, 1); assert.equal(g[0].weekdays, 6);
});

// ---- 7. 新增未來原始資料，不改寫既有歷史決策 ----
function rawGen(n, seed) {
  let x = seed, p = 20000; const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647); const raw = {}; let d = "2022-01-02", k = 0;
  const ym = d => d.slice(0, 4) + d.slice(5, 7), third = m => { const y = +m.slice(0, 4), mo = +m.slice(4); const f = new Date(Date.UTC(y, mo - 1, 1)).getUTCDay(); return `${y}-${String(mo).padStart(2, "0")}-${String(1 + ((3 - f + 7) % 7) + 14).padStart(2, "0")}`; };
  const nextM = m => { let y = +m.slice(0, 4), mo = +m.slice(4) + 1; if (mo > 12) { mo = 1; y++; } return `${y}${String(mo).padStart(2, "0")}`; };
  while (k < n) { d = E.addDays(d, 1); const wd = new Date(d + "T00:00:00Z").getUTCDay(); if (!wd || wd === 6) continue; k++;
    const ph = Math.floor(k / 90) % 3, drift = ph === 0 ? 0.002 : ph === 1 ? -0.003 : 0.0025;
    const o = p * (1 + (rnd() - 0.5) * 0.004); p = o * (1 + drift + (rnd() - 0.5) * 0.022); const h = Math.max(o, p) * (1 + rnd() * 0.006), l = Math.min(o, p) * (1 - rnd() * 0.006);
    let near = ym(d); if (d > third(near)) near = nextM(near); const far = nextM(near), daysLeft = (Date.parse(third(near)) - Date.parse(d)) / 864e5;
    const nv = daysLeft <= 1 ? 20000 : 90000, fv = daysLeft <= 1 ? 90000 : 3000, b = 60 + rnd() * 40, r = v => Math.round(v);
    raw[d] = [[near, r(o), r(h), r(l), r(p), nv, "D"], [far, r(o + b), r(h + b), r(l + b), r(p + b), fv, "D"]];
  }
  return raw;
}

test("7. 原始資料逐日截斷 → 重建連續序列 → 計分 → 交易：追加未來資料後，既有評分與交易不變", () => {
  const raw = rawGen(640, 3), dates = Object.keys(raw).sort(), s = S();
  const run = cut => { const sub = {}; for (const d of dates) if (d <= cut) sub[d] = raw[d];
    const bars = E.buildContinuous(sub, "day").bars, ctx = E.prepare(bars, s), ser = BT.series(E, ctx);
    const r = BT.simulate(ctx, null, ser.SC, { mode: "score", scoreEntry: 20, scoreExitThr: 10, scoreStopATR: 2, COV: ser.COV, minCoverage: 80, from: 330, capital: 1e9, lots: 1, riskPct: 0, mult: 10, marginPerLot: 0, exits: { maxHold: 0 } });
    return { sc: Object.fromEntries(bars.map((b, i) => [b.d, ser.SC[i]])), trades: r.trades }; };
  const full = run(dates[dates.length - 1]), cut = dates[560], part = run(cut);
  for (const d of Object.keys(part.sc)) if (part.sc[d] != null) assert.equal(part.sc[d], full.sc[d], d);
  const done = x => x.trades.filter(t => t.exitDate < cut).map(t => [t.signalDate, t.entryDate, t.exitDate, t.entryPrice, t.exitPrice, t.reason]);
  assert.deepEqual(done(part), done(full));
  assert.ok(Object.keys(full.sc).length > Object.keys(part.sc).length);
});

test("8. 換月手算例：轉倉成本＝(手續費×2＋稅×(舊約收盤＋新約開盤)×乘數)＋滑價×2×乘數", () => {
  const mk = (d, o, c, con, adj = 0) => ({ d, o, h: Math.max(o, c) + 5, l: Math.min(o, c) - 5, c, v: 1000, contract: con, adj });
  const bars = []; for (let k = 0; k < 30; k++) bars.push(mk(E.addDays("2026-01-01", k), 100 + k, 101 + k, k < 25 ? "202601" : "202602", k < 25 ? 10 : 0));
  const ctx = E.prepare(bars, S()), SC = bars.map((_, i) => (i === 21 ? 50 : i < 21 ? 0 : 30));
  const r = BT.simulate(ctx, null, SC, { mode: "score", scoreEntry: 20, scoreExitThr: 10, scoreStopATR: 0, from: 2, capital: 1e6, lots: 1, riskPct: 0, mult: 10, marginPerLot: 0, commission: 20, taxRate: 0.00002, slip: 1, exits: { maxHold: 0 } });
  const t = r.trades[0]; assert.equal(t.entryDate, bars[22].d); assert.equal(t.rolls, 1);
  // 換月日 i=25：舊約前一日收盤（原始）= C[24]−10、新約開盤（原始）= o[25]
  const rollCost = 2 * 20 + 0.00002 * 10 * ((bars[24].c - 10) + bars[25].o) + 2 * 1 * 10;
  const entryCost = 20 + 0.00002 * 10 * (bars[22].o + 1 - 10), exitCost = 20 + 0.00002 * 10 * (bars[29].c - 1);
  assert.ok(Math.abs(t.cost - Math.round(entryCost + rollCost + exitCost)) <= 1, `${t.cost} vs ${entryCost + rollCost + exitCost}`);
  assert.equal(t.points, Math.round(((bars[29].c - 1) - (bars[22].o + 1)) * 100) / 100);
});

test("真實持倉建議：條件分開列出、使用已保存停損、建議不改動持倉資料；資料過期時不給即時結論", () => {
  const s = S(), i = 600, b = bars.slice(0, i + 1), now = Date.parse(b[i].d + "T20:00:00+08:00");
  const pos = { side: "long", avg: b[590].o, lots: 1, date: b[590].d, stopInitial: b[590].o - 500, stopCurrent: b[590].o - 400, stopSince: b[590].d + "T09:00:00+08:00", atr: 250 };
  const frozen = JSON.stringify(pos);
  const R = E.analyze({ bars: b, settings: s, ohlc: true, position: pos, now });
  assert.equal(JSON.stringify(pos), frozen, "建議不可改動持倉資料");
  assert.ok(Math.abs(R.position.stop.current - pos.stopCurrent) < 0.01); assert.equal(R.position.stop.saved, true);
  assert.ok(["hold", "watch", "exit"].includes(R.advice.action));
  for (const c of R.advice.conditions) assert.ok(["stopHit", "exitSignal", "weakening", "drop", "noStop", "stopUnknown", "scoreUnknown"].includes(c.key));
  // 停損價高於現價 → 觸及停損與其他條件並列
  const R2 = E.analyze({ bars: b, settings: s, ohlc: true, position: { ...pos, stopCurrent: b[i].c + 10 }, now });
  assert.ok(R2.advice.conditions.some(c => c.key === "stopHit")); assert.equal(R2.advice.action, "exit");
  // 資料過期：不給即時結論，保留停損與最後有效評價
  const d = E.nextTradingDays(b[i].d, 1)[0], q = { price: b[i].c, date: d.replace(/-/g, ""), time: "090000" };
  const R3 = E.analyze({ bars: b, quote: q, quotes: { day: q }, session: "day", now: Date.parse(d + "T11:30:00+08:00"), settings: s, ohlc: true, position: pos });
  assert.equal(R3.advice.action, "stale"); assert.ok(R3.advice.conditions.some(c => c.key === "stopUnknown")); assert.match(R3.advice.why, /最後有效評價/);
  const R4 = E.analyze({ bars: b, quote: q, quotes: { day: q }, session: "day", now: Date.parse(d + "T11:30:00+08:00"), settings: s, ohlc: true });
  assert.equal(R4.advice.action, "stale");
});

test("評價解釋：八項貢獻相加＝總分；與前一收盤比較使用同一組參數", () => {
  const R = E.analyze({ bars: bars.slice(0, 601), settings: S(), ohlc: true, now: Date.parse(bars[600].d + "T20:00:00+08:00") });
  const sum = Object.values(R.explain.factors).reduce((a, f) => a + (f.points || 0), 0);
  assert.ok(Math.abs(sum - R.score) < 0.2, `${sum} vs ${R.score}`);
  assert.equal(R.explain.paramsVersion, R.meta.paramsVersion); assert.ok(R.explain.vsPrevClose);
  assert.ok(Array.isArray(R.explain.supports) && Array.isArray(R.explain.risks));
});
