// 第二階段：歷史評分、策略、回測
const test = require("node:test");
const assert = require("node:assert/strict");
const E = require("../engine.js");

function walk(n, seed = 1, start = 20000, drift = 0.0005, vol = 0.02) {
  let x = seed, p = start; const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647);
  const bars = []; let d = "2021-01-03";
  while (bars.length < n) {
    d = E.addDays(d, 1); const wd = new Date(d + "T00:00:00Z").getUTCDay(); if (wd === 0 || wd === 6) continue;
    const o = p * (1 + (rnd() - 0.5) * 0.004); p = o * (1 + drift + (rnd() - 0.5) * vol);
    const h = Math.max(o, p) * (1 + rnd() * 0.006), l = Math.min(o, p) * (1 - rnd() * 0.006);
    bars.push({ d, o, h, l, c: p, v: Math.round(80000 + rnd() * 50000) });
  }
  return bars;
}
/** 漲、急跌、反彈三段輪替的行情（用來測跌深反轉）。 */
function walk2(n, seed) {
  let x = seed, p = 20000; const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647); const bars = []; let d = "2021-01-03", k = 0;
  while (bars.length < n) { d = E.addDays(d, 1); const wd = new Date(d + "T00:00:00Z").getUTCDay(); if (wd === 0 || wd === 6) continue; k++;
    const ph = Math.floor(k / 90) % 3, drift = ph === 0 ? 0.002 : ph === 1 ? -0.004 : 0.003;
    const o = p * (1 + (rnd() - 0.5) * 0.004); p = o * (1 + drift + (rnd() - 0.5) * 0.025);
    bars.push({ d, o, h: Math.max(o, p) * (1 + rnd() * 0.006), l: Math.min(o, p) * (1 - rnd() * 0.006), c: p, v: Math.round(80000 + rnd() * 50000) }); }
  return bars;
}
module.exports = { walk, walk2 };
const S0 = () => E.clone(E.DEFAULTS);

test("歷史評分與同一天的即時評分一致（共用引擎）", () => {
  const bars = walk(500, 3), s = S0();
  const ctx = E.prepare(bars, s), hist = E.scoreHistory(ctx, 300, 499).points;
  for (const k of [300, 333, 401, 450, 499]) {
    const sub = bars.slice(0, k + 1);
    const live = E.analyze({ bars: sub, settings: s, now: Date.parse(sub.at(-1).d + "T14:30:00+08:00") });
    const h = hist.find(p => p.i === k);
    assert.equal(h.score, live.score, `第 ${k} 天`); assert.equal(h.coverage, live.coverage);
  }
});

test("無未來函數：改動第 i 天之後的資料，不影響第 i 天以前的歷史評分", () => {
  const bars = walk(480, 5), s = S0();
  const a = E.scoreHistory(E.prepare(bars, s), 280, 479).points;
  const changed = bars.map((b, i) => (i > 400 ? { ...b, o: b.o * 1.3, h: b.h * 1.35, l: b.l * 1.25, c: b.c * 1.3, v: b.v * 3 } : b));
  const b = E.scoreHistory(E.prepare(changed, s), 280, 479).points;
  for (let k = 0; k < a.length; k++) if (a[k].i <= 400) assert.equal(a[k].score, b[k].score, `第 ${a[k].i} 天`);
  assert.ok(a.some((p, k) => p.i > 410 && p.score !== b[k].score), "之後的分數應該會變");
});

test("參數版本：權重不同 → 版本不同；只改策略參數 → 評分版本不變", () => {
  const s = S0(), v0 = E.paramsVersion(s);
  const s2 = S0(); s2.weights.structure = 30; assert.notEqual(E.paramsVersion(s2), v0);
  const s3 = S0(); s3.scoreStrategy.exit = 5; assert.equal(E.paramsVersion(s3), v0); assert.notEqual(E.strategyVersion(s3), E.strategyVersion(s));
  const ctx = E.prepare(walk(300, 2), s2); assert.equal(E.scoreHistory(ctx, 200, 210).paramsVersion, E.paramsVersion(s2));
});

test("評分動能：變化量、移動平均、動能分類", () => {
  const pts = [-80, -70, -60, -50, -45, -40, -35, -20, -10, 0, 10, 25].map((score, k) => ({ score, d: "d" + k }));
  const m = E.momentum(pts, S0());
  assert.equal(m.ch3, 25 - (-10)); assert.equal(m.ch5, 25 - (-35)); assert.equal(m.ch10, 25 - (-70));
  assert.equal(m.ma5, (-10 + 0 + 10 + 25 - 20) / 5); assert.equal(m.hi20, 25); assert.equal(m.lo20, -80); assert.equal(m.label, "明顯改善");
  const flat = [10, 11, 12, 10, 11, 12, 13].map(score => ({ score })); assert.equal(E.momentum(flat, S0()).label, "相對穩定");
  const down = [60, 58, 55, 50, 45, 48, 50].map(score => ({ score })); assert.equal(E.momentum(down, S0()).label, "逐漸惡化");
  const ev = E.scoreEvents([{ score: -5, d: "a" }, { score: 3, d: "b" }, { score: 25, d: "c" }, { score: -1, d: "d" }], S0().thresholds);
  assert.deepEqual(ev.map(e => e.type), ["neg2pos", "bullUp", "pos2neg"]);
});

test("評分策略：實際持倉、策略假設持倉、最新訊號分開；假設持倉不會變成「你的多單續抱」", () => {
  const bars = walk2(700, 5), s = S0();
  let nLong = 0, nHypLong = 0;
  for (let i = 400; i < 700; i += 7) {
    const R = E.analyze({ bars: bars.slice(0, i + 1), settings: s, ohlc: true, now: Date.parse(bars[i].d + "T20:00:00+08:00") });
    const g = R.scoreStrategy, a = R.advice; assert.ok(g && a && g.eligibility);
    assert.ok(a.action === "long" || a.action === "wait", "沒有實際持倉時只會是進場或觀望：" + a.action);   // 不可出現「續抱」「出場」
    if (a.action === "long") { assert.ok(g.decisionScore >= s.scoreStrategy.entry && g.eligibility.ok); nLong++; }
    if (g.hypothetical && g.hypothetical.state === "long") { nHypLong++; assert.ok(g.hypothetical.position.entryDate > g.hypothetical.position.signalDate); }
    assert.ok(!("strategies" in R));
  }
  assert.ok(nHypLong > 0);
  // 實際多單：跌破固定停損 → 停損出場
  const i = 650, P = bars[i].c, R2 = E.analyze({ bars: bars.slice(0, i + 1), settings: s, ohlc: true, position: { side: "long", avg: P + 100000, lots: 1, date: bars[i - 3].d, stopCurrent: P + 50000, stopSince: bars[i - 3].d + "T09:00:00+08:00" }, now: Date.parse(bars[i].d + "T20:00:00+08:00") });
  assert.equal(R2.advice.action, "exit"); assert.ok(R2.position.conditions.some(c => c.key === "stopHit")); assert.match(R2.position.action, /觸及停損/);
  const s2 = S0(); s2.scoreStrategy.entry = 30; assert.equal(E.paramsVersion(s2), E.paramsVersion(s)); assert.notEqual(E.strategyVersion(s2), E.strategyVersion(s));
  s2.scoreStrategy.exit = 40; assert.ok(E.validate(s2).some(x => /出場門檻/.test(x)));
});
