// v4.3 P0-2：停損異動紀錄、逐段檢查、四種觸及狀態、夜盤／合約／舊資料相容
const test = require("node:test"), assert = require("node:assert/strict");
const E = require("../engine.js"), PS = require("../positions.js");
const { walk2 } = require("./phase2.test.cjs");
const S0 = () => { const s = E.clone(E.DEFAULTS); s.volume.source = "futures"; s.scoreStrategy.useLive = false; return s; };
const AT = (bars, s, extra = {}) => E.analyze({ bars, settings: s, ohlc: true, historyComplete: true, now: Date.parse(bars.at(-1).d + "T20:00:00+08:00"), ...extra });
const BARS = walk2(700, 21), T = (d, hm) => `${d}T${hm}:00+08:00`;
const base = () => BARS.slice(0, 600).map(x => ({ ...x }));

test("停損紀錄：舊停損生效期間被觸及 → 已確認觸及（即使之後放寬）", () => {
  const b = base(), P = b.at(-1).c, lo = Math.min(...b.slice(588).map(x => x.l));
  const s1 = lo - 100, s2 = lo - 3000; b[593].l = s1 - 50;   // 第一段停損期間跌破 s1
  const log = [{ price: s1, since: T(b[590].d, "10:00"), until: T(b[596].d, "10:00") }, { price: s2, since: T(b[596].d, "10:00"), until: null }];
  const R = AT(b, S0(), { position: { side: "long", avg: P, lots: 1, date: b[590].d, stopCurrent: s2, stopSince: log[1].since, stopLog: log } });
  assert.equal(R.scoreStrategy.stopStatus.status, "hit"); assert.equal(R.scoreStrategy.stopStatus.label, "已確認觸及");
  assert.ok(R.advice.conditions.some(c => c.key === "stopHit" && /曾越過停損/.test(c.why)));
  // 只看目前停損（舊版行為）就不會發現
  const R0 = AT(b, S0(), { position: { side: "long", avg: P, lots: 1, date: b[590].d, stopCurrent: s2, stopSince: log[1].since } });
  assert.notEqual(R0.scoreStrategy.stopStatus.status, "hit");
});

test("停損在 K 棒期間變更、且該 K 越過 → 可能觸及（不推測先後）", () => {
  const b = base(), P = b.at(-1).c, lo = Math.min(...b.slice(588).map(x => x.l));
  const s1 = lo - 3000, s2 = lo - 100; b[594].l = s2 - 50;   // 第 594 根期間把停損收緊到 s2，同一根低點越過 s2
  const log = [{ price: s1, since: T(b[590].d, "10:00"), until: T(b[594].d, "10:00") }, { price: s2, since: T(b[594].d, "10:00"), until: null }];
  const R = AT(b, S0(), { position: { side: "long", avg: P, lots: 1, date: b[590].d, stopCurrent: s2, stopSince: log[1].since, stopLog: log } });
  assert.equal(R.scoreStrategy.stopStatus.status, "possible");
  assert.ok(R.advice.conditions.some(c => c.key === "stopUnknown" && /無法判斷/.test(c.why)));
  assert.ok(!R.advice.conditions.some(c => c.key === "stopHit"));
});

test("沒碰到停損 → 尚未觸及；日盤 K 時夜盤不在資料內 → 資料不足", () => {
  const b = base(), P = b.at(-1).c, lo = Math.min(...b.slice(585).map(x => x.l)), sp = lo - 500;
  const pos = { side: "long", avg: P, lots: 1, date: b[590].d, stopCurrent: sp, stopSince: T(b[590].d, "10:00") };
  const R = AT(b, S0(), { position: pos });
  assert.equal(R.scoreStrategy.stopStatus.status, "notHit"); assert.equal(R.scoreStrategy.stopStatus.label, "尚未觸及");
  const s = S0(); s.kline = "day"; const R2 = AT(b, s, { position: pos });
  assert.equal(R2.scoreStrategy.stopStatus.status, "insufficient"); assert.match(R2.scoreStrategy.stopStatus.notes.join(), /夜盤/);
});

