/* 台指期多空判斷 — 補充技術指標（ADX／DMI、OBV、RSI、KD、CCI、Williams %R、Parabolic SAR、AVWAP、背離）
 * 全部只用日 K OHLCV，每個陣列第 i 筆只用第 i 根（含）以前的資料。預設不加入多空總分。 */
const Indicators = (() => {
  const isNum = v => typeof v === "number" && isFinite(v);
  const r2 = v => (v == null || !isFinite(v) ? null : Math.round(v * 100) / 100);
  const DEFAULTS = {
    adx: { n: 14, t1: 20, t2: 25, t3: 40, t4: 60 },
    rsi: { n: 14, ob: 70, os: 30 },
    kd: { n: 9, k: 3, d: 3, hi: 80, lo: 20, dullDays: 3 },
    cci: { n: 20 },
    wr: { n: 14, ob: -20, os: -80 },
    sar: { af: 0.02, max: 0.2 },
    obv: { ma: 20 },
    div: { lookback: 3, maxGap: 60, recent: 20 },
    avwap: { swingHigh: true, swingLow: true, hi60: true, lo60: true, breakout: true, bigBar: true, month: true, quarter: true, custom: "" },
  };

  /** Wilder 平滑：第一個值為前 n 筆簡單平均，之後 x = x_prev − x_prev/n + v/n（以平均值形式）。 */
  function wilder(vals, n, start) {
    const o = Array(vals.length).fill(null); let s = 0, c = 0, prev = null;
    for (let i = start; i < vals.length; i++) {
      const v = vals[i]; if (!isNum(v)) continue;
      if (prev == null) { s += v; c++; if (c === n) { prev = s / n; o[i] = prev; } }
      else { prev = (prev * (n - 1) + v) / n; o[i] = prev; }
    }
    return o;
  }
  /** ADX／DMI（Wilder）：+DM、−DM、TR 以 Wilder 平滑；+DI = 100·sm(+DM)/sm(TR)；DX = 100·|+DI−−DI|/(+DI+−DI)；ADX = Wilder 平滑 DX。 */
  function adx(bars, n) {
    const L = bars.length, pdm = Array(L).fill(null), mdm = Array(L).fill(null), tr = Array(L).fill(null);
    for (let i = 1; i < L; i++) {
      const up = bars[i].h - bars[i - 1].h, dn = bars[i - 1].l - bars[i].l;
      pdm[i] = up > dn && up > 0 ? up : 0; mdm[i] = dn > up && dn > 0 ? dn : 0;
      tr[i] = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
    }
    const sp = wilder(pdm, n, 1), sm = wilder(mdm, n, 1), st = wilder(tr, n, 1);
    const pdi = Array(L).fill(null), mdi = Array(L).fill(null), dx = Array(L).fill(null);
    for (let i = 0; i < L; i++) if (isNum(st[i]) && st[i] > 0) { pdi[i] = 100 * sp[i] / st[i]; mdi[i] = 100 * sm[i] / st[i]; const s = pdi[i] + mdi[i]; dx[i] = s > 0 ? 100 * Math.abs(pdi[i] - mdi[i]) / s : 0; }
    const first = dx.findIndex(isNum), ax = first < 0 ? Array(L).fill(null) : wilder(dx, n, first);
    return { pdi, mdi, adx: ax };
  }
  /** RSI（Wilder）：平均漲幅與平均跌幅以 Wilder 平滑；RSI = 100 − 100/(1+RS)。 */
  function rsi(C, n) {
    const L = C.length, g = Array(L).fill(null), l = Array(L).fill(null);
    for (let i = 1; i < L; i++) { const d = C[i] - C[i - 1]; g[i] = Math.max(d, 0); l[i] = Math.max(-d, 0); }
    const ag = wilder(g, n, 1), al = wilder(l, n, 1);
    return C.map((_, i) => (isNum(ag[i]) && isNum(al[i]) ? (al[i] === 0 ? (ag[i] === 0 ? 50 : 100) : 100 - 100 / (1 + ag[i] / al[i])) : null));
  }
  /** KD（台灣慣用）：RSV = (C − 最低 L_n)/(最高 H_n − 最低 L_n)×100；K = (1−1/k)·K前 + (1/k)·RSV；D = (1−1/d)·D前 + (1/d)·K；起始 K、D = 50。 */
  function kd(bars, n, kp, dp) {
    const L = bars.length, K = Array(L).fill(null), D = Array(L).fill(null); let k = 50, d = 50;
    for (let i = n - 1; i < L; i++) {
      let hh = -Infinity, ll = Infinity; for (let j = i - n + 1; j <= i; j++) { hh = Math.max(hh, bars[j].h); ll = Math.min(ll, bars[j].l); }
      const rsv = hh > ll ? (bars[i].c - ll) / (hh - ll) * 100 : 50;
      k = (1 - 1 / kp) * k + rsv / kp; d = (1 - 1 / dp) * d + k / dp; K[i] = k; D[i] = d;
    }
    return { K, D };
  }
  /** CCI = (TP − SMA(TP,n)) / (0.015 × 平均絕對偏差)，TP = (H+L+C)/3。 */
  function cci(bars, n) {
    const L = bars.length, tp = bars.map(b => (b.h + b.l + b.c) / 3), o = Array(L).fill(null);
    for (let i = n - 1; i < L; i++) { let s = 0; for (let j = i - n + 1; j <= i; j++) s += tp[j]; const m = s / n; let md = 0; for (let j = i - n + 1; j <= i; j++) md += Math.abs(tp[j] - m); md /= n; o[i] = md > 0 ? (tp[i] - m) / (0.015 * md) : 0; }
    return o;
  }
  /** Williams %R = (最高 H_n − C)/(最高 H_n − 最低 L_n) × −100，範圍 −100～0。 */
  function willr(bars, n) {
    return bars.map((b, i) => { if (i < n - 1) return null; let hh = -Infinity, ll = Infinity; for (let j = i - n + 1; j <= i; j++) { hh = Math.max(hh, bars[j].h); ll = Math.min(ll, bars[j].l); } return hh > ll ? (hh - b.c) / (hh - ll) * -100 : -50; });
  }
  /** OBV：收盤漲 +量、跌 −量、平不變。 */
  function obv(bars) {
    const o = Array(bars.length).fill(null); let v = 0, ok = true;
    // 缺成交量的那根（例如盤中報價沒有量、或個別日資料缺漏）不加不減，延續前一天的 OBV；大部分日子都缺量時才整條不算
    let miss = 0, done = 0;
    for (let i = 0; i < bars.length; i++) { const has = isNum(bars[i].v); if (!bars[i].partial) { done++; if (!has) miss++; } if (i > 0 && has) v += bars[i].c > bars[i - 1].c ? bars[i].v : bars[i].c < bars[i - 1].c ? -bars[i].v : 0; o[i] = v; }
    ok = done > 0 && miss / done <= 0.05;
    return ok ? o : Array(bars.length).fill(null);
  }
  /** Parabolic SAR（Wilder）：加速因子 af 起、每創新極值 +af、上限 max；SAR 不得進入前兩根 K 的區間；價格穿越 SAR 即翻轉。 */
  function sar(bars, af0, afMax) {
    const L = bars.length, o = Array(L).fill(null), dir = Array(L).fill(null); if (L < 3) return { sar: o, dir };
    let up = bars[1].c >= bars[0].c, s = up ? bars[0].l : bars[0].h, ep = up ? bars[1].h : bars[1].l, af = af0;
    o[1] = s; dir[1] = up ? 1 : -1;
    for (let i = 2; i < L; i++) {
      s = s + af * (ep - s);
      if (up) { s = Math.min(s, bars[i - 1].l, bars[i - 2].l); if (bars[i].l < s) { up = false; s = ep; ep = bars[i].l; af = af0; } else if (bars[i].h > ep) { ep = bars[i].h; af = Math.min(afMax, af + af0); } }
      else { s = Math.max(s, bars[i - 1].h, bars[i - 2].h); if (bars[i].h > s) { up = true; s = ep; ep = bars[i].h; af = af0; } else if (bars[i].l < ep) { ep = bars[i].l; af = Math.min(afMax, af + af0); } }
      o[i] = s; dir[i] = up ? 1 : -1;
    }
    return { sar: o, dir };
  }
  const sma = (a, n) => a.map((_, i) => { if (i < n - 1) return null; let s = 0; for (let j = i - n + 1; j <= i; j++) { if (!isNum(a[j])) return null; s += a[j]; } return s / n; });

  /** 一次算好所有陣列，並建立 AVWAP 用的前綴和（典型價 × 量）。 */
  function compute(ctx) {
    const bars = ctx.bars, s = ctx.s, I = { ...DEFAULTS, ...(s.indicators || {}) }, C = ctx.C, n = bars.length;
    const A = adx(bars, I.adx.n), R = rsi(C, I.rsi.n), K = kd(bars, I.kd.n, I.kd.k, I.kd.d), CC = cci(bars, I.cci.n), W = willr(bars, I.wr.n), O = obv(bars), S = sar(bars, I.sar.af, I.sar.max);
    // AVWAP 前綴和：缺量的 K（盤中報價沒有量、個別日缺漏）以 0 量計，等於沿用之前的 AVWAP；
    // 以前只要任何一根缺量（包括盤中那根）整條 AVWAP 就變成空白，這裡改成只在已完成 K 缺量超過 5% 時才不算
    const cpv = Array(n), cv = Array(n); let a = 0, b = 0, miss = 0, done = 0;
    for (let i = 0; i < n; i++) { const v = bars[i].v; if (!bars[i].partial) { done++; if (!isNum(v)) miss++; } const tp = (bars[i].h + bars[i].l + bars[i].c) / 3; a += tp * (isNum(v) ? v : 0); b += isNum(v) ? v : 0; cpv[i] = a; cv[i] = b; }
    const volOk = done > 0 && miss / done <= 0.05, liveNoVol = n > 0 && !!bars[n - 1].partial && !isNum(bars[n - 1].v);
    return { I, adx: A, rsi: R, kd: K, cci: CC, wr: W, obv: O, obvMa: sma(O, I.obv.ma), sar: S, cpv, cv, volOk, volMissing: miss, liveNoVol };
  }
  /** 從錨定點 a 到 i 的 AVWAP（典型價近似）。 */
  function avwapAt(X, a, i) { if (!X.volOk || a > i) return null; const v = X.cv[i] - (a > 0 ? X.cv[a - 1] : 0); return v > 0 ? (X.cpv[i] - (a > 0 ? X.cpv[a - 1] : 0)) / v : null; }

  /** 在第 i 根時「已知」的錨定點（不使用之後才確認的高低點）。 */
  function anchorsAt(ctx, X, i, tc) {
    const bars = ctx.bars, out = [], I = X.I.avwap, A = ctx.atr[tc] || 0;
    const push = (key, label, idx) => { if (idx != null && idx >= 0 && idx <= i) out.push({ key, label, i: idx, d: bars[idx].d, price: bars[idx].c }); };
    if (I.swingHigh) { const p = ctx.piv.hs.filter(q => q.confirmAt <= tc).slice(-1)[0]; if (p) push("swingHigh", "最近確認波段高點", p.i); }
    if (I.swingLow) { const p = ctx.piv.ls.filter(q => q.confirmAt <= tc).slice(-1)[0]; if (p) push("swingLow", "最近確認波段低點", p.i); }
    const from = Math.max(0, i - 59);
    if (I.hi60) { let k = from; for (let j = from; j <= i; j++) if (bars[j].h > bars[k].h) k = j; push("hi60", "60 日最高點", k); }
    if (I.lo60) { let k = from; for (let j = from; j <= i; j++) if (bars[j].l < bars[k].l) k = j; push("lo60", "60 日最低點", k); }
    if (I.breakout) { for (let j = i; j > Math.max(0, i - 120); j--) { const R = ctx.levelsAt(j - 1, ctx.C[j - 1]).R; if (R && ctx.C[j - 1] <= R.p && ctx.C[j] > R.p && isNum(ctx.volAvg[j]) && bars[j].v >= 1.3 * ctx.volAvg[j]) { push("breakout", "最近放量突破日", j); break; } } }
    if (I.bigBar && A) { for (let j = i; j > Math.max(0, i - 120); j--) { if (Math.abs(bars[j].c - bars[j].o) >= 1.5 * (ctx.atr[j] || A) && isNum(ctx.volAvg[j]) && bars[j].v >= 1.5 * ctx.volAvg[j]) { push("bigBar", bars[j].c > bars[j].o ? "最近大量長紅" : "最近大量長黑", j); break; } } }
    const d = bars[i].d;
    if (I.month) { let j = i; while (j > 0 && bars[j - 1].d.slice(0, 7) === d.slice(0, 7)) j--; push("month", "本月第一個交易日", j); }
    if (I.quarter) { const q = m => `${m.slice(0, 4)}Q${Math.floor((+m.slice(5, 7) - 1) / 3)}`; let j = i; while (j > 0 && q(bars[j - 1].d) === q(d)) j--; push("quarter", "本季第一個交易日", j); }
    if (I.custom && /^\d{4}-\d{2}-\d{2}$/.test(I.custom)) { const j = bars.findIndex(b => b.d >= I.custom); if (j >= 0 && j <= i) push("custom", "自訂日期", j); }
    return out;
  }
  function avwapInfo(ctx, X, i, tc, anchor) {
    const v = avwapAt(X, anchor.i, i); if (v == null) return { ...anchor, value: null };
    const v5 = i - 5 >= anchor.i ? avwapAt(X, anchor.i, i - 5) : null, A = ctx.atr[tc] || 0, c = ctx.C[i];
    let retest = false; for (let j = Math.max(anchor.i + 1, i - 4); j <= i; j++) { const w = avwapAt(X, anchor.i, j); if (w != null && ctx.bars[j].l <= w + 0.25 * A && ctx.C[j] >= w) retest = true; }
    return { ...anchor, value: r2(v), slope: v5 == null ? null : r2((v - v5) / 5), diff: r2(c - v), bias: r2((c - v) / v * 100), state: c > v ? "站上" : c < v ? "跌破" : "持平", retestHeld: retest && c > v, approx: true };
  }

  /* ---------- 背離（只用已確認 Pivot） ---------- */
  /** 價格與指標在最近兩個已確認低點（或高點）的比較。series：與 bars 對齊的指標陣列。 */
  function divergencesAt(ctx, X, i, tc, series, name) {
    const out = [], D = X.I.div, piv = ctx.piv, valid = p => p.confirmAt <= tc && isNum(series[p.i]);
    const ls = piv.ls.filter(valid).slice(-2), hs = piv.hs.filter(valid).slice(-2);
    if (ls.length === 2 && ls[1].i - ls[0].i <= D.maxGap && i - ls[1].confirmAt <= D.recent) {
      const [a, b] = ls, pa = a.p, pb = b.p, ia = series[a.i], ib = series[b.i];
      if (pb < pa && ib > ia) out.push({ type: "regularBull", label: "一般多頭背離", ind: name, from: a.d, to: b.d, detail: `價格低點 ${r2(pa)}→${r2(pb)} 走低，${name} ${r2(ia)}→${r2(ib)} 走高` });
      if (pb > pa && ib < ia) out.push({ type: "hiddenBull", label: "隱藏多頭背離", ind: name, from: a.d, to: b.d, detail: `價格低點 ${r2(pa)}→${r2(pb)} 墊高，${name} ${r2(ia)}→${r2(ib)} 走低` });
    }
    if (hs.length === 2 && hs[1].i - hs[0].i <= D.maxGap && i - hs[1].confirmAt <= D.recent) {
      const [a, b] = hs, pa = a.p, pb = b.p, ia = series[a.i], ib = series[b.i];
      if (pb > pa && ib < ia) out.push({ type: "regularBear", label: "一般空頭背離", ind: name, from: a.d, to: b.d, detail: `價格高點 ${r2(pa)}→${r2(pb)} 創高，${name} ${r2(ia)}→${r2(ib)} 走低` });
      if (pb < pa && ib > ia) out.push({ type: "hiddenBear", label: "隱藏空頭背離", ind: name, from: a.d, to: b.d, detail: `價格高點 ${r2(pa)}→${r2(pb)} 降低，${name} ${r2(ia)}→${r2(ib)} 走高` });
    }
    return out;
  }
  function allDivergences(ctx, X, i, tc) {
    return [...divergencesAt(ctx, X, i, tc, ctx.dif, "MACD(DIF)"), ...divergencesAt(ctx, X, i, tc, X.rsi, "RSI"), ...divergencesAt(ctx, X, i, tc, X.kd.K, "KD(K)"), ...divergencesAt(ctx, X, i, tc, X.obv, "OBV")];
  }

  /* ---------- 摘要（第 i 根） ---------- */
  function adxClass(v, I) { if (v == null) return "資料不足"; return v < I.t1 ? "震盪或趨勢不明" : v < I.t2 ? "趨勢逐漸形成" : v < I.t3 ? "明確趨勢" : v < I.t4 ? "強勢趨勢" : "極強趨勢"; }
  function crosses(a, b, from, to, dates) { const ev = []; for (let i = Math.max(1, from); i <= to; i++) { if (!isNum(a[i]) || !isNum(b[i]) || !isNum(a[i - 1]) || !isNum(b[i - 1])) continue;
    if (a[i - 1] <= b[i - 1] && a[i] > b[i]) ev.push({ d: dates[i], i, type: "up" }); if (a[i - 1] >= b[i - 1] && a[i] < b[i]) ev.push({ d: dates[i], i, type: "down" }); } return ev; }
  function summaryAt(ctx, X, i, tc) {
    const I = X.I, bars = ctx.bars, dates = bars.map(b => b.d), ch = (arr, k) => (isNum(arr[i]) && isNum(arr[i - k]) ? r2(arr[i] - arr[i - k]) : null);
    const ax = X.adx, a = ax.adx[i], pd = ax.pdi[i], md = ax.mdi[i];
    const diCross = crosses(ax.pdi, ax.mdi, i - 60, i, dates);
    const trend = { adx: r2(a), pdi: r2(pd), mdi: r2(md), diDiff: r2(pd - md), ch3: ch(ax.adx, 3), ch5: ch(ax.adx, 5), ch10: ch(ax.adx, 10), cls: adxClass(a, I.adx),
      dir: !isNum(pd) ? "資料不足" : pd > md ? "多方方向占優勢" : pd < md ? "空方方向占優勢" : "多空均衡", strength: ch(ax.adx, 3) == null ? "—" : ch(ax.adx, 3) > 0 ? "既有趨勢強度增加" : "既有趨勢強度減弱",
      lastCross: diCross.length ? { ...diCross[diCross.length - 1], label: diCross[diCross.length - 1].type === "up" ? "+DI 上穿 −DI" : "+DI 下穿 −DI" } : null,
      note: "ADX 下降不代表趨勢反轉，ADX 上升也不代表價格必然上漲" };
    const R = X.rsi[i], Kk = X.kd.K[i], Dd = X.kd.D[i];
    let dullHi = 0, dullLo = 0; for (let j = i; j >= 0 && isNum(X.kd.K[j]) && X.kd.K[j] >= I.kd.hi; j--) dullHi++; for (let j = i; j >= 0 && isNum(X.kd.K[j]) && X.kd.K[j] <= I.kd.lo; j--) dullLo++;
    const kdx = crosses(X.kd.K, X.kd.D, i - 10, i, dates).slice(-1)[0], rsi50 = crosses(X.rsi, Array(bars.length).fill(50), i - 10, i, dates).slice(-1)[0];
    const cc = X.cci[i], cz = crosses(X.cci, Array(bars.length).fill(0), i - 10, i, dates).slice(-1)[0], w = X.wr[i], wp = X.wr[i - 1];
    const o = X.obv[i], dirO = k => (isNum(X.obv[i - k]) ? Math.sign(o - X.obv[i - k]) : null);
    const momentum = {
      rsi: { value: r2(R), slope3: ch(X.rsi, 3), state: R == null ? "資料不足" : R >= I.rsi.ob ? "超買區（不代表賣出）" : R <= I.rsi.os ? "超賣區（不代表買進）" : R >= 50 ? "50 之上" : "50 之下",
        cross50: rsi50 ? `${rsi50.d} ${rsi50.type === "up" ? "上穿" : "跌破"} 50` : null },
      kd: { k: r2(Kk), d: r2(Dd), cross: kdx ? `${kdx.d} ${kdx.type === "up" ? "黃金交叉" : "死亡交叉"}` : null,
        dull: dullHi >= I.kd.dullDays ? `高檔鈍化（K ≥ ${I.kd.hi} 已 ${dullHi} 日）` : dullLo >= I.kd.dullDays ? `低檔鈍化（K ≤ ${I.kd.lo} 已 ${dullLo} 日）` : null,
        formula: `RSV(${I.kd.n})；K = ${I.kd.k - 1}/${I.kd.k}·K前 + 1/${I.kd.k}·RSV；D = ${I.kd.d - 1}/${I.kd.d}·D前 + 1/${I.kd.d}·K；起始 50` },
      cci: { value: r2(cc), zone: cc == null ? "—" : cc > 100 ? "> +100" : cc < -100 ? "< −100" : "−100～+100", zeroCross: cz ? `${cz.d} ${cz.type === "up" ? "上穿" : "跌破"} 0` : null, trend: ch(X.cci, 3) == null ? "—" : ch(X.cci, 3) > 0 ? "動能改善" : "動能惡化" },
      wr: { value: r2(w), state: w == null ? "—" : w > I.wr.ob ? "超買區" : w < I.wr.os ? "超賣區" : "中間區", exit: isNum(wp) && wp < I.wr.os && w >= I.wr.os ? "離開超賣區" : isNum(wp) && wp > I.wr.ob && w <= I.wr.ob ? "離開超買區" : null },
      obv: X.volOk ? { value: Math.round(o), ma: X.obvMa[i] == null ? null : Math.round(X.obvMa[i]), aboveMa: isNum(X.obvMa[i]) ? o >= X.obvMa[i] : null, dir5: dirO(5), dir10: dirO(10), dir20: dirO(20) } : null,
      sar: { value: r2(X.sar.sar[i]), dir: X.sar.dir[i] === 1 ? "多方（SAR 在價格下方）" : X.sar.dir[i] === -1 ? "空方（SAR 在價格上方）" : "—", note: "只作趨勢追蹤與移動停損參考，不會用來放寬既有停損" },
    };
    const anchors = anchorsAt(ctx, X, i, tc).map(a2 => avwapInfo(ctx, X, i, tc, a2));
    return { trend, momentum, divergences: allDivergences(ctx, X, i, tc), avwap: { approx: true, note: "以典型價 (H+L+C)/3 × 成交量計算，屬 AVWAP 近似估算" + (!X.volOk ? "；歷史 K 線缺成交量（可能用了沒有量的備援資料），無法計算" : (X.liveNoVol ? "；盤中報價沒有成交量，今天的 AVWAP 先沿用最後一根完成 K" : "") + (X.volMissing ? `；有 ${X.volMissing} 天缺成交量，以 0 量計` : "")), lines: anchors } };
  }
  /** 週線 ADX／DMI（已完成週＋本週到目前，最後一根標示是否完成）。 */
  function weeklyTrend(ctx, I) {
    const wk = ctx.wk.map(w => ({ h: w.h, l: w.l, c: w.c })), A = adx(wk, I.adx.n), k = wk.length - 1;
    return { adx: r2(A.adx[k]), pdi: r2(A.pdi[k]), mdi: r2(A.mdi[k]), cls: adxClass(A.adx[k], I.adx), dir: !isNum(A.pdi[k]) ? "資料不足" : A.pdi[k] > A.mdi[k] ? "多方方向占優勢" : "空方方向占優勢",
      ch3: isNum(A.adx[k - 3]) ? r2(A.adx[k] - A.adx[k - 3]) : null, weeks: wk.length };
  }

  /* ---------- 策略輔助條件（模式：off 停用／aux 輔助參考／req 必要條件／risk 風險限制） ---------- */
  const AUX = {
    A: [["adxWeak", "空頭 ADX 趨勢減弱"], ["diNarrow", "−DI 與 +DI 差距縮小"], ["pdiUp", "+DI 改善"], ["bullDiv", "OBV 或 RSI 多頭背離"], ["avwapReclaim", "站回下跌起始點 AVWAP"], ["volCalm", "極端波動開始收斂"]],
    B: [["pdiLead", "+DI 維持優勢"], ["avwapHold", "回測波段低點 AVWAP 守穩"], ["obvOk", "OBV 未明顯破壞"]],
    C: [["adxRise", "ADX 上升且 +DI 占優勢"], ["obvHigh", "OBV 同步創 20 日新高"], ["volNotHigh", "波動風險未過高"]],
  };
  const AUX_DEFAULT = Object.fromEntries(Object.entries(AUX).map(([k, a]) => [k, Object.fromEntries(a.map(([id]) => [id, "aux"]))]));
  function auxConds(ctx, X, i, tc, key) {
    const ax = X.adx, A = ctx.atr[tc] || 0, out = [], add = (id, pass, value, rule) => out.push({ id, name: AUX[key].find(x => x[0] === id)[1], pass: !!pass, value, rule });
    const d3 = (arr) => (isNum(arr[i]) && isNum(arr[i - 3]) ? arr[i] - arr[i - 3] : null);
    if (key === "A") {
      add("adxWeak", ax.mdi[i] > ax.pdi[i] ? d3(ax.adx) < 0 : true, `ADX ${r2(ax.adx[i])}（3 日 ${r2(d3(ax.adx))}）`, "−DI 占優時 ADX 較 3 日前下降；+DI 已占優則視為成立");
      const g0 = ax.mdi[i] - ax.pdi[i], g3 = ax.mdi[i - 3] - ax.pdi[i - 3];
      add("diNarrow", isNum(g0) && isNum(g3) && g0 < g3, `差距 ${r2(g0)}（3 日前 ${r2(g3)}）`, "(−DI − +DI) 小於 3 日前");
      add("pdiUp", d3(ax.pdi) > 0, `+DI ${r2(ax.pdi[i])}（3 日 ${r2(d3(ax.pdi))}）`, "+DI 高於 3 日前");
      const dv = [...divergencesAt(ctx, X, i, tc, X.obv, "OBV"), ...divergencesAt(ctx, X, i, tc, X.rsi, "RSI")].filter(x => x.type === "regularBull");
      add("bullDiv", dv.length > 0, dv.length ? dv.map(x => `${x.ind} ${x.to}`).join("、") : "無", "最近兩個已確認低點：價格走低、指標走高");
      const sh = ctx.piv.hs.filter(q => q.confirmAt <= tc).slice(-1)[0], av = sh ? avwapAt(X, sh.i, i) : null;
      add("avwapReclaim", av != null && ctx.C[i] > av, av == null ? "無錨定點" : `AVWAP ${r2(av)}（錨定 ${sh.d}）`, "收盤 > 最近確認波段高點起算的 AVWAP");
      add("volCalm", isNum(ctx.atr[tc]) && isNum(ctx.atr[tc - 5]) && ctx.atr[tc] < ctx.atr[tc - 5], `ATR ${r2(ctx.atr[tc])} vs 5 日前 ${r2(ctx.atr[tc - 5])}`, "ATR 低於 5 日前");
    }
    if (key === "B") {
      add("pdiLead", ax.pdi[i] > ax.mdi[i], `+DI ${r2(ax.pdi[i])}、−DI ${r2(ax.mdi[i])}`, "+DI > −DI");
      const sl = ctx.piv.ls.filter(q => q.confirmAt <= tc).slice(-1)[0]; let held = false, v = null;
      if (sl) for (let j = Math.max(sl.i + 1, i - 4); j <= i; j++) { const w = avwapAt(X, sl.i, j); if (w != null && ctx.bars[j].l <= w + 0.5 * A && ctx.C[j] >= w) held = true; v = avwapAt(X, sl.i, i); }
      add("avwapHold", held && v != null && ctx.C[i] > v, v == null ? "無錨定點" : `AVWAP ${r2(v)}（錨定 ${sl.d}）`, "近 5 日低點觸及（± 0.5×ATR）波段低點起算的 AVWAP 且收盤守在其上");
      const o = X.obv[i], m = X.obvMa[i], o20 = X.obv[i - 20];
      add("obvOk", isNum(o) && ((isNum(m) && o >= m) || (isNum(o20) && o >= o20)), isNum(o) ? `OBV ${Math.round(o)}，MA ${m == null ? "—" : Math.round(m)}` : "無成交量", "OBV ≥ OBV MA20，或 OBV 高於 20 日前");
    }
    if (key === "C") {
      add("adxRise", d3(ax.adx) > 0 && ax.pdi[i] > ax.mdi[i], `ADX ${r2(ax.adx[i])}（3 日 ${r2(d3(ax.adx))}），+DI ${r2(ax.pdi[i])}／−DI ${r2(ax.mdi[i])}`, "ADX 高於 3 日前且 +DI > −DI");
      let mx = -Infinity; for (let j = Math.max(0, i - 19); j <= i; j++) if (isNum(X.obv[j])) mx = Math.max(mx, X.obv[j]);
      add("obvHigh", isNum(X.obv[i]) && X.obv[i] >= mx, isNum(X.obv[i]) ? `OBV ${Math.round(X.obv[i])}，20 日高 ${Math.round(mx)}` : "無成交量", "OBV 為近 20 日最高");
      const ap = ctx.pctAt(ctx.atr, tc);
      add("volNotHigh", ap != null && ap < 90, ap == null ? "百分位資料不足" : `ATR 第 ${r2(ap)} 百分位`, "ATR 歷史百分位 < 90");
    }
    return out;
  }
  return { DEFAULTS, AUX, AUX_DEFAULT, wilder, adx, rsi, kd, cci, willr, obv, sar, compute, avwapAt, anchorsAt, avwapInfo, divergencesAt, allDivergences, summaryAt, weeklyTrend, auxConds, adxClass };
})();
if (typeof module !== "undefined" && module.exports) module.exports = Indicators;
