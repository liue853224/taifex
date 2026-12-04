// v4.3.1：行情核對納入正式資格、劇本型態與交易資格分開、淨風報比完整精度、成交帳本滑價、成本風險與權益回吐、Purged Split
const test = require("node:test"), assert = require("node:assert/strict");
const E = require("../engine.js"), V = require("../eval4.js"), BT = require("../backtest.js");
const { walk2 } = require("./phase2.test.cjs");
const S0 = () => { const s = E.clone(E.DEFAULTS); s.volume.source = "futures"; return s; };
const B = walk2(700, 21).slice(0, 600).map(x => ({ ...x, contract: "202612" })), T = (d, hm) => `${d}T${hm}:00+08:00`;
const last = B.at(-1), ND = E.nextTradingDays(last.d, 1)[0], NOW = Date.parse(ND + "T10:00:30+08:00");
const Q = (o = {}) => ({ price: last.c * 1.005, open: last.c, high: last.c * 1.01, low: last.c * 0.999, ref: last.c, volume: 5e4, date: ND.replace(/-/g, ""), time: "100000", contract: "202612", ...o });
const AQ = (q, s, extra = {}) => E.analyze({ bars: B, quote: q, session: "day", settings: s, now: NOW, ohlc: true, historyComplete: true, ...extra });

test("未核對行情：盤中評分只是暫時評價，正式判斷沿用收盤評分（收盤訊號不被覆蓋）", () => {
  const s = S0(); s.scoreStrategy.useLive = true;
  const ok = AQ(Q(), s); assert.equal(ok.scoreStrategy.basis, "live"); assert.equal(ok.quality.quoteGate.formal, true);
  const un = AQ(Q({ contract: undefined, symbol: undefined }), s);   // 合約無法確認
  assert.equal(un.quality.quoteGate.formal, false); assert.equal(un.scoreStrategy.basis, "close");
  assert.equal(un.scoreStrategy.decisionScore, un.scoreStrategy.closeScore); assert.ok(un.scoreStrategy.liveProvisional && un.scoreStrategy.liveProvisional.score != null);
  assert.match(un.advice.live || "", /暫時評價/);
  const s2 = S0(); s2.scoreStrategy.useLive = false; const c = AQ(Q({ contract: undefined }), s2);
  assert.equal(un.scoreStrategy.closeScore, c.scoreStrategy.closeScore, "收盤評分與不用盤中判斷時相同");
});

test("合約不符：不產生正式盤中訊號；停損不用該報價確認", () => {
  const s = S0(); s.scoreStrategy.useLive = true;
  const R = AQ(Q({ contract: "202701" }), s);
  assert.equal(R.quality.quoteCheck.checks.find(c => c.name === "合約").ok, false); assert.equal(R.scoreStrategy.basis, "close");
  const sp = Math.round(last.c * 1.008);   // 現價 < 停損
  const pos = { side: "long", avg: last.c, lots: 1, date: B[590].d, contract: "202612", stopCurrent: sp, stopSince: T(ND, "09:00") };
  const ok = AQ(Q(), s, { position: pos }); assert.equal(ok.scoreStrategy.stopStatus.status, "hit");
  const bad = AQ(Q({ contract: "202701" }), s, { position: pos }); assert.notEqual(bad.scoreStrategy.stopStatus.status, "hit"); assert.match(bad.scoreStrategy.stopStatus.notes.join(), /合約|不符/);
  const unv = AQ(Q({ contract: undefined }), s, { position: pos }); assert.equal(unv.scoreStrategy.stopStatus.status, "possible");
  const pos2 = { ...pos, contract: "202701" }, mis = AQ(Q(), s, { position: pos2 });
  assert.notEqual(mis.scoreStrategy.stopStatus.status, "hit", "報價合約與持倉不同");
});