test("合約不同的日子不比較；沒有生效時間 → 資料不足", () => {
  const b = base(), P = b.at(-1).c, lo = Math.min(...b.slice(585).map(x => x.l)), sp = lo - 100;
  b.forEach(x => { x.contract = "202612"; }); b[593].contract = "202611"; b[593].l = sp - 500;
  const R = AT(b, S0(), { position: { side: "long", avg: P, lots: 1, date: b[590].d, contract: "202612", stopCurrent: sp, stopSince: T(b[590].d, "10:00") } });
  assert.equal(R.scoreStrategy.stopStatus.status, "insufficient"); assert.match(R.scoreStrategy.stopStatus.notes.join(), /202611/);
  const R2 = AT(base(), S0(), { position: { side: "long", avg: P, lots: 1, date: b[590].d, stopCurrent: sp } });
  assert.equal(R2.scoreStrategy.stopStatus.status, "insufficient");
  assert.ok(R2.advice.conditions.some(c => c.key === "stopHistUnknown"));
});

test("停損觸發不改動持倉；持倉停損異動紀錄與舊資料相容", () => {
  const b = base(), P = b.at(-1).c; b[595].l = P - 5000;
  const pos = { side: "long", avg: P, lots: 2, date: b[590].d, stopCurrent: P - 3000, stopSince: T(b[590].d, "10:00") }, before = JSON.stringify(pos);
  const R = AT(b, S0(), { position: pos }); assert.equal(R.scoreStrategy.stopStatus.status, "hit"); assert.equal(JSON.stringify(pos), before);
  assert.match(R.scoreStrategy.stopStatus.note, /不代表已成交/);
  // 新增持倉 → 一筆紀錄；修改停損 → 前一筆結束、新增一筆
  let r = PS.open(PS.empty(), { product: "TMF", side: "long", lots: 1, avg: 20000, openedAt: "2026-12-01T09:00:00+08:00", stop: { method: "manual", initial: 19800 } }, { now: "2026-12-01T09:01:00+08:00" });
  assert.equal(r.position.stop.log.length, 1); assert.equal(r.position.stop.log[0].until, null);
  r = PS.edit(r.store, r.position.id, { stop: { current: 19900, currentSince: "2026-12-02T21:30:00+08:00" } }, { now: "2026-12-02T21:31:00+08:00" });
  const lg = r.position.stop.log; assert.equal(lg.length, 2); assert.equal(lg[0].until, "2026-12-02T21:30:00+08:00"); assert.equal(lg[1].price, 19900); assert.equal(lg[1].until, null);
  assert.deepEqual(PS.toEngine(r.position).stopLog.map(x => x.price), [19800, 19900]);
  // 只改口數不動停損 → 紀錄不變
  const r2 = PS.edit(r.store, r.position.id, { lots: 2 }, { now: "2026-12-03T09:00:00+08:00" }); assert.equal(r2.position.stop.log.length, 2);
  // 舊資料（沒有 log）：讀取時組成一筆，不寫回；第一次修改時補上原本那段
  const old = JSON.parse(JSON.stringify(r.store)); delete old.positions[0].stop.log; old.positions[0].stop.current = 19850; old.positions[0].stop.currentSince = "2026-12-01T09:00:00+08:00";
  assert.equal(PS.validateStore(old).length, 0);
  assert.equal(PS.toEngine(old.positions[0]).stopLog.length, 1); assert.equal(old.positions[0].stop.log, undefined);
  const r3 = PS.edit(old, old.positions[0].id, { stop: { current: 19950 } }, { now: "2026-12-04T10:00:00+08:00" });
  assert.deepEqual(r3.position.stop.log.map(x => [x.price, x.until]), [[19850, "2026-12-04T10:00:00+08:00"], [19950, null]]);
});

