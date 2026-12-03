const test = require("node:test"), assert = require("node:assert");
const fs = require("fs"), path = require("path");
const E = require("../engine.js"), L = require("../levels.js");
const raw = E.parseDailyCsv(new TextDecoder("big5").decode(fs.readFileSync(path.join(__dirname, "fixtures/daily_cp950.csv"))));
const bars = E.buildContinuous(raw, "full").bars, S = E.clone(E.DEFAULTS);

test("合併：相距 ≤ 0.25×ATR 的候選價位併為一區，超過則分開", () => {
  const z = L.merge([{ p: 100, group: "ma" }, { p: 124, group: "structure" }, { p: 150, group: "vp" }], 100, 0.25);
  assert.strictEqual(z.length, 2); assert.deepStrictEqual([z[0].lo, z[0].hi], [100, 124]);
});

test("同組來源（MA20 與布林中軌、前高與 Pivot）不算獨立證據", () => {
  const ctx = E.prepare(bars, S), tc = ctx.last, Z = L.analyze(ctx, tc, ctx.C[tc], S, {});
  assert.ok(Z.available);
  for (const z of [...Z.supports, ...Z.resistances]) { assert.strictEqual(z.independent, z.groups.length); assert.ok(z.independent <= new Set(z.sources.map(s => s.group)).size);
    assert.ok(z.strength >= 0 && z.strength <= 100); assert.ok(z.lo <= z.hi); }
  assert.ok(Z.supports.every(z => z.hi < Z.refPrice)); assert.ok(Z.resistances.every(z => z.lo > Z.refPrice));
  assert.ok(Z.missing.some(m => /選擇權/.test(m)));
  if (Z.volumeProfile) { assert.ok(Z.volumeProfile.approx); assert.ok(Z.volumeProfile.val <= Z.volumeProfile.poc && Z.volumeProfile.poc <= Z.volumeProfile.vah); }
});

test("不使用未來資料：在第 tc 根計算的區間，不受之後的 K 棒影響", () => {
  const tc = bars.length - 30, ctxA = E.prepare(bars.slice(0, tc + 1), S), ctxB = E.prepare(bars, S);
  const P = bars[tc].c, a = L.analyze(ctxA, tc, P, S, {}), b = L.analyze(ctxB, tc, P, S, {});
  const strip = Z => [...Z.supports, ...Z.resistances].map(z => [z.lo, z.hi, z.tests, z.strength, z.status]);
  assert.deepStrictEqual(strip(a), strip(b));
});

test("整合風報比：目標取最近區間，不會為了風報比改用更遠的目標；扣成本後風報比較低", () => {
  const Z = { available: true, refPrice: 1000, atr: 20,
    supports: [{ lo: 980, hi: 985, strength: 50, effectiveTests: 1 }], resistances: [{ lo: 1015, hi: 1020, strength: 40, effectiveTests: 0 }, { lo: 1100, hi: 1110, strength: 80, effectiveTests: 2 }], current: null };
  const cost = L.roundTripCost(1000, 10, L.COST), p = L.plan(Z, 1, S, cost);
  assert.strictEqual(p.target1, 1015); assert.strictEqual(p.target2, 1100);
  assert.ok(p.stop < 980); assert.ok(p.rr1Net < p.rr1);
  assert.strictEqual(p.lossPerLotTMF, Math.round(p.risk * 10 + cost.tmfNT));
  // v4.2：無效的區（強度弱且沒有有效測試）不當目標或停損依據，與 K 線圖一致
  const weak = L.plan({ ...Z, resistances: [{ lo: 1015, hi: 1020, strength: 20, effectiveTests: 0 }, Z.resistances[1]] }, 1, S, cost); assert.strictEqual(weak.target1, 1100);
  const none = L.plan({ ...Z, resistances: [] }, 1, S, cost); assert.ok(none.t1Estimated); assert.ok(/ATR/.test(none.t1Why));
});

test("analyze 附帶整合支撐壓力與兩種計畫，既有 levels 欄位保留", () => {
  const R = E.analyze({ bars, quote: null, settings: S, ohlc: true });
  assert.ok(R.levels.support !== undefined && R.levels.resistance !== undefined);
  assert.ok(R.levels.zones.available); assert.ok(R.levels.zonePlan.long && R.levels.zonePlan.short);
  const s2 = E.clone(S); s2.levels.mergeATR = 0.8; assert.strictEqual(E.paramsVersion(s2), E.paramsVersion(S));   // 不影響評分版本
  s2.levels.mergeATR = 5; assert.ok(E.validate(s2).length > 0);
});

test("支撐壓力：鏈式合併有總寬度上限", () => {
  const list = [0, 20, 40, 60, 80, 100, 120, 140].map(p => ({ p: 1000 + p, group: "ma" }));
  const z = L.merge(list, 100, 0.25, 1); assert.ok(z.length >= 2); for (const x of z) assert.ok(x.hi - x.lo <= 100);
});