test("夜盤缺完整行情：全日 K 今日這根缺夜盤 → 資料不足，不推測", () => {
  const s = S0(), sp = Math.round(Math.min(...B.slice(585).map(x => x.l)) - 100);
  const R = AQ(Q({ low: last.c * 0.999 }), s, { position: { side: "long", avg: last.c, lots: 1, date: B[590].d, contract: "202612", stopCurrent: sp, stopSince: T(B[590].d, "10:00") } });
  assert.equal(R.meta.kline, "full"); assert.equal(R.scoreStrategy.stopStatus.status, "insufficient"); assert.match(R.scoreStrategy.stopStatus.notes.join(), /夜盤/);
});

// ---------- 劇本 ----------
const mk = (n, f) => { const bars = []; let d = "2025-01-01"; while (bars.length < n) { d = E.addDays(d, 1); const w = new Date(d + "T00:00:00Z").getUTCDay(); if (!w || w === 6) continue; const k = bars.length, [o, h, l, c, v] = f(k); bars.push({ d, o, h, l, c, v, contract: "202612" }); } return bars; };
const noise = k => ((k * 37) % 11 - 5) * 2;
const SC = (bars, s, o) => { const ctx = E.prepare(bars, s), ser = BT.series(E, ctx); return V.scenarios(ctx, bars.length - 1, ser.SC, s, o); };
const Z = { available: true, supports: [{ lo: 19950, hi: 19990, strength: 50, effectiveTests: 1, lastTest: null }], resistances: [{ lo: 20300, hi: 20350, strength: 50, effectiveTests: 1 }], current: null };
const pb = mod => mk(300, k => { let c = 20060 + noise(k), l = c - 30, h = c + 30; const m = mod(k); if (m) { [c, l] = m; h = Math.max(c, l) + 20; } return [c, h, l, c, 100000]; });

test("回測劇本：正常回測、跌破後站回（假跌破）、支撐失效分開；型態與交易資格分開", () => {
  const n = SC(pb(k => (k === 298 ? [20010, 19985] : null)), S0(), { zones: Z }).list[0];
  assert.equal(n.pattern, "正常回測"); assert.equal(n.status, "已觸發"); assert.ok("eligible" in n && Array.isArray(n.eligible.blocks));
  const f = SC(pb(k => (k === 297 ? [19935, 19925] : k === 298 ? [20010, 19990] : k === 299 ? [20030, 19995] : null)), S0(), { zones: Z }).list[0];
  assert.equal(f.pattern, "跌破後站回"); assert.notEqual(f.pattern, "正常回測");
  const x = SC(pb(k => (k === 299 ? [19850, 19840] : null)), S0(), { zones: Z }).list[0];
  assert.equal(x.status, "已失效"); assert.equal(x.pattern, "支撐失效"); assert.equal(x.eligible.ok, false);
  // 資料條件不合格（例如資料過期）：型態成立也不可交易
  const d = SC(pb(k => (k === 298 ? [20010, 19985] : null)), S0(), { zones: Z, dataBlocks: ["資料過期"] }).list[0];
  assert.equal(d.triggered, true); assert.equal(d.eligible.ok, false); assert.ok(d.eligible.blocks.includes("資料過期"));
});

const SW = () => { const s = S0(); s.v4.levelSource = "swing"; return s; };
const brk = (vol, opt = {}) => mk(300, k => { let c = 20000 + noise(k); if (k === 270) c = 20300; if (k >= 296) c = 20600 + (k - 296) * 20; if (opt.backBelow && k === 299) c = 20200;
  const h = k === 270 ? 20400 : c + 30, l = c - 30; return [c - 5, h, l, c, k === 299 ? vol : 100000]; });
test("突破劇本：量能不足不算已觸發；盤中只算暫時；突破後跌回 → 失效（過去的突破不代表現在仍有效）", () => {
  const ok = SC(brk(300000), SW()).list[1]; assert.equal(ok.status, "已觸發"); assert.equal(ok.pattern, "收盤確認突破");
  const nv = SC(brk(null), SW()).list[1]; assert.notEqual(nv.status, "已觸發"); assert.match(nv.pattern, /量能資料不足/);
  const lv = SC(brk(50000), SW()).list[1]; assert.notEqual(lv.status, "已觸發"); assert.match(lv.pattern, /量能未放大/);
  const bars = brk(300000); bars[299].partial = true; const live = SC(bars, SW()).list[1]; assert.notEqual(live.status, "已觸發"); assert.match(live.pattern, /盤中暫時/);
  const back = SC(brk(300000, { backBelow: true }), SW()).list[1]; assert.equal(back.status, "已失效");
});
test("反轉劇本：沒有已確認波段低點 → 沒有停損依據，交易資格不通過", () => {
  const s = S0(), b = mk(120, k => { const c = 20000 - k * 5; return [c + 5, c + 20, c - 20, c, 100000]; });   // 一路下跌，沒有確認的低點在現價下方
  const r = SC(b, s).list[2]; if (r.status !== "資料不足") { assert.equal(r.eligible.ok, false); assert.ok(r.eligible.blocks.some(x => /停損依據/.test(x))); }
});