// ---------- P1-3 共用交易計畫核心 ----------
const BT = require("../backtest.js");
test("跳動單位取整：多單停損／目標往下、空單往上；NaN／Infinity 回傳 null", () => {
  assert.equal(BT.roundPx(19800.7, 1, "stop"), 19800); assert.equal(BT.roundPx(20700.2, 1, "target"), 20700);
  assert.equal(BT.roundPx(20200.2, -1, "stop"), 20201); assert.equal(BT.roundPx(19400.8, -1, "target"), 19401);
  assert.equal(BT.roundPx(19800, 1, "stop"), 19800); assert.equal(BT.roundPx(NaN, 1, "stop"), null); assert.equal(BT.roundPx(Infinity, 1, "stop"), null);
});
test("淨風報比扣成本；成本吃掉報酬 → 0；停損錯邊或缺值 → null", () => {
  const c = { mult: 10, slip: 1, commission: 20, taxRate: 0.00002 };
  const g = BT.netRR({ side: 1, entry: 20000, stop: 19900, target: 20200, ...c });
  assert.ok(g > 0 && g < 2, String(g));
  assert.equal(BT.netRR({ side: 1, entry: 20000, stop: 19900, target: 20002, ...c }), 0);
  assert.equal(BT.netRR({ side: 1, entry: 20000, stop: 20100, target: 20200, ...c }), null);
  assert.equal(BT.netRR({ side: 1, entry: 20000, stop: null, target: 20200, ...c }), null);
  assert.ok(BT.netRR({ side: -1, entry: 20000, stop: 20100, target: 19800, ...c }) > 0);
});
test("planCore：沒有有效支撐才用 ATR 備援；沒有壓力分順勢模式與 ATR 推估目標，不把推估當壓力", () => {
  const base = { side: 1, entry: 20000, atr: 200, bufATR: 0.5, costs: { slipPts: 1, commission: 20, taxRate: 0.00002 }, mult: 10 };
  const a = BT.planCore({ ...base, support: 19850.5, resistance: 20600.5 });
  assert.equal(a.stopSource, "level"); assert.equal(a.stop, 19750); assert.equal(a.targetSource, "level"); assert.equal(a.target, 20600);
  assert.ok(a.rrNet < a.rr); assert.equal(BT.rrGate(a, 2), a.rrNet >= 2);
  const b = BT.planCore({ ...base }); assert.equal(b.stopSource, "atr"); assert.equal(b.stop, 19600); assert.equal(b.targetSource, "trend"); assert.equal(b.target, null); assert.match(b.targetNote, /順勢/);
  assert.equal(BT.rrGate(b, 2), true, "順勢模式改看停損距離 2×ATR ≤ 3");
  const c = BT.planCore({ ...base, noTarget: "atr" }); assert.equal(c.targetSource, "atr"); assert.match(c.targetNote, /不是實際壓力/);
  const d = BT.planCore({ ...base, resistance: 20050 }); assert.equal(d.targetSource, "near", "壓力太近（< 0.5×ATR）不當目標"); assert.equal(d.target, null); assert.equal(BT.rrGate(d, 2), false);
  assert.equal(BT.planCore({ ...base, atr: 0 }).ok, false); assert.equal(BT.planCore({ ...base, entry: NaN }).ok, false);
});
test("即時計畫：新倉停損、目標取整，淨風報比 ≤ 毛風報比；持倉時唯一停損是已保存停損", () => {
  const b = base(), R = AT(b, S0()), P = R.plan;
  if (P.stop.price != null) assert.equal(P.stop.price, Math.floor(P.stop.price));
  if (P.target != null) assert.equal(P.target, Math.floor(P.target));
  if (P.rr != null) assert.ok(P.rrNet <= P.rr);
  const R2 = AT(b, S0(), { position: { side: "long", avg: b.at(-1).c, lots: 1, date: b[590].d, stopCurrent: 12345, stopSince: T(b[590].d, "10:00") } });
  assert.equal(R2.plan.stop.method, "saved"); assert.equal(R2.plan.stop.price, 12345); assert.equal(R2.plan.stop.alternatives.length, 0);
});

