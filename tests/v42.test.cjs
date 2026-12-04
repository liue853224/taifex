// v4.2：停損生效時間、持倉統一用已保存停損、減碼改為轉弱警示、預設收盤判斷
const test = require("node:test"), assert = require("node:assert/strict");
const E = require("../engine.js"), V = require("../eval4.js"), PS = require("../positions.js");
const { walk2 } = require("./phase2.test.cjs");
const S0 = () => { const s = E.clone(E.DEFAULTS); s.volume.source = "futures"; return s; };
const B = walk2(700, 21).slice(0, 600).map(x => ({ ...x })), P = Math.round(B.at(-1).c), d = k => B[k].d, AT = (bars, s, extra = {}) => E.analyze({ bars, settings: s, ohlc: true, historyComplete: true, now: Date.parse(bars.at(-1).d + "T20:00:00+08:00"), ...extra });
// 進場後第 595 日曾跌到 P−3000；今天（599）才把停損上調到 P−2900
B[595].l = P - 3000;
const POS = (o = {}) => ({ side: "long", avg: P - 200, lots: 1, date: d(590), stopCurrent: P - 2900, ...o });
const keys = R => R.advice.conditions.map(c => c.key);

test("1. 今天提高停損，不因生效前的低點誤報觸發", () => {
  const R = AT(B, S0(), { position: POS({ stopSince: d(599) + "T14:30:00+08:00" }) });   // 今天收盤後才生效
  assert.ok(!keys(R).includes("stopHit"), JSON.stringify(R.advice.conditions)); assert.notEqual(R.advice.action, "exit");
});
test("2. 生效後確認跌破停損，正常提示", () => {
  const R = AT(B, S0(), { position: POS({ stopSince: d(592) + "T14:00:00+08:00" }) });   // 592 收盤後生效，595 跌破
  assert.ok(R.advice.conditions.some(c => c.key === "stopHit" && c.why.includes(d(595)))); assert.equal(R.advice.action, "exit"); assert.equal(R.plan.signal, "出場");
  const R2 = AT(B, S0(), { position: POS({ stopCurrent: P + 10, stopSince: d(599) + "T14:00:00+08:00" }) });   // 現價已低於停損
  assert.ok(keys(R2).includes("stopHit"));
});
test("3. 缺少生效時間，或只有日 K 無法判斷當日先後 → 無法確認", () => {
  const R = AT(B, S0(), { position: POS() });
  assert.ok(R.advice.conditions.some(c => c.key === "stopHistUnknown" && /歷史觸發無法確認/.test(c.why))); assert.ok(!keys(R).includes("stopHit"));
  const R2 = AT(B, S0(), { position: POS({ stopSince: d(595) + "T10:30:00+08:00" }) });   // 生效時間在跌破當天盤中
  assert.ok(R2.advice.conditions.some(c => c.key === "stopUnknown" && /無法判斷/.test(c.why))); assert.equal(R2.plan.signal, "無法確認");
  const s4 = S0(); s4.v4.decisionModel = "v4"; assert.equal(AT(B, s4, { position: POS({ stopSince: d(595) + "T10:30:00+08:00" }) }).plan.signal, "無法確認");
});
test("4. 持倉時總覽、交易規劃與出場判斷都用同一個已保存停損", () => {
  for (const dm of ["v3", "v4"]) {
    const s = S0(); s.v4.decisionModel = dm; const R = AT(B, s, { position: POS({ stopSince: d(599) + "T14:30:00+08:00" }) });
    assert.equal(R.plan.stop.method, "saved"); assert.equal(R.plan.stop.price, P - 2900); assert.equal(R.position.stop.current, P - 2900); assert.equal(R.plan.stop.alternatives.length, 0);
  }
  // 沒有保存停損：顯示未設定，ATR 推算值不當成已生效停損
  const R = AT(B, S0(), { position: POS({ stopCurrent: null, atr: 200 }) });
  assert.equal(R.plan.stop.price, null); assert.equal(R.position.stop.current, null); assert.ok(keys(R).includes("noStop")); assert.ok(!keys(R).includes("stopHit"));
  assert.ok(R.plan.stopAdjust && /未生效/.test(R.plan.stopAdjust.why));
  // 空單：只顯示已保存資訊，不套用多單停損公式
  const Rs = AT(B, S0(), { position: { side: "short", avg: P + 50, lots: 1, date: d(595), stopCurrent: P + 400, stopSince: d(595) + "T09:00:00+08:00" } });
  assert.equal(Rs.plan.stop.price, P + 400); assert.equal(Rs.plan.stopAdjust, null); assert.equal(Rs.plan.signal, "空單持倉"); assert.equal(Rs.position.structStop, undefined);
});
test("5. 停損調整建議在人工採用前不影響真實持倉；採用後從採用時間起生效", () => {
  const s = S0(); s.scoreStrategy.trailATR = 1;
  const st0 = PS.open(PS.empty(), { product: "TMF", side: "long", lots: 1, avg: P - 200, openedAt: d(590) + "T10:00:00+08:00", stop: { method: "manual", initial: P - 2900 } }).store;
  const pos = st0.positions[0]; assert.equal(pos.stop.currentSince, d(590) + "T10:00:00+08:00");
  const before = JSON.stringify(st0), R = AT(B, s, { position: PS.toEngine(pos) });
  assert.equal(JSON.stringify(st0), before); assert.equal(R.plan.stop.price, P - 2900);
  if (R.plan.stopAdjust) assert.notEqual(R.plan.stopAdjust.price, R.plan.stop.price);
  const now = d(599) + "T14:30:00+08:00", st1 = PS.edit(st0, pos.id, { stop: { current: P - 1000 } }, { now }).store;
  assert.equal(st1.positions[0].stop.currentSince, now); assert.equal(st0.positions[0].stop.current, P - 2900);
  const st2 = PS.edit(st1, pos.id, { stop: { current: P - 1000, currentSince: d(596) + "T09:00:00+08:00" } }).store;   // 使用者指定生效時間
  assert.equal(st2.positions[0].stop.currentSince, d(596) + "T09:00:00+08:00");
  const st3 = PS.edit(st2, pos.id, { lots: 1 }).store; assert.equal(st3.positions[0].stop.currentSince, d(596) + "T09:00:00+08:00", "沒改停損時不變");
});
test("6. 原減碼條件只產生轉弱警示，不指定口數", () => {
  const s = S0(), base = { ts: 40, regime: { state: "多頭衰退" }, life: { stage: "趨勢延續", ch5: -10 }, quality: { bias20Pct: 50 } };
  const h = V.decideHold(base, s); assert.equal(h.signal, "轉弱警示"); assert.equal(h.warnOnly, true); assert.ok(!("lots" in h));
  assert.equal(V.decideHold({ ...base, regime: {}, life: { stage: "動能衰退" }, quality: { bias20Pct: 99 } }, s).signal, "轉弱警示");
  assert.equal(V.decideHold({ ...base, stopHit: true }, s).signal, "出場");
  assert.equal(V.decideHold({ ...base, unreliable: true }, s).signal, "無法確認");
  // 掃描整段歷史：任何持倉日都不會輸出「減碼」
  const s4 = S0(); s4.v4.decisionModel = "v4"; const all = walk2(700, 21);
  for (let i = 460; i < 700; i += 12) { const b = all.slice(0, i + 1), R = AT(b, s4, { position: { side: "long", avg: b.at(-1).c, lots: 1, date: b.at(-5).d, stopCurrent: b.at(-1).c - 3000, stopSince: b.at(-5).d + "T09:00:00+08:00" } });
    assert.notEqual(R.plan.signal, "減碼"); assert.notEqual(R.v4.decision.signal, "減碼"); }
});
test("7. 新安裝預設收盤判斷；舊設定保留", () => {
  assert.equal(E.DEFAULTS.scoreStrategy.useLive, false); assert.equal(E.migrate(null).scoreStrategy.useLive, false);
  assert.equal(E.migrate({ version: 3, scoreStrategy: { entry: 20, exit: 10, stopATR: 2, useLive: true } }).scoreStrategy.useLive, true);
  assert.equal(E.migrate({ version: 3, scoreStrategy: { useLive: false } }).scoreStrategy.useLive, false);
  assert.equal(E.migrate({ version: 3, weights: {} }).scoreStrategy.useLive, true, "舊設定沒寫這個欄位 → 沿用當時預設（盤中）");
  // 盤中判斷時標示
  const s = S0(); s.scoreStrategy.useLive = true; const last = B.at(-1).d, nd = E.nextTradingDays(last, 1)[0];
  const BC = B.map(x => ({ ...x, contract: "202612" })), q = { price: P * 1.005, open: P, high: P * 1.01, low: P * 0.999, ref: P, volume: 5e4, date: nd.replace(/-/g, ""), time: "100000", contract: "202612" };   // v4.3.1：已核對報價
  const R = E.analyze({ bars: BC, quote: q, session: "day", settings: s, now: Date.parse(nd + "T10:00:00+08:00"), ohlc: true, historyComplete: true });
  assert.equal(R.plan.basis, "live"); assert.ok(R.plan.pending.some(x => /盤中暫時訊號/.test(x))); assert.ok(R.scoreStrategy.closeDate && R.plan.dataTime.includes(nd));
  const Rc = E.analyze({ bars: BC, quote: q, session: "day", settings: S0(), now: Date.parse(nd + "T10:00:00+08:00"), ohlc: true, historyComplete: true });
  assert.equal(Rc.plan.basis, "close");
});
test("8. 零口數阻擋、過期資料防護、空單限制仍正常", () => {
  let long = null; const all = walk2(700, 21);
  for (let i = 699; i > 450 && !long; i -= 3) { const b = all.slice(0, i + 1), R = AT(b, S0()); if (R.advice.action === "long") long = b; }
  assert.ok(long); const s = S0(); s.risk.maxLossNT = 1; assert.notEqual(AT(long, s).plan.signal, "買進");
  const st = AT(long, S0(), { now: Date.parse(E.addDays(long.at(-1).d, 9) + "T10:00:00+08:00"), quote: { price: long.at(-1).c, date: long.at(-1).d.replace(/-/g, ""), time: "133000" } });
  assert.notEqual(st.plan.signal, "買進");
  const sh = AT(long, S0(), { position: { side: "short", avg: 1, lots: 1 } }); assert.equal(sh.plan.signal, "空單持倉"); assert.equal(sh.plan.position, "short");
});
test("9. 風報比試算的預設停損與目標，用 K 線圖同一套「有效」支撐壓力區", () => {
  const R = AT(B, S0()), Z = R.levels.zones, ok = z => z.strength >= 35 || z.effectiveTests >= 1, p = R.long.plan, A = R.indicators.atr;
  assert.equal(p.basis, "zones"); assert.ok(p.pivot && p.pivot.stop != null, "舊 Pivot 版保留作比較");
  const sup = [...Z.supports, ...(Z.current ? [Z.current] : [])].filter(ok).filter(z => z.lo < p.entry).sort((a, b) => b.lo - a.lo)[0];
  // v4.3：停損與目標取到跳動單位（多單都往下，保守）
  if (sup) assert.equal(p.stop, Math.floor(sup.lo - A * 0.5 + 1e-9), `${p.stop} vs ${sup.lo}`); else assert.match(p.stopWhy, /沒有有效支撐/);
  const res = [...Z.resistances, ...(Z.current ? [Z.current] : [])].filter(ok).filter(z => z.lo > p.entry).sort((a, b) => a.lo - b.lo)[0];
  if (res) assert.equal(p.target, Math.floor(res.lo + 1e-9)); else assert.match(p.tgtWhy, /沒有有效壓力/);
  const R2 = E.analyze({ bars: B, settings: S0(), ohlc: true, historyComplete: true, now: Date.parse(B.at(-1).d + "T20:00:00+08:00"), overrides: { stop: P - 500, target: P + 1500 } });
  assert.equal(R2.long.plan.stopWhy, "自訂"); assert.equal(R2.long.plan.rr, 3);
});
test("10. 綜合決策的支撐壓力依據可切換；新安裝預設有效區，舊設定保留波段高低點", () => {
  assert.equal(E.DEFAULTS.v4.levelSource, "zones"); assert.equal(E.migrate(null).v4.levelSource, "zones");
  assert.equal(E.migrate({ version: 3, v4: { levelSource: "zones" } }).v4.levelSource, "zones");
  assert.equal(E.migrate({ version: 3, v4: { levelSource: "swing" } }).v4.levelSource, "swing");
  assert.equal(E.migrate({ version: 3, v4: { trendModel: "v3" } }).v4.levelSource, "swing", "舊設定沒有此欄位 → 沿用當時的波段高低點");
  const bad = S0(); bad.v4.levelSource = "x"; assert.ok(E.validate(bad).some(e => /支撐壓力依據/.test(e)));
  const s = S0(); s.v4.decisionModel = "v4"; s.v4.levelSource = "swing"; const R1 = AT(B, s); s.v4.levelSource = "zones"; const R2 = AT(B, s);
  assert.equal(R1.v4.quality.levelSource, "swing"); assert.equal(R2.v4.quality.levelSource, "zones");
  const Z = R2.levels.zones, ok = z => z.strength >= 35 || z.effectiveTests >= 1, A = R2.v4.quality.atr;
  const sup = [...Z.supports, ...(Z.current ? [Z.current] : [])].filter(ok).filter(z => z.lo < R2.v4.quality.price).sort((a, b) => b.lo - a.lo)[0];
  if (sup) assert.equal(R2.v4.quality.stop, Math.floor(sup.lo - 0.5 * A + 1e-9))   // v4.3：停損取到跳動單位（多單往下）; else assert.equal(R2.v4.quality.stop, null);
  assert.equal(R2.plan.stop.price, R2.v4.quality.stop, "交易計畫採用的技術停損跟著切換");
});
test("11. 盤中報價沒有成交量時，AVWAP 與 OBV 仍有數值（沿用最後完成 K）", () => {
  const nd = E.nextTradingDays(B.at(-1).d, 1)[0], s = S0();
  const q = v => ({ price: P + 10, open: P, high: P + 20, low: P - 5, ref: P, volume: v, date: nd.replace(/-/g, ""), time: "100000" });
  const R = E.analyze({ bars: B, quote: q(null), session: "day", settings: s, now: Date.parse(nd + "T10:00:00+08:00"), ohlc: true });
  assert.ok(R.tech.avwap.lines.length && R.tech.avwap.lines.every(x => x.value != null), "AVWAP 不可整條空白");
  assert.match(R.tech.avwap.note, /盤中報價沒有成交量/); assert.ok(R.tech.momentum.obv && R.tech.momentum.obv.value != null);
  // 歷史大部分缺量（例如沒有量的備援資料）→ 明確標示無法計算
  const B2 = B.map(b => ({ ...b, v: null })), R2 = AT(B2, s);
  assert.ok(R2.tech.avwap.lines.every(x => x.value == null)); assert.match(R2.tech.avwap.note, /缺成交量/);
});

test("評分快速回升提醒：只提醒、預設開啟、設定驗證", () => {
  const E = require("../engine.js");
  const d = E.DEFAULTS.scoreStrategy;
  assert.strictEqual(d.jumpAlert, true); assert.strictEqual(d.jumpDays, 3); assert.strictEqual(d.jumpRise, 50);
  const s = E.clone(E.DEFAULTS); s.scoreStrategy.jumpDays = 0; s.scoreStrategy.jumpRise = 5;
  const errs = E.validate(s).join("|"); assert.ok(errs.includes("快速回升比較天數") && errs.includes("快速回升分數"));
  const m = E.migrate({ version: 3, scoreStrategy: { entry: 20, exit: 10 } }); assert.strictEqual(m.scoreStrategy.jumpAlert, true);
});
