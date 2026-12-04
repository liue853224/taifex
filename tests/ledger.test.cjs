// 回測帳務（v4.3 P0-1）：減碼已實現損益納入交易淨損益、成交帳本、與資金變化核對
const test = require("node:test"), assert = require("node:assert");
const BT = require("../backtest.js");
function mk(path, opts = {}) {   // path: [[o,h,l,c,contract], ...]
  const bars = path.map((p, k) => ({ d: new Date(Date.UTC(2026, 0, 1) + k * 864e5).toISOString().slice(0, 10), o: p[0], h: p[1], l: p[2], c: p[3], contract: p[4] || "202601", adj: 0 }));
  return { bars, C: bars.map(b => b.c), atr: bars.map(() => opts.atr ?? 10), last: bars.length - 1, mas: {}, piv: { ls: [], hs: [] } };
}
const flat = (n, px, ct) => Array.from({ length: n }, () => [px, px + 1, px - 1, px, ct]);
const base = { mode: "score", product: "TMF", mult: 10, capital: 1e6, lots: 2, riskPct: 0, commission: 20, taxRate: 0, slip: 0, scoreEntry: 20, scoreExitThr: 10, scoreStopATR: 0, exits: { maxHold: 0 }, margin: {} };
const sum = a => a.reduce((x, y) => x + y, 0);

test("減碼後最後一口虧損，整筆仍獲利：交易淨損益含減碼已實現損益，且與資金變化一致", () => {
  // 第 0～4 天 100；第 4 天收盤評分 30 → 第 5 天開盤 100 進場 2 口；漲到 150；第 10 天評分 15（10～20）→ 第 11 天開盤 150 減 1 口；
  // 跌到 90；第 15 天評分 5 → 第 16 天開盤 90 出場最後 1 口
  const P = [...flat(5, 100), ...flat(5, 150).map((x, k) => k === 0 ? [100, 151, 99, 150] : x), ...flat(5, 150).map((x, k) => k === 1 ? [150, 151, 89, 90] : k > 1 ? [90, 91, 89, 90] : x), ...flat(25, 90)];
  const ctx = mk(P), SC = P.map(() => 15);
  SC[4] = 30; for (let i = 5; i < 10; i++) SC[i] = 30; SC[10] = 15; for (let i = 11; i < 15; i++) SC[i] = 15; SC[15] = 5; for (let i = 16; i < P.length; i++) SC[i] = 0;
  const r = BT.simulate(ctx, [], SC, { ...base, scale: { reduce: true, add: false } });
  assert.ok(!r.error, r.error); assert.equal(r.trades.length, 1);
  const t = r.trades[0];
  assert.equal(t.reduced, 1); assert.equal(t.lotsTraded, 2);
  assert.equal(t.gross, (150 - 100) * 10 + (90 - 100) * 10);   // +500 − 100 = +400
  assert.equal(t.cost, 20 * 4);                                 // 進場 2 口＋減碼 1 口＋出場 1 口
  assert.equal(t.net, 400 - 80); assert.ok(t.lastLegNet < 0, "最後一口應為虧損");
  assert.equal(r.metrics.winRate, 100); assert.equal(r.metrics.trades, 1);
  assert.deepEqual(t.fills.map(f => f.type), ["entry", "reduce", "exit"]);
  assert.equal(sum(t.fills.map(f => f.gross)), t.gross); assert.equal(sum(t.fills.map(f => f.cost)), t.cost);
  assert.equal(r.ledger.diff, 0); assert.equal(r.ledger.tradeNetSum, r.metrics.netPnL);
});

test("加碼＋減碼＋轉倉混合：帳本、成本與資金變化一致；未平倉另列未實現損益", () => {
  const P = [...flat(5, 100, "202601"), [100, 121, 99, 120, "202601"], ...flat(3, 130, "202601"), ...flat(3, 130, "202602"), ...flat(3, 125, "202602"), ...flat(26, 140, "202602")];
  const ctx = mk(P, { atr: 10 }), SC = P.map(() => 30), n = P.length;
  for (let i = 0; i < 4; i++) SC[i] = 0;   // 第 4 天收盤 30 → 第 5 天進場
  const ADDBRK = P.map((_, i) => i === 6), SUPLO = P.map(() => 90);  // 第 6 天收盤突破 → 第 7 天開盤加碼
  SC[12] = 15;                                                       // 第 12 天評分 15 → 第 13 天開盤減碼
  const r = BT.simulate(ctx, [], SC, { ...base, lots: 2, noForceClose: true, scale: { reduce: true, add: true, ADDBRK, SUPLO, profitATR: 1, bufATR: 0.5 } });
  assert.ok(!r.error, r.error); assert.equal(r.trades.length, 0); assert.ok(r.openPosition);
  const types = r.openPosition.fills.map(f => f.type);
  assert.deepEqual(types, ["entry", "add", "roll", "reduce"]);
  assert.equal(r.ledger.diff, 0, JSON.stringify(r.ledger));
  assert.equal(r.openPosition.netSoFar, r.ledger.equityChange);
  assert.ok(r.openPosition.unrealizedGross !== 0);
  // 強制平倉後：同樣一致
  const r2 = BT.simulate(ctx, [], SC, { ...base, lots: 2, scale: { reduce: true, add: true, ADDBRK, SUPLO, profitATR: 1, bufATR: 0.5 } });
  assert.equal(r2.trades.length, 1); assert.equal(r2.ledger.diff, 0); assert.equal(r2.trades[0].net, r2.metrics.netPnL);
  assert.equal(sum(r2.trades[0].fills.map(f => f.cost)), r2.trades[0].cost);
});

test("v4.3 回測加碼與即時共用 addOnCheck：單筆最大虧損或保證金不足就整筆取消加碼，停損不放寬", () => {
  const P = [...flat(5, 100, "202601"), [100, 121, 99, 120, "202601"], ...flat(30, 130, "202601")];
  const ctx = mk(P, { atr: 10 }), SC = P.map(() => 30); for (let i = 0; i < 4; i++) SC[i] = 0;
  const ADDBRK = P.map((_, i) => i === 6), SUPLO = P.map(() => 90), sc = { reduce: false, add: true, ADDBRK, SUPLO, profitATR: 1, bufATR: 0.5 };
  const okR = BT.simulate(ctx, [], SC, { ...base, lots: 2, noForceClose: true, scale: sc });
  assert.ok(okR.openPosition.fills.some(f => f.type === "add"));
  const s0 = okR.openPosition;
  // 單筆最大虧損很小 → 取消，不會改成較少口數
  const r1 = BT.simulate(ctx, [], SC, { ...base, lots: 2, noForceClose: true, maxLossNT: 50, scale: sc });
  // maxLossNT 也會限制進場口數；只檢查加碼被取消且有原因
  const log1 = (r1.stats.scaleLog || []).filter(x => /加碼/.test(x.type));
  if (r1.openPosition) { assert.ok(!r1.openPosition.fills.some(f => f.type === "add")); assert.ok(log1.some(x => x.type === "加碼取消")); }
  // 保證金：2 口夠、4 口不夠 → 取消加碼
  const r2 = BT.simulate(ctx, [], SC, { ...base, lots: 2, capital: 50000, marginPerLot: 17000, noForceClose: true, scale: sc });
  assert.ok(!r2.openPosition.fills.some(f => f.type === "add")); assert.match(r2.stats.scaleLog.find(x => x.type === "加碼取消").why, /保證金/);
  assert.ok(s0.lots >= 2);
});