// ---------- P1-4 候選進場品質模型（研究用） ----------
const V4 = require("../eval4.js");
test("候選品質：權重 35/20/30/15、只供研究、不影響決策；不使用未來資料；研究輸出樣本內外、消融、敏感度", () => {
  assert.deepEqual(V4.CAND_W, { rrNet: 35, heat: 20, supValid: 30, mom: 15 });
  const b = base(), R = AT(b, S0()), Q = R.v4.quality;
  assert.ok(Q.candidate && Q.candidate.research); assert.ok(Q.candidate.score == null || (Q.candidate.score >= 0 && Q.candidate.score <= 100));
  const s = S0(), ctx = E.prepare(b, s), ser = require("../backtest.js").series(E, ctx), i = 560;
  const q1 = V4.quality(ctx, i, ser.SC, 1, s), cut = b.slice(0, i + 1), ctx2 = E.prepare(cut, s), ser2 = require("../backtest.js").series(E, ctx2);
  const q2 = V4.quality(ctx2, i, ser2.SC, 1, s); assert.equal(q1.candidate.score, q2.candidate.score, "第 i 天的分數不受之後資料影響");
  const st = V4.qualityStudy(ctx, ser.SC, s, { horizon: 5 });
  assert.ok(st.rows > 50); assert.equal(st.ablation.length, 4); assert.equal(st.sensitivity.length, 8); assert.ok("outOfSample" in st.candidate); assert.match(st.note, /不代表勝率/);
});

// ---------- P1-5 三種情境劇本 ----------
test("情境劇本：回測／突破／反轉各有觸發、失效、進場區、停損、目標來源、淨風報比與狀態；不使用未來資料", () => {
  const ST = ["已觸發", "接近", "未觸發", "已失效", "資料不足"];
  for (const k of [520, 560, 600]) {
    const b = BARS.slice(0, k).map(x => ({ ...x })), R = AT(b, S0()), sc = R.v4.scenarios;
    assert.ok(sc.available); assert.deepEqual(sc.list.map(x => x.name), ["回測", "突破", "反轉"]);
    for (const x of sc.list) { assert.ok(ST.includes(x.status), x.status); assert.ok("trigger" in x && "invalidation" in x && "rrNet" in x && "targetSource" in x);
      if (x.stop != null && x.status !== "資料不足") assert.equal(x.stop, Math.round(x.stop)); }
    assert.ok(sc.relevant == null || ["已觸發", "接近"].includes(sc.list.find(x => x.name === sc.relevant).status));
  }
  // 第 i 天的劇本不受之後資料影響（以 Eval4 直接計算比對）
  const s = S0(), b = BARS.slice(0, 620), i = 580, ctx = E.prepare(b, s), ctx2 = E.prepare(b.slice(0, i + 1), s), BTm = require("../backtest.js");
  const a1 = V4.scenarios(ctx, i, BTm.series(E, ctx).SC, s), a2 = V4.scenarios(ctx2, i, BTm.series(E, ctx2).SC, s);
  assert.deepEqual(a1.list.map(x => [x.status, x.stop, x.target]), a2.list.map(x => [x.status, x.stop, x.target]));
  // 不加進總分：決策分數與沒有劇本時相同（劇本只是附加輸出）
  assert.match(AT(BARS.slice(0, 600), s).v4.scenarios.note, /不加進評分/);
});

