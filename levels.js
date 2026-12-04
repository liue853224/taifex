/* 支撐壓力整合引擎（第三期第 5 階段）
 * 把前高前低、Pivot、均線、布林、AVWAP、成交量分布（日 K 低精度估算）、跳空缺口、整理區上下緣
 * 整合成候選價位，依 ATR 距離合併成區間，再計算歷史測試、反應幅度、量能確認與參考強度。
 * 只使用第 tc 根（最後一根已完成 K）以前的資料。強度是參考分數，不代表守住或突破的機率。 */
const Levels = (() => {
  const isNum = v => typeof v === "number" && isFinite(v);
  const r2 = x => (isNum(x) ? Math.round(x * 100) / 100 : null);
  const COST = { commission: 20, taxRate: 0.00002, slip: 1 };   // 每口單邊手續費（元）、期交稅率、滑價（點）
  const DEFAULTS = { mergeATR: 0.25, maxWidthATR: 1, lookback: 120, vpBars: 60, vpBinATR: 0.25, vpEstWeight: 0.5, touchATR: 0.1, reactATR: 1, reactBars: 5, maxZones: 6, boxBars: 15, boxATR: 3 };
  // 來源分組：同一組視為高度相關，不當作獨立證據
  const GROUP = { range: "structure", pivot: "structure", ma: "ma", bollMid: "ma", boll: "boll", avwap: "avwap", vp: "vp", gap: "gap", box: "box", opt: "options" };
  const GROUP_NAME = { structure: "價格結構（前高前低／Pivot）", ma: "均線（含布林中軌）", boll: "布林上下軌", avwap: "AVWAP", vp: "成交量分布（估算）", gap: "跳空缺口", box: "整理區", options: "選擇權 OI" };

  /** 日 K 低精度成交量分布：每根 K 的量平均分到最高～最低之間的價格格子 */
  /** 成交量分布。real：有逐筆／分價量資料時（目前沒有可驗證來源，一律 false）；否則用日 K 估算（每根 K 的量平均分到最高～最低價）。
   *  v4.3：檢查缺值、價格順序與邊界，並驗證「分配後總量＝原始總量」（量能守恆）；估算版標示低精度，強度計算時降權。 */
  function volumeProfile(ctx, tc, L) {
    const bars = ctx.bars, A = ctx.atr[tc], from = Math.max(0, tc - L.vpBars + 1), seg = bars.slice(from, tc + 1);
    if (!isNum(A) || !(A > 0) || !seg.length) return null;
    if (!seg.every(b => isNum(b.v) && b.v >= 0 && isNum(b.h) && isNum(b.l) && b.h >= b.l)) return null;   // 缺量、負量、高低價錯置 → 不估算
    let lo = Infinity, hi = -Infinity; for (const b of seg) { lo = Math.min(lo, b.l); hi = Math.max(hi, b.h); }
    const w = Math.max(A * L.vpBinATR, 1), nb = Math.max(1, Math.ceil((hi - lo) / w) || 1), vol = Array(nb).fill(0), bin = x => Math.max(0, Math.min(nb - 1, Math.floor((x - lo) / w)));
    for (const b of seg) { const a = bin(b.l), z = bin(b.h), per = b.v / (z - a + 1); for (let k = a; k <= z; k++) vol[k] += per; }
    const mid = k => lo + (k + 0.5) * w, tot = vol.reduce((x, y) => x + y, 0), src = seg.reduce((x, b) => x + b.v, 0);
    const conserved = Math.abs(tot - src) <= Math.max(1e-6, src * 1e-9);
    if (!(tot > 0)) return null;
    let poc = 0; vol.forEach((v, k) => { if (v > vol[poc]) poc = k; });
    let a = poc, z = poc, acc = vol[poc];   // 價值區：從 POC 往兩側擴到 70%
    while (acc < 0.7 * tot && (a > 0 || z < nb - 1)) { const up = z < nb - 1 ? vol[z + 1] : -1, dn = a > 0 ? vol[a - 1] : -1; if (up >= dn) acc += vol[++z]; else acc += vol[--a]; }
    const avg = tot / nb, hvn = [], lvn = [];
    for (let k = 1; k < nb - 1; k++) { if (k !== poc && vol[k] > vol[k - 1] && vol[k] >= vol[k + 1] && vol[k] > 1.3 * avg) hvn.push(mid(k)); if (vol[k] < vol[k - 1] && vol[k] <= vol[k + 1] && vol[k] < 0.5 * avg) lvn.push(r2(mid(k))); }
    return { poc: r2(mid(poc)), vah: r2(Math.min(hi, lo + (z + 1) * w)), val: r2(lo + a * w), hvn: hvn.map(r2), lvn, bins: vol.map((v, k) => ({ p: r2(mid(k)), v: Math.round(v) })), from: bars[from].d, to: bars[tc].d,
      real: false, approx: true, precision: "low", weight: L.vpEstWeight ?? 0.5, conserved, totalVolume: src, binWidth: r2(w),
      note: `以最近 ${seg.length} 根日 K 估算（每根 K 的量平均分配到最高～最低價），沒有逐筆資料，屬低精度估算；計算支撐壓力強度時只算 ${L.vpEstWeight ?? 0.5} 個獨立來源` };
  }


  function candidates(ctx, tc, L, extra) {
    const bars = ctx.bars, C = ctx.C, out = [], A = ctx.atr[tc] || 0;
    const add = (src, label, p, d) => { if (isNum(p)) out.push({ src, group: GROUP[src], label, p, d: d || null }); };
    // 前高、前低（20／60 日，只看已完成 K）
    for (const n of [20, 60]) { if (tc - n + 1 < 0) continue; let hi = -Infinity, lo = Infinity, hd, ld;
      for (let i = tc - n + 1; i <= tc; i++) { if (bars[i].h > hi) { hi = bars[i].h; hd = bars[i].d; } if (bars[i].l < lo) { lo = bars[i].l; ld = bars[i].d; } }
      add("range", `${n} 日最高`, hi, hd); add("range", `${n} 日最低`, lo, ld); }
    // 已確認 Pivot
    for (const p of ctx.piv.hs) if (p.confirmAt <= tc && p.i >= tc - L.lookback) add("pivot", "Pivot High", p.p, p.d);
    for (const p of ctx.piv.ls) if (p.confirmAt <= tc && p.i >= tc - L.lookback) add("pivot", "Pivot Low", p.p, p.d);
    // 均線、布林
    for (const n of [5, 10, 20, 60]) if (ctx.mas[n]) add("ma", `MA${n}`, ctx.mas[n][tc]);
    add("boll", "布林上軌", ctx.bu[tc]); add("boll", "布林下軌", ctx.bl[tc]);
    // AVWAP
    if (extra.avwap) for (const a of extra.avwap) if (isNum(a.value)) add("avwap", "AVWAP：" + a.label, a.value, a.d);
    // 成交量分布
    const vp = volumeProfile(ctx, tc, L);
    if (vp) { add("vp", "POC（估算）", vp.poc); add("vp", "VAH（估算）", vp.vah); add("vp", "VAL（估算）", vp.val); vp.hvn.forEach(h => add("vp", "高量區（估算）", h)); }
    // 未回補跳空缺口（最近 lookback 根）
    for (let i = Math.max(1, tc - L.lookback); i <= tc; i++) {
      const up = bars[i].l > bars[i - 1].h, dn = bars[i].h < bars[i - 1].l; if (!up && !dn) continue;
      const g0 = up ? bars[i - 1].h : bars[i].h, g1 = up ? bars[i].l : bars[i - 1].l; if (g1 - g0 < 0.2 * A) continue;
      let filled = false; for (let j = i + 1; j <= tc; j++) if (up ? bars[j].l <= g0 : bars[j].h >= g1) { filled = true; break; }
      if (!filled) { add("gap", `${up ? "向上" : "向下"}缺口上緣`, g1, bars[i].d); add("gap", `${up ? "向上" : "向下"}缺口下緣`, g0, bars[i].d); }
    }
    // 整理區上下緣：最近 40 根內，連續 boxBars 根的高低差 ≤ boxATR×ATR
    for (let e = tc; e >= Math.max(L.boxBars - 1, tc - 40); e--) {
      let hi = -Infinity, lo = Infinity; for (let i = e - L.boxBars + 1; i <= e; i++) { hi = Math.max(hi, bars[i].h); lo = Math.min(lo, bars[i].l); }
      if (A && hi - lo <= L.boxATR * A) { add("box", "整理區上緣", hi, bars[e].d); add("box", "整理區下緣", lo, bars[e].d); break; }
    }
    // 選擇權 OI 集中履約價（若有提供）
    for (const o of extra.options || []) add("opt", o.label, o.p);
    return { list: out.filter(c => isNum(c.p) && c.p > 0), vp };
  }

  function merge(list, A, mergeATR, maxWidthATR = 1) {   // 鏈式合併上限：一區總寬度不超過 maxWidthATR×ATR
    const s = [...list].sort((a, b) => a.p - b.p), zones = [], gap = Math.max(A * mergeATR, 1e-9), maxW = A * maxWidthATR;
    for (const c of s) { const z = zones[zones.length - 1]; if (z && c.p - z.hi <= gap && c.p - z.lo <= maxW) { z.items.push(c); z.hi = c.p; } else zones.push({ lo: c.p, hi: c.p, items: [c] }); }
    return zones.map(z => ({ lo: z.lo, hi: z.hi, center: z.items.reduce((a, c) => a + c.p, 0) / z.items.length, items: z.items }));
  }

  /** 歷史測試：區間（含 touchATR 容許）被碰觸的段落，與之後 reactBars 根內離開區間的最大幅度 */
  function tests(ctx, tc, z, side, L) {
    // 只計算價位「形成之後」的測試：有日期的來源（Pivot、前高前低、缺口、AVWAP 錨點）取最早日期；均線、布林等沒有形成日的來源才用整段回看
    const dated = z.items.map(c => c.d).filter(Boolean).sort(), fIdx = dated.length ? ctx.bars.findIndex(b => b.d > dated[0]) : -1;
    const bars = ctx.bars, A = ctx.atr[tc] || 1, tol = L.touchATR * A, from = Math.max(1, tc - L.lookback, fIdx > 0 ? fIdx : 0), eps = [];
    let inEp = false;
    for (let i = from; i <= tc; i++) {
      const touch = bars[i].l <= z.hi + tol && bars[i].h >= z.lo - tol;
      if (touch && !inEp) eps.push({ i }); inEp = touch;
    }
    for (const e of eps) {
      let best = 0; const end = Math.min(tc, e.i + L.reactBars);
      for (let j = e.i + 1; j <= end; j++)   // 從碰觸的下一根開始量反應：同一根 K 的高低點無法判斷先後 best = Math.max(best, side > 0 ? bars[j].h - z.hi : z.lo - bars[j].l);
      e.react = best / A; e.done = end - e.i >= Math.min(L.reactBars, 2);
      const va = ctx.volAvg[e.i]; e.volOk = isNum(va) && isNum(bars[e.i].v) ? bars[e.i].v >= 1.2 * va : null;
      e.effective = e.done && e.react >= L.reactATR; e.d = bars[e.i].d;
    }
    return eps;
  }

  function status(ctx, tc, z) {   // 最近 10 根內的突破／跌破／回測
    const C = ctx.C, bars = ctx.bars, from = Math.max(1, tc - 10);
    for (let j = tc; j >= from; j--) {
      if (C[j - 1] <= z.hi && C[j] > z.hi) { const ret = bars.slice(j + 1, tc + 1).some(b => b.l <= z.hi) && C[tc] > z.hi; return ret ? `突破後回測守穩（${bars[j].d} 突破）` : C[tc] > z.hi ? `${bars[j].d} 收盤突破` : `${bars[j].d} 突破後又跌回`; }
      if (C[j - 1] >= z.lo && C[j] < z.lo) { const ret = bars.slice(j + 1, tc + 1).some(b => b.h >= z.lo) && C[tc] < z.lo; return ret ? `跌破後反彈受阻（${bars[j].d} 跌破）` : C[tc] < z.lo ? `${bars[j].d} 收盤跌破` : `${bars[j].d} 跌破後又站回`; }
    }
    return null;
  }

  /** 主函式。ctx：Engine.prepare；tc：最後一根已完成 K；P：參考價（現價）；extra：{avwap, options} */
  function analyze(ctx, tc, P, s, extra = {}) {
    const L = { ...DEFAULTS, ...((s && s.levels) || {}) }, A = ctx.atr[tc];
    if (!isNum(A) || A <= 0) return { available: false, reason: "ATR 資料不足" };
    const { list, vp } = candidates(ctx, tc, L, extra);
    const zones = merge(list, A, L.mergeATR, L.maxWidthATR).map(z => {
      const side = z.hi < P ? 1 : z.lo > P ? -1 : 0;   // 1 支撐、-1 壓力、0 現價所在區
      const groups = [...new Set(z.items.map(c => c.group))];
      // v4.3：日 K 估算的成交量分布（POC／VAH／VAL／高量區）降權，只算部分獨立來源
      const nIndep = groups.length - (groups.includes("vp") && vp && !vp.real ? 1 - (vp.weight ?? 0.5) : 0);
      const eps = side === 0 ? [] : tests(ctx, tc, z, side, L), eff = eps.filter(e => e.effective), last = eps[eps.length - 1];
      const ageDays = last ? tc - last.i : null, reacts = eps.filter(e => e.done).map(e => e.react), vols = eps.map(e => e.volOk).filter(v => v != null);
      const part = {
        indep: 35 * Math.min(nIndep, 3) / 3,
        tests: 30 * Math.min(eff.length, 3) / 3,
        recency: ageDays == null ? 0 : ageDays <= 20 ? 15 : ageDays <= 60 ? 7.5 : 0,
        reaction: reacts.length ? 10 * Math.min(2, reacts.reduce((a, b) => a + b, 0) / reacts.length) / 2 : 0,
        volume: vols.length ? 10 * vols.filter(Boolean).length / vols.length : 0,
      };
      const strength = Math.round(Object.values(part).reduce((a, b) => a + b, 0));
      const dist = side > 0 ? P - z.hi : side < 0 ? z.lo - P : 0;
      return { type: side > 0 ? "support" : side < 0 ? "resistance" : "current", label: side > 0 ? "支撐" : side < 0 ? "壓力" : "現價所在區",
        lo: r2(z.lo), hi: r2(z.hi), center: r2(z.center), dist: r2(dist), distPct: r2(100 * dist / P), distATR: r2(dist / A),
        sources: z.items.map(c => ({ label: c.label, price: r2(c.p), group: GROUP_NAME[c.group], date: c.d })), groups: groups.map(g => GROUP_NAME[g]), independent: groups.length,
        tests: eps.length, effectiveTests: eff.length, lastTest: last ? last.d : null, avgReactATR: reacts.length ? r2(reacts.reduce((a, b) => a + b, 0) / reacts.length) : null,
        volConfirm: vols.length ? `${vols.filter(Boolean).length}/${vols.length}` : "—", status: status(ctx, tc, z),
        strength, strengthLabel: strength >= 60 ? "強" : strength >= 35 ? "中" : "弱", strengthParts: Object.fromEntries(Object.entries(part).map(([k, v]) => [k, r2(v)])) };
    });
    const sup = zones.filter(z => z.type === "support").sort((a, b) => b.hi - a.hi), res = zones.filter(z => z.type === "resistance").sort((a, b) => a.lo - b.lo), cur = zones.find(z => z.type === "current") || null;
    return { available: true, refPrice: r2(P), atr: r2(A), mergeATR: L.mergeATR, date: ctx.bars[tc].d,
      supports: sup.slice(0, L.maxZones), resistances: res.slice(0, L.maxZones), current: cur, volumeProfile: vp, candidates: list.length,
      missing: [extra.options && extra.options.length ? null : "選擇權各履約價 OI（尚無可驗證的官方資料來源）", vp ? null : "成交量分布（缺成交量）"].filter(Boolean),
      note: `候選價位相距 ≤ ${L.mergeATR}×ATR 合併為一區；強度＝獨立來源（35）＋有效測試（30）＋最近測試（15）＋反應幅度（10）＋量能確認（10），同組來源（例如 MA20 與布林中軌、前高與 Pivot High）只算一次。強度只是參考，不代表守住或突破的機率。` };
  }

  /** 風報比整合：最近有效支撐／壓力 → 停損、第一／第二目標。不會為了達到最低風報比而挑更遠的目標。 */
  function plan(Z, side, s, cost, entryIn) {
    if (!Z || !Z.available) return null;
    const A = Z.atr, buf = A * ((s.strategies && s.strategies.common && s.strategies.common.stopATR) ?? s.atr.stopMult), entry = isNum(entryIn) ? entryIn : Z.refPrice;
    const valid = z => z.strength >= 35 || z.effectiveTests >= 1;   // 「有效」：強度中以上或至少一次有效測試
    const below = [...Z.supports, ...(Z.current ? [Z.current] : [])].filter(z => z.hi < entry || (z === Z.current && z.lo < entry)).sort((a, b) => b.lo - a.lo);
    const above = [...Z.resistances, ...(Z.current ? [Z.current] : [])].filter(z => z.lo > entry || (z === Z.current && z.hi > entry)).sort((a, b) => a.hi - b.hi);
    let stopZ, t1, t2, stop, T1, T2;
    if (side > 0) {
      stopZ = below.find(valid); stop = stopZ ? stopZ.lo - buf : entry - 2 * A;   // v4.2：只用有效區（與 K 線圖一致）
      const tg = Z.resistances.filter(z => z.lo > entry && valid(z)); t1 = tg[0]; t2 = tg[1];
      T1 = t1 ? t1.lo : null; T2 = t2 ? t2.lo : null;   // 目標取壓力區下緣（保守）
    } else {
      stopZ = above.find(valid); stop = stopZ ? stopZ.hi + buf : entry + 2 * A;
      const tg = Z.supports.filter(z => z.hi < entry && valid(z)); t1 = tg[0]; t2 = tg[1];
      T1 = t1 ? t1.hi : null; T2 = t2 ? t2.hi : null;
    }
    let t1Fallback = null;
    if (T1 == null) { const k = (s.atr && s.atr.targetATR) || 3; T1 = entry + side * k * A; t1Fallback = `${side > 0 ? "上方" : "下方"}沒有${side > 0 ? "壓力" : "支撐"}區，以 ${k}×ATR 推估（與原本計畫相同規則）`; }
    // v4.3：取到跳動單位（保守方向，與即時計畫、回測共用 Backtest.roundPx）
    let BTp = null; try { BTp = typeof Backtest !== "undefined" ? Backtest : null; } catch (e) { BTp = null; }
    if (!BTp && typeof require === "function") { try { BTp = require("./backtest.js"); } catch (e) { BTp = null; } }
    if (BTp) { stop = BTp.roundPx(stop, side, "stop"); T1 = BTp.roundPx(T1, side, "target"); T2 = BTp.roundPx(T2, side, "target"); }
    const risk = (entry - stop) * side, rw = t => (t == null ? null : (t - entry) * side);
    const rr = (rwd, extra = 0) => (rwd == null || risk <= 0 ? null : r2((rwd - extra) / (risk + extra)));
    const cpts = cost ? cost.points : 0;
    // v4.3.1：淨風報比用共用 Backtest.netRR（與交易計畫、回測同一套），完整精度；沒有載入時退回點數近似
    const nrr = T => (T == null ? null : BTp && cost && cost.mult ? BTp.netRR({ side, entry, stop, target: T, mult: cost.mult, slip: cost.slip, commission: cost.commission, taxRate: cost.taxRate }) : rr(rw(T), cpts));
    return { side, entry: r2(entry), stop: r2(stop), buffer: r2(buf), stopZone: stopZ ? { lo: stopZ.lo, hi: stopZ.hi, strength: stopZ.strength } : null,
      stopWhy: stopZ ? `${side > 0 ? "支撐" : "壓力"}區 ${stopZ.lo}～${stopZ.hi}（強度 ${stopZ.strength}）${side > 0 ? "下緣 −" : "上緣 +"} ATR 緩衝 ${r2(buf)}` : "沒有有效支撐壓力區，暫用 2×ATR",
      target1: r2(T1), target2: r2(T2), t1Why: t1 ? `${side > 0 ? "壓力" : "支撐"}區 ${t1.lo}～${t1.hi}` : t1Fallback, t1Estimated: !t1, stopSource: stopZ ? "level" : "atr", targetSource: t1 ? "level" : "atr",
      t2Why: t2 ? `${side > 0 ? "壓力" : "支撐"}區 ${t2.lo}～${t2.hi}` : "沒有第二個區間",
      risk: r2(risk), reward1: r2(rw(T1)), reward2: r2(rw(T2)), rr1: rr(rw(T1)), rr2: rr(rw(T2)), rr1Net: nrr(T1), rr2Net: nrr(T2),
      costPoints: r2(cpts), lossPerLotTMF: risk > 0 ? Math.round(risk * 10 + (cost ? cost.tmfNT : 0)) : null,
      note: "第一目標＝最近的區間（即使很近也不跳過），取靠近進場價的一側（保守）；不會為了符合最低風報比而改用更遠的目標",
      tooClose: t1 && Math.abs(T1 - entry) < 0.5 * A ? `第一目標距進場價不到 0.5×ATR，空間有限` : null };
  }
  /** 一口來回成本（點數）：手續費×2＋期交稅×2＋滑價×2；mult 為每點價值 */
  function roundTripCost(price, mult, c) { const nt = 2 * c.commission + 2 * c.taxRate * price * mult + 2 * c.slip * mult; return { points: nt / mult, nt, tmfNT: 2 * c.commission + 2 * c.taxRate * price * 10 + 2 * c.slip * 10 }; }

  return { DEFAULTS, COST, GROUP_NAME, volumeProfile, candidates, merge, analyze, plan, roundTripCost };
})();
if (typeof module !== "undefined" && module.exports) module.exports = Levels;
