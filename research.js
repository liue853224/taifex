/* 台指期評價系統 v4.0 — 統計驗證工具（因子相關性、消融測試、分數與未來報酬、MFE/MAE、市場狀態績效、基準比較、成本壓力）
 * 全部只做描述統計，不把分數轉成勝率；樣本數不足時標記低可信度。 */
const Research = (() => {
  const isNum = v => typeof v === "number" && isFinite(v);
  const r2 = v => (v == null || !isFinite(v) ? null : Math.round(v * 100) / 100);
  const LOW_N = 30;
  const med = a => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y), m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
  const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const quant = (a, q) => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(q * b.length))]; };

  function pearson(x, y) {
    const p = []; for (let i = 0; i < x.length; i++) if (isNum(x[i]) && isNum(y[i])) p.push([x[i], y[i]]);
    if (p.length < 10) return { r: null, n: p.length };
    const mx = mean(p.map(v => v[0])), my = mean(p.map(v => v[1])); let a = 0, b = 0, c = 0;
    for (const [u, v] of p) { a += (u - mx) * (v - my); b += (u - mx) ** 2; c += (v - my) ** 2; }
    return { r: b && c ? r2(a / Math.sqrt(b * c)) : null, n: p.length };
  }
  const rank = a => { const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]), r = Array(a.length); let i = 0;
    while (i < idx.length) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; const avg = (i + j) / 2 + 1; for (let k = i; k <= j; k++) r[idx[k][1]] = avg; i = j + 1; } return r; };
  function spearman(x, y) {
    const p = []; for (let i = 0; i < x.length; i++) if (isNum(x[i]) && isNum(y[i])) p.push([x[i], y[i]]);
    if (p.length < 10) return { r: null, n: p.length };
    return pearson(rank(p.map(v => v[0])), rank(p.map(v => v[1])));
  }
  /** 5.1 因子相關係數矩陣（只用回測期間、只用有資料的日子）。group：可選的分組（例如市場狀態） */
  function corrMatrix(FS, keys, idxs, hi = 0.7) {
    const col = k => idxs.map(i => (FS[i] && FS[i][k] && FS[i][k].available ? FS[i][k].score : null));
    const cols = Object.fromEntries(keys.map(k => [k, col(k)])), P = [], S = [], high = [];
    for (const a of keys) { const rp = [], rs = []; for (const b of keys) { const p = pearson(cols[a], cols[b]), sp = spearman(cols[a], cols[b]); rp.push(p.r); rs.push(sp.r);
      if (a < b && ((isNum(p.r) && Math.abs(p.r) >= hi) || (isNum(sp.r) && Math.abs(sp.r) >= hi))) high.push({ a, b, pearson: p.r, spearman: sp.r, n: p.n }); } P.push(rp); S.push(rs); }
    return { keys, pearson: P, spearman: S, high, n: idxs.length, threshold: hi, note: "相關係數高不代表應刪除，需搭配消融測試" };
  }
  function corrByRegime(FS, keys, idxs, REG, hi) {
    const g = {}; for (const i of idxs) { const st = REG[i] && REG[i].state; if (st) (g[st] = g[st] || []).push(i); }
    return Object.entries(g).filter(([, v]) => v.length >= 20).map(([st, v]) => ({ state: st, n: v.length, high: corrMatrix(FS, keys, v, hi).high }));
  }

  /** 5.3 分數區間 × 未來 N 日報酬（％；分母用當時實際價位）。side：-1 時為做空方向調整後報酬 */
  function forwardStats(ctx, X, idxs, o = {}) {
    const C = ctx.C, bars = ctx.bars, AD = ctx.AD, H = o.horizons || [1, 3, 5, 10, 20], side = o.side || 1;
    const B = o.buckets || [[-100, -60], [-60, -20], [-20, 20], [20, 60], [60, 100.01]];
    const out = B.map(([a, b]) => ({ range: [a, Math.min(b, 100)], label: `${a}～${Math.min(b, 100)}`, h: H.map(h => ({ h, rets: [], mfe: [], mae: [] })) }));
    for (const i of idxs) {
      const x = X[i]; if (!isNum(x)) continue; const k = B.findIndex(([a, b]) => x >= a && x < b); if (k < 0) continue;
      const base = C[i] - (AD[i] || 0);
      H.forEach((h, hi) => { if (i + h > ctx.last) return; let mx = -Infinity, mn = Infinity; for (let j = i + 1; j <= i + h; j++) { mx = Math.max(mx, bars[j].h); mn = Math.min(mn, bars[j].l); }
        const cell = out[k].h[hi], ret = (C[i + h] - C[i]) / base * 100 * side;
        cell.rets.push(ret); cell.mfe.push((side > 0 ? mx - C[i] : C[i] - mn) / base * 100); cell.mae.push((side > 0 ? C[i] - mn : mx - C[i]) / base * 100); });
    }
    for (const b of out) b.h = b.h.map(c => ({ h: c.h, n: c.rets.length, mean: r2(mean(c.rets)), median: r2(med(c.rets)), up: c.rets.length ? r2(100 * c.rets.filter(v => v > 0).length / c.rets.length) : null,
      mfe: r2(mean(c.mfe)), mae: r2(mean(c.mae)), lowN: c.rets.length < LOW_N }));
    return { side, horizons: H, buckets: out, note: "描述統計：分數未經校準，不能直接當成勝率；未來報酬期間重疊，樣本並非獨立" };
  }

  /** 5.4 每筆交易的 MFE／MAE（點數與 ATR 倍數）、停損後回升、出場後續漲 */
  function excursions(ctx, trades, REG) {
    const bars = ctx.bars, idx = d => bars.findIndex(b => b.d === d), rows = [];
    for (const t of trades) {
      const a = idx(t.entryDate), b = idx(t.exitDate); if (a < 0 || b < 0) continue;
      const adj = bars[a].adj || 0, ep = t.entryPrice + adj, A = ctx.atr[a - 1] || ctx.atr[a];
      let mx = -Infinity, mn = Infinity; for (let j = a; j <= b; j++) { mx = Math.max(mx, bars[j].h); mn = Math.min(mn, bars[j].l); }
      const xp = t.exitPrice + (bars[b].adj || 0); let after = -Infinity; for (let j = b + 1; j <= Math.min(ctx.last, b + 10); j++) after = Math.max(after, bars[j].h);
      const stopped = /停損/.test(t.reason || "");
      rows.push({ entryDate: t.entryDate, net: t.net, reason: t.reason, regime: REG && REG[a - 1] ? REG[a - 1].state : null, mfe: r2(mx - ep), mae: r2(ep - mn), mfeATR: r2((mx - ep) / A), maeATR: r2((ep - mn) / A),
        stopped, recovered: stopped && isFinite(after) ? after >= ep : null, runAfterATR: !stopped && isFinite(after) ? r2((after - xp) / A) : null });
    }
    const st = rows.filter(r => r.stopped), ex = rows.filter(r => !r.stopped && r.runAfterATR != null), win = rows.filter(r => r.net > 0);
    const byReg = {}; for (const r of win) if (r.regime) (byReg[r.regime] = byReg[r.regime] || []).push(r.maeATR);
    return { rows, n: rows.length, avgMfeATR: r2(mean(rows.map(r => r.mfeATR))), avgMaeATR: r2(mean(rows.map(r => r.maeATR))),
      stopRecoverPct: st.length ? r2(100 * st.filter(r => r.recovered).length / st.length) : null, stops: st.length,
      runAfterATR: r2(mean(ex.map(r => r.runAfterATR))), exits: ex.length,
      stopByRegime: Object.entries(byReg).map(([k, v]) => ({ state: k, n: v.length, maeATR80: r2(quant(v, 0.8)), lowN: v.length < 10 })),
      note: "停損範圍候選＝獲利交易 MAE 的第 80 百分位（ATR 倍數），樣本少時僅供參考" };
  }

  /** 5.5 依進場時的市場狀態／波動高低分組統計交易 */
  function regimePerf(ctx, trades, REG) {
    const bars = ctx.bars, atrPct = i => ctx.pctAt(ctx.atr.map((a, k) => (isNum(a) ? a / (ctx.C[k] - (ctx.AD[k] || 0)) : null)), i), g = {};
    const add = (k, t) => { (g[k] = g[k] || []).push(t); };
    for (const t of trades) { const a = bars.findIndex(b => b.d === t.signalDate); if (a < 0) continue; const st = REG[a] && REG[a].state;
      if (st) { add("狀態：" + st, t); const d = REG[a].dir; add(d > 0 ? "多頭行情" : d < 0 ? "空頭行情" : st === "跌深反彈" ? "跌深反彈" : st === "初步反轉" ? "趨勢反轉" : "盤整行情", t); }
      const p = atrPct(a); if (isNum(p)) add(p >= 70 ? "高波動" : p <= 30 ? "低波動" : "一般波動", t); }
    return Object.entries(g).map(([k, v]) => { const net = v.reduce((a, t) => a + t.net, 0), gp = v.filter(t => t.net > 0).reduce((a, t) => a + t.net, 0), gl = -v.filter(t => t.net < 0).reduce((a, t) => a + t.net, 0);
      return { group: k, n: v.length, net: Math.round(net), win: r2(100 * v.filter(t => t.net > 0).length / v.length), pf: gl ? r2(gp / gl) : null, exp: Math.round(net / v.length), lowN: v.length < 10 }; })
      .sort((a, b) => a.group.localeCompare(b.group));
  }

  /** 由因子分數重算總分（消融測試用：把某個因子的權重設 0） */
  function rescore(ctx, FS, weights, enabled, keyF) {
    const n = ctx.n, SC = Array(n).fill(null), COV = Array(n).fill(null), RAW = Array(n).fill(null), KEY = Array(n).fill(null);
    for (let i = 0; i < n; i++) { const F = FS[i]; if (!F) continue; let num = 0, den = 0, all = 0;
      for (const k of Object.keys(weights)) { const w = weights[k] || 0; if (!w || !enabled[k] || !F[k]) continue; all += w; if (F[k].available) { num += F[k].score * w; den += w; } }
      SC[i] = den ? r2(100 * num / den) : null; RAW[i] = all && den ? r2(100 * num / all) : null; COV[i] = all ? r2(den / all * 100) : 0; KEY[i] = keyF.filter(k => weights[k] && enabled[k] && F[k] && !F[k].available); }
    return { SC, COV, RAW, KEY };
  }
  const pick = m => ({ net: m.netPnL, win: m.winRate, mdd: m.maxDD, pf: m.profitFactor, exp: m.expectancy, n: m.trades, ret: m.totalReturn, calmar: m.maxDD ? r2(m.netPnL / m.maxDD) : null });
  /** 5.2 因子消融：逐一把因子權重設 0（其餘不動），用同一套 v3 規則回測 */
  function ablation(BT, ctx, ser, cfg) {
    const s = ctx.s, keys = Object.keys(s.weights).filter(k => s.weights[k] > 0 && s.enabled[k]), keyF = ["weekly", "structure"];
    const run = W => { const r = rescore(ctx, ser.FS, W, s.enabled, keyF); const x = BT.simulate(ctx, null, r.SC, { ...cfg, COV: r.COV, RAW: r.RAW, KEY: r.KEY }); return x.error ? null : pick(x.metrics); };
    const base = run(s.weights), rows = keys.map(k => { const m = run({ ...s.weights, [k]: 0 }); return { key: k, ...m, dNet: m && base ? m.net - base.net : null, dMdd: m && base ? m.mdd - base.mdd : null }; });
    return { base, rows, note: "移除後淨利下降、回撤上升 → 該因子有獨立貢獻；差距小則貢獻不明顯（單一期間結果，需搭配樣本外）" };
  }
  /** 綜合決策的回測設定：與即時決策相同的進場閘門、技術停損、目標（只用於風報比）、結構出場；減碼規則尚未定義，不回測 */
  function comboCfg(base, V4S) {
    return { ...base, scoreStopATR: 0, COV: V4S.COV, RAW: V4S.RAW, KEY: V4S.KEY, GATE: V4S.GATE, GSTOP: V4S.GSTOP, GTGT: V4S.GTGT, GMINRR: base.rrMin,
      exits: { ...(base.exits || {}), structureExit: true, trailATR: 0 } };
  }
  /** 5.6 基準比較：持有轉倉、MA20、MA60、v3 評分、v4 綜合決策（同期間、同成本、同資金） */
  function benchmarks(BT, ctx, ser, V4S, cfg) {
    const maSC = N => ctx.C.map((c, i) => (isNum(ctx.mas[N][i]) ? (c > ctx.mas[N][i] ? 100 : -100) : null));
    const base = { ...cfg, scoreCross: false };
    const list = [
      ["持續持有並轉倉", BT.simulate(ctx, null, ser.SC, { ...base, mode: "buyhold", scoreStopATR: 0 })],
      ["MA20 趨勢（站上買、跌破出）", BT.simulate(ctx, null, maSC(20), { ...base, scoreEntry: 50, scoreExitThr: 0, scoreStopATR: 0 })],
      ["MA60 趨勢（站上買、跌破出）", BT.simulate(ctx, null, maSC(60), { ...base, scoreEntry: 50, scoreExitThr: 0, scoreStopATR: 0 })],
      ["評分門檻策略（預設）", BT.simulate(ctx, null, ser.SC, { ...base, COV: ser.COV, RAW: ser.RAW, KEY: ser.KEY })],
    ];
    if (V4S) list.push([`綜合決策（實驗性，${V4S.model === "v4c" ? "候選趨勢模型" : "八因子"}；進場＋技術停損＋評分與結構出場，未含減碼）`, BT.simulate(ctx, null, V4S.TS, comboCfg(base, V4S))]);
    if (V4S && V4S.model === "v4c") list.push(["候選趨勢模型＋評分門檻", BT.simulate(ctx, null, V4S.TS, { ...base, COV: V4S.COV, RAW: V4S.RAW, KEY: V4S.KEY })]);
    const keys = ["hold", "ma20", "ma60", "score", "combo", "cand"];
    return list.map(([name, r], k) => ({ name, key: keys[k], ...(r.error ? { error: r.error } : pick(r.metrics)), trades: r.error ? [] : r.trades, lowN: !r.error && r.metrics.trades < LOW_N }));
  }
  /** 成本壓力：滑價 ×1／×2／×3、手續費 ×2 */
  function costStress(BT, ctx, SCx, cfg, extra) {
    return [[1, 1], [2, 1], [3, 1], [1, 2], [3, 2]].map(([ks, kc]) => { const r = BT.simulate(ctx, null, SCx, { ...cfg, ...extra, slip: cfg.slip * ks, commission: cfg.commission * kc });
      return { slip: r2(cfg.slip * ks), commission: cfg.commission * kc, ...(r.error ? { error: r.error } : pick(r.metrics)) }; });
  }
  /** 前段（參數選擇）／後段（最終測試）分開報告 */
  /** 時間切分（前 70％／後 30％）：預設參數不是在前段挑出來的，所以這只是「不同時期的穩定性」，不是獨立的樣本外驗證 */
  function splitPerf(BT, ctx, SCx, cfg, extra, frac = 0.7) {
    const a = cfg.from, b = cfg.to, m = Math.floor(a + (b - a) * frac);
    const r1 = BT.simulate(ctx, null, SCx, { ...cfg, ...extra, to: m }), r2_ = BT.simulate(ctx, null, SCx, { ...cfg, ...extra, from: m + 1 });
    return { cut: ctx.bars[m].d, first: r1.error ? { error: r1.error } : pick(r1.metrics), last: r2_.error ? { error: r2_.error } : pick(r2_.metrics) };
  }

  return { comboCfg, LOW_N, pearson, spearman, corrMatrix, corrByRegime, forwardStats, excursions, regimePerf, rescore, ablation, benchmarks, costStress, splitPerf };
})();
if (typeof module !== "undefined") module.exports = Research;