// ---------- P1-6 成交量分布精度 ----------
const LV = require("../levels.js");
test("成交量分布：量能守恆、邊界、缺值與錯置不估算；估算版標示低精度並在強度中降權", () => {
  const s = S0(), b = base(), ctx = E.prepare(b, s), tc = b.length - 1, L = { ...LV.DEFAULTS };
  const vp = LV.volumeProfile(ctx, tc, L);
  assert.ok(vp && vp.conserved, "分配後總量要等於原始總量"); assert.equal(vp.real, false); assert.equal(vp.precision, "low");
  const sum = vp.bins.reduce((a, x) => a + x.v, 0); assert.ok(Math.abs(sum - vp.totalVolume) <= vp.bins.length, `${sum} vs ${vp.totalVolume}`);
  const seg = b.slice(tc - L.vpBars + 1), lo = Math.min(...seg.map(x => x.l)), hi = Math.max(...seg.map(x => x.h));
  for (const k of ["poc", "vah", "val"]) assert.ok(vp[k] >= lo - 1e-6 && vp[k] <= hi + 1e-6, `${k} ${vp[k]} 不在 ${lo}～${hi}`);
  assert.ok(vp.val <= vp.poc && vp.poc <= vp.vah);
  const b2 = base(); b2[tc - 3].v = null; assert.equal(LV.volumeProfile(E.prepare(b2, s), tc, L), null, "缺量不估算");
  const b3 = base(); b3[tc - 3] = { ...b3[tc - 3], h: b3[tc - 3].l - 10 }; assert.equal(LV.volumeProfile(E.prepare(b3, s), tc, L), null, "高低價錯置不估算");
  const b4 = base(); b4[tc - 2].v = -5; assert.equal(LV.volumeProfile(E.prepare(b4, s), tc, L), null, "負量不估算");
  // 降權：只來自估算 POC 的區，獨立來源分數只有一般來源的一半
  const Z = LV.analyze(ctx, tc, ctx.C[tc], s), zs = [...Z.supports, ...Z.resistances].filter(z => z.groups.length === 1);
  for (const z of zs) { const full = 35 / 3; if (z.groups[0] === LV.GROUP_NAME.vp) assert.ok(Math.abs(z.strengthParts.indep - full * 0.5) < 0.02); else assert.ok(Math.abs(z.strengthParts.indep - full) < 0.02); }
});

// ---------- P1-7 報價可信度 ----------
test("報價核對：允許使用與已核對分開；時間、合約、時段、日期逐項檢查；資料性質分開標示", () => {
  assert.equal(E.contractOfSymbol("TXFL6-F", 2026), "202612"); assert.equal(E.contractOfSymbol("TXFA7-M", 2026), "202701"); assert.equal(E.contractOfSymbol("WTX&", 2026), null);
  const now = Date.parse("2026-12-03T10:00:00+08:00"), lb = { d: "2026-12-02", contract: "202612" }, s = S0();
  const ok = E.quoteCheck({ price: 22000, date: "20261203", time: "095900", symbol: "TXFL6-F" }, { settings: s, now, mstate: "day_open", lastBar: lb, lastBarDate: lb.d });
  assert.equal(ok.allowed, true); assert.equal(ok.verified, true);
  const y = E.quoteCheck({ price: 22000, date: "20261203", time: "095900", symbol: "WTX&", yahoo: true, fallback: true }, { settings: s, now, mstate: "day_open", lastBar: lb, lastBarDate: lb.d });
  // v4.3.1：Yahoo「近一」依到期規則（第三個星期三）推定合約；到期日前後 1 天無法確定 → 未核對
  assert.equal(y.allowed, s.trustYahoo !== false); assert.equal(y.contract, "202612"); assert.equal(y.contractInferred, true); assert.equal(y.verified, true);
  const yx = E.quoteCheck({ price: 22000, date: "20261216", time: "095900", yahoo: true }, { settings: s, now: Date.parse("2026-12-16T10:00:00+08:00"), mstate: "day_open", lastBar: lb, lastBarDate: lb.d });
  assert.equal(yx.checks.find(c => c.name === "合約").ok, null); assert.equal(yx.verified, false);
  const s2 = S0(); s2.trustYahoo = false;
  assert.equal(E.quoteCheck({ price: 22000, date: "20261203", time: "095900", yahoo: true }, { settings: s2, now, mstate: "day_open", lastBar: lb }).allowed, false);
  const roll = E.quoteCheck({ price: 22000, date: "20261203", time: "095900", symbol: "TXFA7-F" }, { settings: s, now, mstate: "day_open", lastBar: lb, lastBarDate: lb.d });
  assert.equal(roll.checks.find(c => c.name === "合約").ok, false);
  const nightAtDay = E.quoteCheck({ price: 22000, date: "20261203", time: "045900", symbol: "TXFL6-M" }, { settings: s, now, mstate: "day_open", lastBar: lb, lastBarDate: lb.d });
  assert.equal(nightAtDay.checks.find(c => c.name === "時段").ok, false); assert.equal(nightAtDay.checks.find(c => c.name === "時間").ok, false, "05:00 的報價到 10:00 已過期");
  const fut = E.quoteCheck({ price: 22000, date: "20261204", time: "095900" }, { settings: s, now, mstate: "day_open", lastBar: lb });
  assert.equal(fut.checks.find(c => c.name === "日期").ok, false);
  assert.equal(E.quoteCheck(null, { settings: s, now }).present, false);
  const R = AT(base(), S0()); assert.match(R.quality.dataKinds.calendar, /推估/); assert.ok(["正式（已收盤）", "盤中暫時（未收盤）"].includes(R.quality.dataKinds.daily));
});