// ---------- 淨風報比 ----------
test("淨風報比：完整精度判斷門檻（1.996 不能四捨五入成 2）；成交價已含滑價不重複扣；期交稅用未還原價格", () => {
  const v = BT.netRR({ entry: 20000, stop: 19900, target: 20199.6, mult: 10 }); assert.ok(Math.abs(v - 1.996) < 1e-9);
  assert.equal(BT.rrGate({ ok: true, targetSource: "level", rrNet: v }, 2), false);
  assert.equal(BT.rrGate({ ok: true, targetSource: "level", rrNet: 2 }, 2), true);
  const c = { mult: 10, slip: 1, commission: 20, taxRate: 0.00002 };
  const a = BT.netRR({ entry: 20001, stop: 19900, target: 20300, ...c, entryHasSlip: true }), b = BT.netRR({ entry: 20001, stop: 19900, target: 20300, ...c });
  assert.ok(a > b, "成交價已含滑價時只扣出場滑價");
  const r1 = BT.netRR({ entry: 20000, stop: 19900, target: 20300, ...c, taxRate: 0.001 }), r2 = BT.netRR({ entry: 20000, stop: 19900, target: 20300, rawEntry: 10000, rawStop: 9900, rawTarget: 10300, ...c, taxRate: 0.001 });
  assert.ok(r2 > r1, "還原價格較高時，期交稅應依實際較低的合約價格計算");
  // 同樣輸入：交易計畫核心與 netRR 一致
  const pc = BT.planCore({ side: 1, entry: 20000, support: 19950, resistance: 20400, atr: 100, bufATR: 0.5, costs: { slipPts: 1, commission: 20, taxRate: 0.00002 }, mult: 10 });
  assert.equal(pc.rrNet, BT.netRR({ entry: 20000, stop: pc.stop, target: pc.target, mult: 10, slip: 1, commission: 20, taxRate: 0.00002 }));
});

// ---------- 成交帳本與滑價 ----------
test("成交帳本：每筆記錄成交價、基準價、滑價、手續費、期交稅；滑價逐筆加總（含加碼、減碼、轉倉），不用最後口數估算", () => {
  const mkc = path => { const bars = path.map((p, k) => ({ d: new Date(Date.UTC(2026, 0, 1) + k * 864e5).toISOString().slice(0, 10), o: p[0], h: p[1], l: p[2], c: p[3], contract: p[4] || "202601", adj: 0 }));
    return { bars, C: bars.map(b => b.c), atr: bars.map(() => 10), last: bars.length - 1, mas: {}, piv: { ls: [], hs: [] } }; };
  const flat = (n, px, ct) => Array.from({ length: n }, () => [px, px + 1, px - 1, px, ct]);
  const P = [...flat(5, 100, "202601"), [100, 121, 99, 120, "202601"], ...flat(3, 130, "202601"), ...flat(3, 130, "202602"), ...flat(3, 125, "202602"), ...flat(26, 140, "202602")];
  const ctx = mkc(P), SCv = P.map(() => 30); for (let i = 0; i < 4; i++) SCv[i] = 0; SCv[12] = 15;
  const cfg = { mode: "score", product: "TMF", mult: 10, capital: 1e6, lots: 2, riskPct: 0, commission: 20, taxRate: 0.00002, slip: 1, scoreEntry: 20, scoreExitThr: 10, scoreStopATR: 0, exits: { maxHold: 0 }, margin: {},
    scale: { reduce: true, add: true, ADDBRK: P.map((_, i) => i === 6), SUPLO: P.map(() => 90), profitATR: 1, bufATR: 0.5 } };
  const r = BT.simulate(ctx, [], SCv, cfg), t = r.trades[0];
  assert.deepEqual(t.fills.map(f => f.type), ["entry", "add", "roll", "reduce", "exit"]);
  for (const f of t.fills) { assert.ok("base" in f && "slipNT" in f && "commission" in f && "tax" in f); if (f.slipInPrice) assert.ok(Math.abs(Math.abs(f.price - f.base) * 10 * f.lots - f.slipNT) < 1e-9); }
  const expect = 1 * 10 * (2 + 2 + 2 * 4 + 2 + 2);   // 進場 2、加碼 2、轉倉 4 口×2 邊、減碼 2、出場 2
  assert.equal(t.slippageCost, expect); assert.equal(t.slippageCost, t.fills.reduce((a, f) => a + f.slipNT, 0));
  // 滑價已在成交價的部分不算進成本；成本＝手續費＋期交稅＋轉倉滑價
  const costSum = t.fills.reduce((a, f) => a + f.cost, 0); assert.ok(Math.abs(costSum - t.cost) < 1e-9);
  assert.ok(Math.abs(t.fills.filter(f => f.slipInPrice).reduce((a, f) => a + f.cost - f.commission - f.tax, 0)) < 1e-9);
  assert.ok(Math.abs(r.ledger.diff) < 0.01);
});

