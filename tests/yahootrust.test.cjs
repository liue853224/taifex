// v3.9.1：使用者認定 Yahoo 股市報價可用（trustYahoo，預設開）
const test = require("node:test"), assert = require("node:assert/strict");
const E = require("../engine.js");
const { walk2 } = require("./phase2.test.cjs");

test("Yahoo 報價：預設視為可用；關閉時標示未驗證並擋下盤中進場", () => {
  const bars = walk2(500, 7), last = bars.at(-1).d, nd = E.nextTradingDays(last, 1)[0], now = Date.parse(nd + "T10:00:00+08:00");
  const q = { price: bars.at(-1).c + 30, open: bars.at(-1).c, high: bars.at(-1).c + 40, low: bars.at(-1).c - 10, ref: bars.at(-1).c, volume: null,
    date: nd.replace(/-/g, ""), time: "100000", fallback: true, yahoo: true, source: "Yahoo 股市" };
  const s = E.clone(E.DEFAULTS); assert.equal(s.trustYahoo, true); s.scoreStrategy.useLive = true;   // 選擇盤中判斷時
  const a = E.analyze({ bars, quote: q, session: "day", settings: s, now });
  assert.equal(a.quality.sourceVerified, true); assert.match(a.quality.quoteSource, /設定為可用/);
  assert.equal(a.meta.livePriceInBars, true, "Yahoo 盤中價併入 K 線");
  assert.ok(!a.scoreStrategy.eligibility.blocks.some(b => /非官方/.test(b)));
  s.trustYahoo = false;
  const b = E.analyze({ bars, quote: q, session: "day", settings: s, now });
  assert.equal(b.quality.sourceVerified, false); assert.match(b.quality.quoteSource, /未驗證/);
  // v4.3.1：未設定為可用 → 盤中報價不作正式判斷，改用收盤評分（收盤訊號獨立保留）
  assert.equal(b.scoreStrategy.basis, "close"); assert.equal(b.quality.quoteGate.formal, false);
  // 設定為可用、且合約可依到期規則推定與歷史近月相同 → 已核對，盤中正式判斷
  s.trustYahoo = true; const nc = E.nearContractOf(nd);
  if (nc) { const bc = bars.map(x => ({ ...x, contract: nc })), c = E.analyze({ bars: bc, quote: q, session: "day", settings: s, now });
    assert.equal(c.quality.quoteGate.formal, true, JSON.stringify(c.quality.quoteCheck.checks)); assert.equal(c.scoreStrategy.basis, "live"); }
  s.trustYahoo = "yes"; assert.ok(E.validate(s).some(x => /Yahoo/.test(x)));
});