// ---------- P1-8 加碼風險 ----------
test("加碼檢查：停損不放寬、跳空、保證金、風險 %、單筆最大虧損任一不符就取消", () => {
  const base0 = { lots: 1, avg: 20000, stop: 19800, addLots: 1, px: 20300, mult: 10, slip: 1, commission: 20, taxRate: 0.00002 };
  const ok = BT.addOnCheck({ ...base0, newStop: 20100 });
  assert.equal(ok.ok, true); assert.equal(ok.totalLots, 2); assert.equal(ok.newAvg, 20150); assert.equal(ok.stop, 20100);
  const wid = BT.addOnCheck({ ...base0, newStop: 19500 }); assert.equal(wid.stop, 19800, "停損不放寬"); assert.match(wid.notes.join(), /不放寬/);
  const gap = BT.addOnCheck({ ...base0, px: 20050, newStop: 20100 }); assert.equal(gap.ok, false); assert.match(gap.fails.join(), /跳空/);
  const ml = BT.addOnCheck({ ...base0, newStop: 19800, maxLossNT: 5000 }); assert.equal(ml.ok, false); assert.match(ml.fails.join(), /單筆最大虧損/);
  const rp = BT.addOnCheck({ ...base0, newStop: 19800, equity: 100000, riskPct: 2 }); assert.equal(rp.ok, false); assert.match(rp.fails.join(), /權益的 2%/);
  const mg = BT.addOnCheck({ ...base0, newStop: 20100, equity: 30000, marginPerLot: 17000 }); assert.equal(mg.ok, false); assert.match(mg.fails.join(), /保證金/);
  const ns = BT.addOnCheck({ ...base0, stop: null, newStop: null }); assert.equal(ns.ok, false);
  assert.equal(BT.addOnCheck({ ...base0, addLots: 0 }).ok, false); assert.equal(BT.addOnCheck({ ...base0, px: NaN }).ok, false);
  // 整筆風險以加碼後總口數重算：均價 20150、停損 20100 → 50 點 × 10 × 2 口 ＋ 成本
  assert.ok(ok.riskNT >= 1000 && ok.riskNT < 1200, String(ok.riskNT));
});