// ---------- 成本風險與權益回吐 ----------
test("持倉風險：成本風險與權益回吐分開；加碼後重算兩者與保證金；未設定回吐上限只顯示不阻擋", () => {
  const pr = BT.positionRisk({ lots: 2, avg: 20000, stop: 20100, mark: 20500, mult: 10, slip: 1, commission: 20, taxRate: 0 });
  assert.ok(pr.costRiskNT > 0, "停損已高於成本：停損出場仍是獲利"); assert.ok(Math.abs(pr.giveBackNT - (400 * 10 * 2 + 2 * (20 + 10))) < 1e-9);
  const c = { lots: 1, avg: 20000, stop: 20100, addLots: 1, px: 20500, mult: 10, slip: 1, commission: 20, taxRate: 0, mark: 20500 };
  const a = BT.addOnCheck({ ...c, marginPerLot: 17000, equity: 1e6 }); assert.equal(a.ok, true); assert.equal(a.marginNeedNT, 34000);
  assert.ok(a.costRiskNT < 0 || a.costRiskNT > 0); assert.ok(a.giveBackNT > 0);
  const capped = BT.addOnCheck({ ...c, giveBackMaxNT: 1000 }); assert.equal(capped.ok, false); assert.match(capped.fails.join(), /權益回吐/);
  // 即時：實際持倉帶出兩種風險
  const R = E.analyze({ bars: B, settings: S0(), ohlc: true, historyComplete: true, now: Date.parse(last.d + "T20:00:00+08:00"), position: { side: "long", avg: last.c - 300, lots: 2, date: B[590].d, stopCurrent: Math.round(last.c - 100), stopSince: T(B[590].d, "10:00") } });
  const p2 = R.scoreStrategy.positionRisk; assert.ok(p2 && p2.costRiskNT > 0 && p2.giveBackNT > 0);
});

// ---------- 候選模型研究 ----------
test("qualityStudy：Purged Split 剔除跨進樣本外的重疊報酬；揭露樣本數、期間、缺值處理", () => {
  const s = S0(), ctx = E.prepare(B, s), ser = BT.series(E, ctx), st = V.qualityStudy(ctx, ser.SC, s, { horizon: 5 });
  assert.equal(st.purged, 5); assert.ok(st.samples.inSample > 0 && st.samples.outOfSample > 0);
  assert.ok(st.periods.inSample[1] < st.periods.outOfSample[0]); assert.match(st.missingPolicy, /略過/);
  assert.deepEqual(V.CAND_W, { rrNet: 35, heat: 20, supValid: 30, mom: 15 }, "研究不改正式／候選權重");
});