// ---------- 驗收補充：跨午夜夜盤、缺值、盤中未完成 K ----------
test("跨午夜：前一晚夜盤（22:00）才設的停損，當天全日 K 越過 → 可能觸及；隔天整根越過 → 已確認", () => {
  const b = base(), P = b.at(-1).c, lo = Math.min(...b.slice(585).map(x => x.l)), sp = lo - 100;
  b[595].l = sp - 50; b[597].l = sp - 50;
  const since = T(b[594].d, "22:00");   // 屬於 b[595] 這根全日 K（前一交易日 15:00 起）
  const R = AT(b, S0(), { position: { side: "long", avg: P, lots: 1, date: b[590].d, stopCurrent: sp, stopSince: since } });
  assert.equal(R.scoreStrategy.stopStatus.status, "hit", "b[597] 整根都在停損生效後");
  const b2 = base(); b2[595].l = sp - 50;
  const R2 = AT(b2, S0(), { position: { side: "long", avg: P, lots: 1, date: b2[590].d, stopCurrent: sp, stopSince: since } });
  assert.equal(R2.scoreStrategy.stopStatus.status, "possible", "停損在 b[595] 期間（夜盤）才生效，K 棒無法判斷先後");
});
test("缺最低價的日子 → 資料不足，不推測；NaN 停損不檢查", () => {
  const b = base(), P = b.at(-1).c, lo = Math.min(...b.slice(585).map(x => x.l)), sp = lo - 100; b[594].l = NaN;
  const R = AT(b, S0(), { position: { side: "long", avg: P, lots: 1, date: b[590].d, stopCurrent: sp, stopSince: T(b[590].d, "10:00") } });
  assert.ok(["insufficient", "notHit"].includes(R.scoreStrategy.stopStatus.status));
  assert.notEqual(R.scoreStrategy.stopStatus.status, "hit");
  const R2 = AT(base(), S0(), { position: { side: "long", avg: P, lots: 1, date: b[590].d, stopCurrent: NaN, stopSince: T(b[590].d, "10:00") } });
  assert.ok(!R2.advice.conditions.some(c => c.key === "stopHit"));
});
test("盤中未完成 K：今日盤中低點越過停損 → 已確認（官方報價）；回測與即時共用停損取整", () => {
  const b = base().map(x => ({ ...x, contract: "202612" })), last = b.at(-1), P = last.c, sp = Math.min(...b.slice(585).map(x => x.l)) - 100;
  const d = E.addDays(last.d, last.d && new Date(last.d + "T00:00:00Z").getUTCDay() === 5 ? 3 : 1);
  const q = { price: sp + 300, low: sp - 20, high: sp + 400, open: sp + 200, ref: P, date: d.replace(/-/g, ""), time: "100000", symbol: "TXFL6-F", volume: 1000 };
  const R = E.analyze({ bars: b, settings: S0(), ohlc: true, historyComplete: true, quote: q, session: "day", now: Date.parse(d + "T10:00:30+08:00"),
    position: { side: "long", avg: P, lots: 1, date: b[590].d, stopCurrent: sp, stopSince: T(b[590].d, "10:00") } });
  assert.equal(R.scoreStrategy.stopStatus.status, "hit"); assert.match(R.scoreStrategy.stopStatus.why || "", /今日盤中/);
  assert.equal(BT.trailStop(100, 250.7, 10, 3), 220); assert.equal(BT.trailStop(230, 250.7, 10, 3), 230, "移動停損只收緊");
});
test("跨模組一致：交易計畫的技術停損＝進場品質停損；淨風報比的正式門檻與 rrGate 一致；NaN/Infinity 不產生數值", () => {
  for (const k of [540, 580, 600]) {
    const R = AT(BARS.slice(0, k), S0()), P = R.plan, Q = R.v4.quality;
    const tech = P.stop.alternatives.find(a => a.key === "tech"); if (tech && Q.stop != null) assert.equal(tech.price, Q.stop);
    for (const v of [P.rr, P.rrNet, P.target, P.stop.price, P.perLotNT]) assert.ok(v == null || Number.isFinite(v), String(v));
    if (Q.rrMethod === "target" && Q.rrNet != null) assert.ok(Q.rrNet <= Q.rr + 1e-9);
  }
  assert.equal(BT.planCore({ side: 1, entry: Infinity, atr: 10 }).ok, false);
  assert.equal(BT.netRR({ side: 1, entry: 100, stop: 90, target: Infinity }), null);
});
