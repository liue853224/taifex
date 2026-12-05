// 交易評價（台指期多空判斷）— Cloudflare Worker 版
// 把整個檔案貼到 Cloudflare Workers 的程式碼編輯器，按 Deploy 即可。不需要任何 API Key。
// 報價來源：期交所 mis.taifex.com.tw（即時）、www.taifex.com.tw（每日行情）、證交所 mis.twse.com.tw（加權指數）
// 本工具只依你設定的規則計分，不構成投資建議；所有預設權重與門檻都是待回測驗證的策略參數。

/* 計算核心：Worker API 直接執行；網頁透過 /core.js 載入同一份原始碼 */
function __core() {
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

/* 台指期評價系統 v4.0 — 四個獨立維度與交易決策（實驗性，與 v3.9.1 評分並存）
 *   1. 趨勢評分（-100～+100）：v3 八因子為基準組；v4 候選模型（v4c）為比較組
 *   2. 市場狀態：方向／強度／變化 + 確認天數（遲滯），不調整權重
 *   3. 進場品質（0～100）：風報比、乖離過熱、支撐位置、評分動能；區分突破／回測／反轉
 *   4. 資料可信度與市場風險：分開計算，缺資料顯示 N/A
 * 每個第 i 根的計算只用第 i 根（含）以前的資料。所有權重、門檻都是候選值，未經驗證。 */
const Eval4 = (() => {
  const isNum = v => typeof v === "number" && isFinite(v);
  const r2 = v => (v == null || !isFinite(v) ? null : Math.round(v * 100) / 100);
  const r1 = v => (v == null || !isFinite(v) ? null : Math.round(v * 10) / 10);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const wd = iso => new Date(iso + "T00:00:00Z").getUTCDay();

  const DEFAULTS = {
    trendModel: "v3",                    // v3＝原八因子（基準組）；v4c＝候選模型（乖離移出、MACD 候選規則、週線只用已完成週、結構加重）
    decisionModel: "v3",                 // v3＝評分 ≥ 門檻；v4＝綜合決策（實驗性）。未經驗證穩定優於 v3 前維持 v3
    candWeights: { weekly: 15, align: 15, slope: 10, structure: 25, macd: 15, volume: 15, boll: 5, bias: 0 },
    quality: { wRR: 35, wHeat: 25, wSup: 25, wMom: 15, buy: 60, good: 75, wait: 40 },
    regime: { confirm: 3, bull: 20, bear: -20, adxStrong: 25, adxWeak: 20, fast: 20, deep: 8 },
    hold: { reduceHeatPct: 95 },
    levelSource: "zones",                // 技術停損／目標／支撐位置的依據：zones＝整合「有效支撐壓力區」（與 K 線圖同一套，v4.2 起預設）；swing＝波段高低點（舊版，可切換比較）
  };
  const LIMITS = {   // 參數上下限（UI 與驗證共用）
    "v4.quality.wRR": [0, 100], "v4.quality.wHeat": [0, 100], "v4.quality.wSup": [0, 100], "v4.quality.wMom": [0, 100],
    "v4.quality.buy": [0, 100], "v4.quality.good": [0, 100], "v4.quality.wait": [0, 100],
    "v4.regime.confirm": [1, 10], "v4.regime.bull": [0, 100], "v4.regime.bear": [-100, 0], "v4.regime.adxStrong": [5, 80], "v4.regime.adxWeak": [5, 80], "v4.regime.fast": [1, 100], "v4.regime.deep": [1, 50],
    "v4.hold.reduceHeatPct": [50, 100],
  };
  const LNAME = { "v4.quality.wRR": "品質權重：風報比", "v4.quality.wHeat": "品質權重：乖離過熱", "v4.quality.wSup": "品質權重：支撐位置", "v4.quality.wMom": "品質權重：評分動能",
    "v4.quality.buy": "進場品質可買進門檻", "v4.quality.good": "品質較佳門檻", "v4.quality.wait": "等待確認門檻", "v4.regime.confirm": "市場狀態確認天數", "v4.regime.bull": "偏多門檻",
    "v4.regime.bear": "偏空門檻", "v4.regime.adxStrong": "ADX 強趨勢門檻", "v4.regime.adxWeak": "ADX 弱趨勢門檻", "v4.regime.fast": "評分快速變化門檻", "v4.regime.deep": "跌深定義", "v4.hold.reduceHeatPct": "轉弱警示過熱百分位" };
  const cfgOf = s => {
    const v = (s && s.v4) || {};
    return { ...DEFAULTS, ...v, candWeights: { ...DEFAULTS.candWeights, ...(v.candWeights || {}) }, quality: { ...DEFAULTS.quality, ...(v.quality || {}) },
      regime: { ...DEFAULTS.regime, ...(v.regime || {}) }, hold: { ...DEFAULTS.hold, ...(v.hold || {}) } };
  };
  function validate(s) {
    const e = [], c = cfgOf(s), get = k => k.split(".").slice(1).reduce((o, x) => (o == null ? o : o[x]), c);
    if (!["swing", "zones"].includes(c.levelSource)) e.push("支撐壓力依據必須是「波段高低點」或「有效支撐壓力區」");
    if (!["v3", "v4c"].includes(c.trendModel)) e.push("趨勢評分模型必須是「原八因子」或「候選模型」");
    if (!["v3", "v4"].includes(c.decisionModel)) e.push("交易建議依據必須是「評分門檻」或「綜合決策」");
    for (const [k, [a, b]] of Object.entries(LIMITS)) { const v = get(k); if (!isNum(v) || v < a || v > b) e.push(`${LNAME[k] || k} 必須在 ${a}～${b}`); }
    const q = c.quality; if (q.wRR + q.wHeat + q.wSup + q.wMom <= 0) e.push("進場品質權重總和必須大於 0");
    if (!(q.wait < q.buy && q.buy <= q.good)) e.push("品質分級門檻需滿足：等待 < 可買進 ≤ 品質較佳");
    if (!(c.regime.adxWeak <= c.regime.adxStrong)) e.push("ADX 弱趨勢門檻需小於等於強趨勢門檻");
    const cw = c.candWeights; for (const [k, v] of Object.entries(cw)) if (!isNum(v) || v < 0 || v > 100) e.push(`候選權重 ${k} 必須在 0～100`);
    if (Object.values(cw).reduce((a, b) => a + b, 0) <= 0) e.push("候選權重總和必須大於 0");
    return e;
  }

  /* ---------- 1. 趨勢評分 ---------- */
  /** 候選 MACD：方向與變化分開。DIF＝快線 EMA − 慢線 EMA；DEA（Signal）＝DIF 的 EMA；柱＝DIF − DEA。零軸位置看 DIF，柱的正負看 DIF 相對 DEA。 */
  function macdCand(ctx, i) {
    const s = ctx.s, { dif, dea, osc } = ctx;
    if (i + 1 < s.macd.slow + s.macd.sig + 4) return null;
    const h0 = osc[i], h1 = osc[i - 1], d = dif[i], g = dea[i];
    let shrink = 0; for (let j = i; j > 0 && shrink < 50; j--) { if (Math.sign(osc[j]) === Math.sign(osc[j - 1]) && Math.abs(osc[j]) < Math.abs(osc[j - 1])) shrink++; else break; }
    let since = 0; for (let j = i; j > 0 && Math.sign(osc[j]) === Math.sign(osc[j - 1]); j--) since++;
    const crossRecent = since < 3, fade = s.macd.fadeBars || 3, expand = Math.abs(h0) > Math.abs(h1);
    if (h0 > 0 && crossRecent && g < 0) return { score: 0.5, why: "零軸下黃金交叉" };
    if (h0 < 0 && crossRecent && g > 0) return { score: -0.5, why: "零軸上死亡交叉" };
    if (h0 > 0) { if (shrink >= fade) return { score: 0, why: `正柱連續縮小 ${shrink} 根（動能衰退，不等於轉空）` }; if (expand && d > 0) return { score: 1, why: "零軸上正柱擴大" }; return { score: 0.5, why: "正柱維持" }; }
    if (h0 < 0) { if (shrink >= fade) return { score: 0, why: `負柱連續縮小 ${shrink} 根（空方動能衰退，不等於轉多）` }; if (expand && d < 0) return { score: -1, why: "零軸下負柱擴大" }; return { score: -0.5, why: "負柱維持" }; }
    return { score: 0, why: "柱體為 0" };
  }
  /** 候選週線：只用已完成週 K（週五收盤後才算完成；遇週五休市則沿用前一週，保守） */
  function weeklyCompleted(ctx, i) {
    const k = ctx.wIdx[i], done = wd(ctx.bars[i].d) === 5 && !ctx.bars[i].partial, K = done ? k : k - 1;
    if (K < 10) return null;
    const wc = ctx.wk.slice(Math.max(0, K - 11), K + 1).map(w => w.c);
    const sma = (n, j) => (j - n + 1 < 0 ? null : wc.slice(j - n + 1, j + 1).reduce((a, b) => a + b, 0) / n);
    const j = wc.length - 1, c = wc[j], a = sma(5, j), b = sma(10, j), a1 = sma(5, j - 1), b1 = sma(10, j - 1);
    if ([a, b, a1, b1].some(v => v == null)) return null;
    const up5 = a > a1, up10 = b > b1, dn5 = a < a1, dn10 = b < b1;
    let sc = 0, why = "週線均線糾結或方向不明";
    if (c > a && c > b && a > b && up5 && up10) { sc = 1; why = "已完成週：多頭排列且兩線上揚"; }
    else if (c < a && c < b && a < b && dn5 && dn10) { sc = -1; why = "已完成週：空頭排列且兩線下彎"; }
    else if (c > a && (a > b || up5)) { sc = 0.5; why = "已完成週：站上 MA5W"; }
    else if (c < a && (a < b || dn5)) { sc = -0.5; why = "已完成週：跌破 MA5W"; }
    return { score: sc, why: `${why}（週 ${ctx.wk[K].w}）`, week: ctx.wk[K].w };
  }
  /** 第 i 根的趨勢評分。model＝v3：沿用 factorsAt 的結果；v4c：候選模型。回傳正規化分數、原始分數、覆蓋率、缺失因子。 */
  function trendAt(ctx, i, F, model, s) {
    if (model !== "v4c") return null;
    const c = cfgOf(s), W = c.candWeights, parts = [];
    for (const k of Object.keys(W)) {
      if (!W[k] || !s.enabled[k]) continue;
      let sc = F[k] && F[k].available ? F[k].score : null, why = F[k] ? F[k].reason : "";
      if (k === "macd") { const m = macdCand(ctx, i); sc = m ? m.score : null; why = m ? m.why : "資料不足"; }
      if (k === "weekly") { const w = weeklyCompleted(ctx, i); sc = w ? w.score : null; why = w ? w.why : "已完成週 K 不足"; }
      parts.push({ key: k, w: W[k], score: sc, why });
    }
    let num = 0, den = 0, all = 0; for (const p of parts) { all += p.w; if (isNum(p.score)) { num += p.score * p.w; den += p.w; } }
    const keyMissing = ["weekly", "structure"].filter(k => parts.some(p => p.key === k && !isNum(p.score)));
    return { model: "v4c", score: den ? r2(100 * num / den) : null, rawScore: all && den ? r2(100 * num / all) : null, coverage: all ? r2(den / all * 100) : 0, keyMissing, parts };
  }
  /** 整段趨勢評分序列（v3 直接用 Backtest.series 的結果；v4c 由 FS 重算） */
  function trendSeries(ctx, ser, model) {
    if (model !== "v4c") return { TS: ser.SC, RAW: ser.RAW, COV: ser.COV, KEY: ser.KEY, model: "v3" };
    const n = ctx.n, TS = Array(n).fill(null), RAW = Array(n).fill(null), COV = Array(n).fill(null), KEY = Array(n).fill(null);
    for (let i = 0; i <= ctx.last; i++) { if (!ser.FS[i]) continue; const t = trendAt(ctx, i, ser.FS[i], "v4c", ctx.s); TS[i] = t.score; RAW[i] = t.rawScore; COV[i] = t.coverage; KEY[i] = t.keyMissing; }
    return { TS, RAW, COV, KEY, model: "v4c" };
  }

  /* ---------- 2.3 評分動能與生命週期 ---------- */
  function lifecycle(TS, i, s) {
    const at = k => (i - k >= 0 && isNum(TS[i - k]) ? TS[i - k] : null), t = at(0);
    if (!isNum(t)) return { stage: "資料不足" };
    const ch = k => (at(k) == null ? null : r1(t - at(k)));
    const c1 = ch(1), c3 = ch(3), c5 = ch(5), c10 = ch(10);
    const ys = [4, 3, 2, 1, 0].map(at); let slope = null;
    if (ys.every(isNum)) { const xm = 2, ym = ys.reduce((a, b) => a + b, 0) / 5; let nu = 0, de = 0; ys.forEach((y, x) => { nu += (x - xm) * (y - ym); de += (x - xm) ** 2; }); slope = r2(nu / de); }
    let up = 0, dn = 0; for (let k = 0; k < 30; k++) { const a = at(k), b = at(k + 1); if (a == null || b == null) break; if (a > b && dn === 0) up++; else if (a < b && up === 0) dn++; else break; }
    const prev = at(1), negToPos = prev != null && prev < 0 && t > 0, posToNeg = prev != null && prev > 0 && t < 0;
    const SS = s.scoreStrategy || { entry: 20, exit: 10 }, E = SS.entry, X = SS.exit;
    let max10 = -Infinity; for (let k = 1; k <= 10; k++) { const v = at(k); if (v != null) max10 = Math.max(max10, v); }
    const both = (a, b, sgn) => a != null && b != null && Math.sign(a) === sgn && Math.sign(b) === sgn;   // 3 日與 5 日變化方向一致才算（避免單日變化）
    let stage;
    if (t >= E && both(c3, c5, -1) && c5 <= -10 && dn >= 2) stage = "動能衰退";   // 至少連續 2 日惡化，避免單日變化當成反轉
    else if (t < X && max10 >= E) stage = "轉弱確認";
    else if (t >= E && (t >= 60 || Math.abs(c5 || 0) < 10)) stage = "趨勢延續";
    else if (t >= E && both(c3, c5, 1)) stage = "多頭發展";
    else if (t >= 0 && t < E && both(c3, c5, 1)) stage = "初步轉強";
    else if (t < 0 && both(c3, c5, 1)) stage = "負分改善";
    else if (t < 0) stage = "弱勢";
    else stage = "盤整";
    return { score: t, ch1: c1, ch3: c3, ch5: c5, ch10: c10, slope, upDays: up, downDays: dn, negToPos, posToNeg, stage };
  }

  /* ---------- 1.2 市場狀態 ---------- */
  const REGIME_DIR = { 多頭加速: 1, 多頭延續: 1, 多頭整理: 1, 多頭衰退: 1, 區間盤整: 0, 空頭加速: -1, 空頭延續: -1, 空頭衰退: -1, 跌深反彈: 0, 初步反轉: 0, 狀態不明: 0 };
  function regimeRaw(ctx, TS, i, s) {
    const R = cfgOf(s).regime, t = TS[i], A = ctx.X && ctx.X.adx;
    if (!isNum(t) || !A || !isNum(A.adx[i])) return { state: "狀態不明", why: "評分或 ADX 資料不足" };
    const adx = A.adx[i], pdi = A.pdi[i], mdi = A.mdi[i], t5 = isNum(TS[i - 5]) ? TS[i - 5] : null, ch5 = t5 == null ? 0 : t - t5;
    let hi = -Infinity, lo = Infinity, mx = -Infinity; for (let k = 0; k < 20 && i - k >= 0; k++) { const v = TS[i - k]; if (isNum(v)) { hi = Math.max(hi, v); lo = Math.min(lo, v); } }
    for (let k = 0; k < 60 && i - k >= 0; k++) mx = Math.max(mx, ctx.C[i - k]);
    const dd = (mx - ctx.C[i]) / (mx - (ctx.AD[i] || 0)) * 100;
    const strength = adx >= R.adxStrong ? "強" : adx < R.adxWeak ? "弱" : "中", info = { adx: r1(adx), pdi: r1(pdi), mdi: r1(mdi), ch5: r1(ch5), dd60: r1(dd), strength };
    let state, why;
    if (t >= R.bull) {
      if (ch5 <= -R.fast) { state = "多頭衰退"; why = `評分 5 日降 ${r1(-ch5)}`; }
      else if (adx >= R.adxStrong && pdi > mdi && ch5 >= 0 && t >= 60) { state = "多頭加速"; why = `ADX ${r1(adx)}、+DI > −DI`; }
      else if (adx < R.adxWeak) { state = "多頭整理"; why = `ADX ${r1(adx)} 偏低`; }
      else { state = "多頭延續"; why = "評分偏多"; }
    } else if (t <= R.bear) {
      if (ch5 >= R.fast) { state = dd >= R.deep ? "跌深反彈" : "空頭衰退"; why = `評分 5 日升 ${r1(ch5)}${dd >= R.deep ? `，距 60 日高點 −${r1(dd)}%` : ""}`; }
      else if (adx >= R.adxStrong && mdi > pdi && ch5 <= 0 && t <= -60) { state = "空頭加速"; why = `ADX ${r1(adx)}、−DI > +DI`; }
      else { state = "空頭延續"; why = "評分偏空"; }
    } else {
      if (lo <= -50 && ch5 >= R.fast) { state = dd >= R.deep ? "跌深反彈" : "初步反轉"; why = `20 日低分 ${r1(lo)} 後回升 ${r1(ch5)}`; }
      else if (hi >= 50 && ch5 <= -R.fast) { state = "初步反轉"; why = `20 日高分 ${r1(hi)} 後回落 ${r1(-ch5)}（轉弱方向）`; info.toward = -1; }
      else { state = "區間盤整"; why = `評分 ${r1(t)} 在多空門檻之間`; }
    }
    return { state, why, ...info };
  }
  /** 逐日市場狀態（含遲滯：原始狀態連續 confirm 天相同才切換） */
  function regimeSeries(ctx, TS, from, to, s) {
    const R = cfgOf(s).regime, out = Array(ctx.n).fill(null);
    let cur = null, cand = null, cnt = 0, since = null;
    for (let i = Math.max(0, from); i <= to; i++) {
      const raw = regimeRaw(ctx, TS, i, s);
      if (cur == null) { cur = raw.state; since = i; }
      else if (raw.state !== cur) { if (raw.state === cand) cnt++; else { cand = raw.state; cnt = 1; } if (cnt >= R.confirm) { cur = raw.state; since = i; cand = null; cnt = 0; } }
      else { cand = null; cnt = 0; }
      out[i] = { state: cur, raw: raw.state, why: raw.why, dir: raw.toward && cur === raw.state ? raw.toward : REGIME_DIR[cur], since, days: i - since + 1, pending: cand && cand !== cur ? { state: cand, days: cnt } : null,
        adx: raw.adx, ch5: raw.ch5, dd60: raw.dd60, strength: raw.strength };
    }
    return out;
  }

  /* ---------- 1.3 進場品質 ---------- */
  /** 每個 Pivot 何時失效（收盤跌破支撐／突破壓力）：預先算一次 */
  function levelBook(ctx) {
    if (ctx._lb) return ctx._lb;
    const C = ctx.C, mk = (arr, below) => arr.map(p => { let b = Infinity; for (let j = p.confirmAt + 1; j <= ctx.last; j++) if (below ? C[j] < p.p : C[j] > p.p) { b = j; break; } return { ...p, brokenAt: b }; });
    return (ctx._lb = { lows: mk(ctx.piv.ls, true), highs: mk(ctx.piv.hs, false) });
  }
  /** 第 i 根收盤時：有效支撐（仍未被收盤跌破）、有效壓力、最近被突破的壓力、最近被跌破的支撐 */
  function levelsFor(ctx, i, P) {
    const lb = levelBook(ctx), ok = p => p.confirmAt <= i && p.i >= i - 120;
    // 有效支撐：未被收盤跌破的波段低點，以及已被突破、角色互換的前高（壓力轉支撐）
    const sup = [...lb.lows.filter(p => p.brokenAt > i), ...lb.highs.filter(h => h.brokenAt <= i)].filter(p => ok(p) && p.p < P).sort((a, b) => b.p - a.p);
    const res = lb.highs.filter(p => ok(p) && p.brokenAt > i && p.p > P).sort((a, b) => a.p - b.p);
    const brokenRes = lb.highs.filter(p => ok(p) && p.brokenAt <= i && p.brokenAt >= i - 5).sort((a, b) => b.brokenAt - a.brokenAt)[0] || null;
    const brokenSup = lb.lows.filter(p => ok(p) && p.brokenAt <= i && p.brokenAt >= i - 20).sort((a, b) => b.brokenAt - a.brokenAt)[0] || null;
    return { S: sup[0] || null, S2: sup[1] || null, R: res[0] || null, brokenRes, brokenSup };
  }
  /** 有效支撐壓力區版的 levelsFor：S／S2／R 改用 Levels 的有效區（停損與支撐距離用區的下緣、目標用壓力區下緣）；
   *  突破／跌破事件（brokenRes／brokenSup）仍用波段高低點。zones 可傳入已算好的結果（即時），否則就地計算（回測） */
  // 延遲取得 Backtest（打包後的模組順序不固定，頂層直接讀取會碰到初始化前的常數）
  let BTc; const BTget = () => { if (BTc !== undefined) return BTc; try { BTc = typeof Backtest !== "undefined" ? Backtest : null; } catch (e) { return null; }
    if (!BTc && typeof require === "function") { try { BTc = require("./backtest.js"); } catch (e) { BTc = null; } } return BTc; };
  const LVmod = typeof Levels !== "undefined" ? Levels : (typeof require === "function" ? (() => { try { return require("./levels.js"); } catch (e) { return null; } })() : null);
  function levelsForZones(ctx, i, P, s, zones) {
    // 回測：就地計算，並和即時一樣納入當時已知錨點的 AVWAP（只用第 i 根以前的資料）
    const IND = typeof Indicators !== "undefined" ? Indicators : (typeof require === "function" ? (() => { try { return require("./indicators.js"); } catch (e) { return null; } })() : null);
    const avwap = !zones && IND && ctx.X ? IND.anchorsAt(ctx, ctx.X, i, i).map(a => IND.avwapInfo(ctx, ctx.X, i, i, a)) : [];
    const base = levelsFor(ctx, i, P), Z = zones || (LVmod ? LVmod.analyze(ctx, i, P, s, { avwap }) : null);
    if (!Z || !Z.available) return { ...base, S: null, S2: null, R: null, zonesMissing: true };
    const ok = z => z.strength >= 35 || z.effectiveTests >= 1, all = [...Z.supports, ...Z.resistances, ...(Z.current ? [Z.current] : [])].filter(ok);
    const sup = all.filter(z => z.lo < P).sort((a, b) => b.lo - a.lo), res = all.filter(z => z.lo > P).sort((a, b) => a.lo - b.lo);
    const mk = z => z ? { p: z.lo, hi: z.hi, d: z.lastTest, strength: z.strength, tests: z.effectiveTests ?? null, zone: true } : null;
    return { ...base, S: mk(sup[0]), S2: mk(sup[1]), R: mk(res[0]) };
  }
  /** 交易型態：突破（近 5 日收盤突破有效壓力）、回測（近 3 日觸及支撐區後收在支撐上）、反轉（評分由負分區回升或結構轉強）。 */
  function tradeType(ctx, i, lv, TS, F) {
    const A = ctx.atr[i] || 0, zone = A * ctx.s.pivot.zoneATR, bars = ctx.bars, C = ctx.C;
    if (lv.brokenRes && C[i] > lv.brokenRes.p) return { type: "突破", why: `收盤突破壓力 ${r2(lv.brokenRes.p)}` };
    if (lv.S) { const top = lv.S.hi ?? lv.S.p; for (let j = i; j > i - 3 && j > 0; j--) if (bars[j].l <= top + zone + 0.5 * A && C[j] >= lv.S.p && C[i] >= lv.S.p) return { type: "回測", why: `回測支撐${lv.S.zone ? "區" : ""} ${lv.S.zone ? Math.round(lv.S.p) + "～" + Math.round(lv.S.hi) : r2(lv.S.p)} 守住` }; }
    let lo = Infinity; for (let k = 0; k <= 10; k++) if (isNum(TS[i - k])) lo = Math.min(lo, TS[i - k]);
    if (isNum(TS[i]) && TS[i] > 0 && lo <= -20) return { type: "反轉", why: `評分由 ${r1(lo)} 回升到 ${r1(TS[i])}` };
    if (F && F.structure && F.structure.available && F.structure.score === 0.5 && /突破/.test(F.structure.reason)) return { type: "反轉", why: "高低點結構初步轉強" };
    return { type: "無明確型態", why: "未出現突破、回測或反轉" };
  }
  /** v4.3 三種情境劇本（回測／突破／反轉）：觸發、失效、進場區、停損、目標、淨風報比、狀態。
   *  只用第 i 根（含）以前的資料；不加進總分，也不改變交易建議。狀態：已觸發／接近／未觸發／已失效／資料不足 */
  function scenarios(ctx, i, TS, s, o = {}) {
    /* v4.3.1：每個劇本分開輸出「型態」與「交易資格」。型態成立 ≠ 正式買進。
     *  status（型態）：已觸發／接近／未觸發／已失效／資料不足；pattern：細分型態；eligible：{ ok, blocks }（停損依據、淨風報比、資料條件）
     *  只用第 i 根（含）以前的資料；不加進評分、不改變交易建議。 */
    const C = ctx.C, A = ctx.atr[i], bars = ctx.bars, P = isNum(o.P) ? o.P : C[i], BT = BTget();
    if (!isNum(A) || !(A > 0) || !isNum(P)) return { available: false, why: "缺 ATR 或價格", list: [] };
    const cs = s.costs || {}, mult = { TXF: 200, MXF: 50, TMF: 10 }[s.product] || 10, bufK = s.atr.stopMult, adj = bars[i].adj || 0, rrMin = s.rr ? s.rr.min : 2;
    const live = !!(o.live ?? bars[i].partial), dataBlocks = (o.dataBlocks || []).filter(Boolean);
    const lv = cfgOf(s).levelSource === "zones" ? levelsForZones(ctx, i, P, s, o.zones) : levelsFor(ctx, i, P);
    const core = (sup, res, entry) => BT ? BT.planCore({ side: 1, entry: isNum(entry) ? entry : P, support: sup, resistance: res, atr: A, bufATR: bufK, costs: cs, mult }) : null;
    const px = v => (isNum(v) ? Math.round(v - adj) : null), out = [];
    // 交易資格（與型態分開）：型態已觸發、停損有結構依據（不是 ATR 備援）、淨風報比過門檻（順勢模式看停損距離）、資料條件合格
    const elig = (st, pc, extra = []) => { const b = [...extra];
      if (st !== "已觸發") b.push(`型態${st}`);
      if (!pc || !pc.ok) b.push("沒有有效停損依據"); else if (pc.stopSource !== "level") b.push("停損只有 ATR 推估，沒有結構依據");
      if (pc && pc.ok && BT && !BT.rrGate(pc, rrMin)) b.push(pc.targetSource === "trend" ? `停損距離 ${pc.stopATR}×ATR 太遠` : pc.targetSource === "near" ? "上方壓力太近" : `淨風報比 ${pc.rrNet == null ? "—" : r2(pc.rrNet)} 未達 ${rrMin}`);
      b.push(...dataBlocks); return { ok: b.length === 0, blocks: b }; };
    const pk = (name, st, pattern, trig, inval, zone, pc, extra = {}, eb = []) => out.push({ name, status: st, pattern, triggered: st === "已觸發", trigger: trig, invalidation: inval, entryZone: zone,
      stop: pc && pc.ok ? px(pc.stop) : null, target: pc && pc.target != null ? px(pc.target) : null, targetSource: pc ? pc.targetSource : null, stopSource: pc ? pc.stopSource : null,
      rrNet: pc ? pc.rrNet : null, stopATR: pc ? pc.stopATR : null, eligible: st === "資料不足" ? { ok: false, blocks: ["資料不足"] } : elig(st, pc, eb), ...extra });
    // 1. 回測：正常回測／跌破後站回／支撐失效／支撐重新建立
    if (lv.S) {
      const lo = lv.S.p, hi = lv.S.hi ?? lv.S.p, inv = lo - bufK * A, k0 = Math.max(1, i - 2);
      let touched = false, closedBelow = false, pierced = false;
      for (let j = k0; j <= i; j++) { if (bars[j].l <= hi + 0.25 * A) touched = true; if (C[j] < lo) closedBelow = true; if (bars[j].l < inv) pierced = true; }
      const rb = lv.brokenSup && C[i] > lv.brokenSup.p && C[i - 1] > lv.brokenSup.p && Math.abs(lv.brokenSup.p - lo) <= A;   // 之前跌破的支撐、連 2 日收回
      let st, pattern;
      if (C[i] < inv) { st = "已失效"; pattern = "支撐失效"; }
      else if (C[i] < lo) { st = "接近"; pattern = "跌破支撐區（未達失效線）"; }
      else if (rb) { st = "已觸發"; pattern = "支撐重新建立"; }
      else if (touched && (closedBelow || pierced)) { st = "已觸發"; pattern = "跌破後站回"; }
      else if (touched) { st = "已觸發"; pattern = "正常回測"; }
      else { st = P - hi <= A ? "接近" : "未觸發"; pattern = "尚未回到支撐區"; }
      pk("回測", st, pattern, `近 3 日低點回到支撐區 ${px(lo)}～${px(hi)}，收盤都守在 ${px(lo)} 之上，低點未破 ${px(inv)}`, `收盤跌破 ${px(inv)}（支撐下緣 − ${bufK}×ATR）`,
        [px(lo), px(hi + 0.25 * A)], core(lo, lv.R ? lv.R.p : null), { live }, pattern === "跌破後站回" ? ["跌破後站回：假跌破或真跌破未定，請等收盤再確認"].filter(() => live) : []);
    } else if (lv.R && [1, 2, 3].some(k => isNum(C[i - k]) && C[i - k] >= lv.R.p)) {   // 剛跌破的支撐（現在位於現價上方）：不能當成回測
      const lo = lv.R.p, hi = lv.R.hi ?? lv.R.p, inv = lo - bufK * A, st = C[i] < inv ? "已失效" : "接近";
      pk("回測", st, st === "已失效" ? "支撐失效" : "跌破支撐區（未達失效線）", `收盤站回支撐區 ${px(lo)}～${px(hi)} 之上`, `收盤跌破 ${px(inv)}（支撐下緣 − ${bufK}×ATR）`, [px(lo), px(hi + 0.25 * A)], null, { live }, ["支撐已被跌破"]);
    } else pk("回測", "資料不足", "沒有有效支撐", "下方沒有有效支撐，無法定義回測", "—", null, null);
    // 2. 突破：收盤站上有效壓力區上緣且量能確認；過去的突破紀錄要「目前仍站上」才算
    {
      const br = lv.brokenRes, R0 = br || lv.R;
      if (R0) {
        const lvl = R0.p, top = R0.hi ?? R0.p, va = ctx.volAvg && ctx.volAvg[i], v = bars[i].v, volOk = isNum(va) && isNum(v) && va > 0 ? v >= va : null;
        let st, pattern;
        if (br && C[i] < lvl) { st = "已失效"; pattern = "突破後跌回"; }
        else if (C[i] > top) {
          if (volOk === null) { st = "接近"; pattern = "站上壓力，量能資料不足"; }
          else if (!volOk) { st = "接近"; pattern = "站上壓力，量能未放大"; }
          else if (live) { st = "接近"; pattern = "盤中暫時突破（收盤才確認）"; }
          else { st = "已觸發"; pattern = "收盤確認突破"; }
        } else if (br) { st = "接近"; pattern = "回到壓力區內"; }
        else { st = top - P <= 0.5 * A ? "接近" : "未觸發"; pattern = "尚未突破"; }
        const nextRes = br ? lv.R : (lv.R2 || null);
        pk("突破", st, pattern, `收盤站上壓力${top !== lvl ? "區上緣" : ""} ${px(top)}，且成交量 ≥ 20 日均量`, `收盤跌回 ${px(lvl)} 以下`, [px(top), px(top + 0.5 * A)],
          core(lvl, nextRes ? nextRes.p : null, Math.max(P, top)), { volumeConfirmed: volOk, live });
      } else pk("突破", "資料不足", "沒有可用壓力", "上方沒有可用的壓力", "—", null, null);
    }
    // 3. 反轉：MACD 改善、扣抵有利、量價配合、結構轉強，至少 3 項，且評分從負分區回升；沒有已確認波段低點 → 沒有停損依據，不可執行
    {
      const osc = ctx.osc || [], items = [
        { name: "MACD 柱狀體連 2 日改善", ok: isNum(osc[i]) && isNum(osc[i - 1]) && isNum(osc[i - 2]) ? osc[i] > osc[i - 1] && osc[i - 1] > osc[i - 2] : null },
        { name: "MA20 扣抵值低於現價（均線易上彎）", ok: i >= 20 && isNum(C[i - 19]) ? C[i - 19] < P : null },
        { name: "上漲日量能 ≥ 20 日均量", ok: isNum(bars[i].v) && ctx.volAvg && isNum(ctx.volAvg[i]) ? C[i] > C[i - 1] && bars[i].v >= ctx.volAvg[i] : null },
        { name: "高低點結構轉強（最近低點墊高）", ok: (() => { const ls = ctx.piv.ls.filter(p => p.confirmAt <= i).slice(-2); return ls.length < 2 ? null : ls[1].p > ls[0].p; })() } ];
      let lo = Infinity; for (let k = 0; k <= 10; k++) if (isNum(TS[i - k])) lo = Math.min(lo, TS[i - k]);
      const n = items.filter(x => x.ok === true).length, known = items.filter(x => x.ok != null).length, fromNeg = isNum(TS[i]) && lo <= -20 && TS[i] > lo;
      const swing = ctx.piv.ls.filter(p => p.confirmAt <= i).slice(-1)[0], inv = swing && swing.p < P ? swing.p : null;
      const st = known < 3 ? "資料不足" : isNum(inv) && C[i] < inv ? "已失效" : fromNeg && n >= 3 ? "已觸發" : fromNeg && n >= 2 ? "接近" : "未觸發";
      const pc = inv != null ? core(inv, lv.R ? lv.R.p : null) : null;
      pk("反轉", st, st === "已觸發" ? "評分回升＋條件成立" : "—", `評分由負分區（10 日低點 ${isFinite(lo) ? r1(lo) : "—"}）回升，且下列 4 項至少 3 項成立（目前 ${n}/${known}）`,
        inv != null ? `收盤跌破最近波段低點 ${px(inv)}` : "沒有已確認的波段低點", [px(P - 0.5 * A), px(P + 0.25 * A)], pc, { checks: items, live }, inv == null ? ["沒有已確認的波段低點可當停損依據"] : []);
    }
    const pri = { 已觸發: 0, 接近: 1, 未觸發: 2, 已失效: 3, 資料不足: 4 }, rel = [...out].sort((a, b) => pri[a.status] - pri[b.status])[0];
    return { available: true, date: bars[i].d, live, list: out, relevant: rel && pri[rel.status] <= 1 ? rel.name : null, note: "型態成立不等於正式買進；交易資格另外檢查停損依據、淨風報比與資料條件。不加進評分、不改變交易建議" };
  }

  /** v4.3 候選品質模型研究：樣本內／樣本外、消融（拿掉一項）、敏感度（各權重 ±10）。
   *  標的：訊號日之後 h 日的收盤報酬（以訊號日 ATR 標準化）。只看第 i 根以前資料算分，未來報酬只用來評估。
   *  回傳的是「分數高低與後續報酬的關係」，不是勝率，也不證明可獲利。 */
  function qualityStudy(ctx, TS, s, o = {}) {
    const h = o.horizon || 10, from = Math.max(o.from ?? 0, 60), to = Math.min(o.to ?? ctx.last, ctx.last - h), rows = []; let skip = 0;
    for (let i = from; i <= to; i++) {
      if (!isNum(TS[i]) || !isNum(ctx.atr[i]) || !(ctx.atr[i] > 0)) { skip++; continue; }
      const q = quality(ctx, i, TS, 1, s), c = q.candidate; if (!c) continue;
      const fwd = (ctx.C[i + h] - ctx.C[i]) / ctx.atr[i]; if (!isNum(fwd)) { skip++; continue; }
      rows.push({ i, d: ctx.bars[i].d, fwd, cur: q.score, parts: Object.fromEntries(c.parts.map(x => [x.key, x.score])), ts: TS[i] });
    }
    const keys = Object.keys(CAND_W), score = (r, W) => { let n = 0, a = 0; for (const k of keys) { a += W[k]; if (isNum(r.parts[k])) n += r.parts[k] * W[k]; } return a ? 100 * n / a : null; };
    const rank = v => { const ix = v.map((x, k) => [x, k]).sort((a, b) => a[0] - b[0]), r = Array(v.length); let k = 0;
      while (k < ix.length) { let j = k; while (j + 1 < ix.length && ix[j + 1][0] === ix[k][0]) j++; for (let m = k; m <= j; m++) r[ix[m][1]] = (k + j) / 2; k = j + 1; } return r; };
    const spearman = (x, y) => { if (x.length < 10) return null; const rx = rank(x), ry = rank(y), n = x.length, mx = (n - 1) / 2;
      let sxy = 0, sxx = 0, syy = 0; for (let k = 0; k < n; k++) { sxy += (rx[k] - mx) * (ry[k] - mx); sxx += (rx[k] - mx) ** 2; syy += (ry[k] - mx) ** 2; } return sxx && syy ? r2(sxy / Math.sqrt(sxx * syy)) : null; };
    const evalW = (rs, f) => { const v = rs.map(r => ({ s: f(r), y: r.fwd })).filter(x => isNum(x.s)); if (v.length < 15) return { n: v.length, ic: null };
      const srt = [...v].sort((a, b) => a.s - b.s), k3 = Math.floor(v.length / 3), avg = a => r2(a.reduce((t, x) => t + x.y, 0) / a.length);
      return { n: v.length, ic: spearman(v.map(x => x.s), v.map(x => x.y)), top: avg(srt.slice(-k3)), bottom: avg(srt.slice(0, k3)), spread: r2(avg(srt.slice(-k3)) - avg(srt.slice(0, k3))) }; };
    // v4.3.1 Purged Split：樣本內最後幾筆的「後續 h 日報酬」會跨進樣本外期間 → 剔除，避免資訊重疊
    const cut = Math.floor(rows.length * (o.split ?? 0.6)), OOS = rows.slice(cut), oos0 = OOS.length ? OOS[0].i : Infinity;
    const IS = rows.slice(0, cut).filter(r => r.i + h < oos0), purged = cut - IS.length;
    const both = f => ({ inSample: evalW(IS, f), outOfSample: evalW(OOS, f) });
    const ablation = keys.map(k => ({ drop: k, ...both(r => score(r, { ...CAND_W, [k]: 0 })) }));
    const sens = []; for (const k of keys) for (const dlt of [-10, 10]) { const W = { ...CAND_W, [k]: Math.max(0, CAND_W[k] + dlt) }; sens.push({ key: k, delta: dlt, ...both(r => score(r, W)) }); }
    const span = a => (a.length ? [a[0].d, a[a.length - 1].d] : null);
    return { horizon: h, rows: rows.length, splitDate: OOS[0] ? OOS[0].d : null, purged, samples: { inSample: IS.length, outOfSample: OOS.length },
      periods: { inSample: span(IS), outOfSample: span(OOS) }, skipped: skip,
      missingPolicy: "沒有趨勢評分、ATR 或後續報酬的日子整天略過；四項分數中缺少的項目以 0 分計（不重新正規化），與正式品質分數相同", weights: CAND_W, current: both(r => r.cur), candidate: both(r => score(r, CAND_W)), ablation, sensitivity: sens,
      note: "IC＝分數與後續 " + h + " 日報酬（ATR 單位）的等級相關；top／bottom＝分數前／後三分之一的平均後續報酬。樣本重疊（相鄰日的後續報酬互相重疊），統計顯著性偏高估。不代表勝率或獲利。" };
  }
  /** v4.3 候選進場品質權重（研究用） */
  const CAND_W = { rrNet: 35, heat: 20, supValid: 30, mom: 15 };
  /** 缺少就不能產生正式買進的品質項目（即時與回測共用 decideFlat） */
  const BLOCKING_MISSING = ["有效停損位置"];
  /** 進場品質（0～100）。side：1 做多、-1 做空（對稱）。缺停損或目標時標示無法完整評估，不補假分數。 */
  function quality(ctx, i, TS, side, s, o = {}) {
    const c = cfgOf(s).quality, C = ctx.C, A = ctx.atr[i], P = isNum(o.P) ? o.P : C[i];
    if (!isNum(A) || A <= 0) return { score: null, grade: "無法評估", complete: false, missing: ["ATR"], comps: [] };
    const lv = cfgOf(s).levelSource === "zones" ? levelsForZones(ctx, i, P, s, o.zones) : levelsFor(ctx, i, P), mirror = side < 0;
    // 做空對稱：支撐↔壓力
    const near = mirror ? lv.R : lv.S, far = mirror ? lv.S : lv.R;
    const tt = mirror ? { type: "—", why: "做空型態未分類" } : tradeType(ctx, i, lv, TS, o.F);
    const comps = [], missing = [], flags = {};
    // 停損：最近有效支撐 − 緩衝；沒有有效支撐 → 無有效停損
    const buf = A * s.atr.stopMult;
    // v4.3：停損與目標取到跳動單位（保守方向），另算扣成本的淨風報比（正式門檻用淨值）
    const BTmod = BTget(), RND = (px, role) => (BTmod && px != null ? BTmod.roundPx(px, side, role) : px);
    const stop = near ? RND(mirror ? near.p + buf : near.p - buf, "stop") : null, risk = stop == null ? null : (P - stop) * side;
    let target = null, rr = null, rrNet = null, rrMethod = null;
    const fr = mirror ? (lv.S && lv.S.p <= P - 0.5 * A ? lv.S : null) : (lv.R && lv.R.p >= P + 0.5 * A ? lv.R : null);
    if (fr) { target = RND(fr.p, "target"); rrMethod = "target"; }
    else if (!far || tt.type === "突破") rrMethod = "trail";   // 上方沒有任何有效壓力（創高）或突破型態：趨勢追蹤，用停損距離評估，不虛構目標價
    if (risk != null && risk > 0 && target != null) {
      rr = r2((target - P) * side / risk);
      const cs = s.costs || {}, mult = { TXF: 200, MXF: 50, TMF: 10 }[s.product] || 10;
      rrNet = BTmod ? BTmod.netRR({ side, entry: P, stop, target, mult, slip: cs.slipPts, commission: cs.commission, taxRate: cs.taxRate }) : rr;
    }
    // (1) 風報比
    let sRR = null, dRR;
    if (risk == null || risk <= 0) { missing.push("有效停損位置"); dRR = "沒有有效支撐，無法定出停損"; }
    else if (rrMethod === "target") { const v = rrNet ?? rr; sRR = v >= 3 ? 1 : v >= 2 ? 0.75 : v >= 1.5 ? 0.5 : v >= 1 ? 0.25 : 0; dRR = `淨 1 : ${r2(v)}（未扣成本 1 : ${rr}）`; }
    else if (rrMethod === "trail") { const k = risk / A; sRR = k <= 1.5 ? 0.8 : k <= 2.5 ? 0.6 : k <= 3.5 ? 0.4 : 0.2; dRR = `無上方壓力，停損距離 ${r1(k)}×ATR（移動停利評估）`; }
    else { missing.push("目標價"); dRR = `${mirror ? "下方" : "上方"} 0.5×ATR 內有壓力或沒有可用目標`; if (far && Math.abs(far.p - P) < 0.5 * A) flags.nearRes = true; }
    comps.push({ key: "rr", name: "風險報酬比", w: c.wRR, score: sRR, detail: dRR });
    // (2) 乖離與過熱：MA20 乖離的滾動百分位（只用當時以前的資料）
    const bp = ctx.pctAt(ctx.bias[20], i), bv = ctx.bias[20][i], b3 = ctx.bias[20][i - 3];
    let sH = null, dH = "百分位資料不足";
    if (isNum(bp)) {
      const p = mirror ? 100 - bp : bp, conv = isNum(b3) && Math.abs(bv) < Math.abs(b3);
      const trendOk = isNum(TS[i]) && TS[i] * side >= 20;
      if (p >= 95) { sH = 0; flags.overheat = true; } else if (p >= 80) { sH = 0.4; flags.warm = true; } else if (p >= 50) sH = 0.8; else sH = trendOk || tt.type === "回測" ? 1 : 0.5;   // 低乖離不自動視為好位置：需趨勢或支撐配合
      if (conv && p >= 80) sH = Math.min(1, sH + 0.1);
      dH = `MA20 乖離 ${r2(bv)}%，第 ${r1(bp)} 百分位（${bv >= 0 ? "正" : "負"}乖離${conv ? "、收斂中" : ""}）`;
    } else missing.push("乖離百分位");
    comps.push({ key: "heat", name: "乖離與過熱", w: c.wHeat, score: sH, detail: dH });
    // (3) 支撐位置：距離以 ATR 標準化，只算仍有效（未被收盤跌破）的支撐；接近壓力扣分
    let sS = null, dS = "沒有有效支撐";
    if (near) {
      const dist = Math.abs(P - near.p) / A; sS = dist <= 1 ? 1 : dist <= 2 ? 0.75 : dist <= 3 ? 0.5 : 0.25;
      const resD = far ? Math.abs(far.p - P) / A : null;
      if (resD != null && resD < 1 && tt.type !== "突破") { sS *= 0.5; flags.nearRes = true; }
      dS = `${mirror ? "壓力" : "支撐"} ${r2(near.p)}，距離 ${r1(dist)}×ATR${resD != null ? `；${mirror ? "支撐" : "壓力"} ${r2(far.p)} 距 ${r1(resD)}×ATR` : ""}`;
    }
    comps.push({ key: "sup", name: "支撐位置", w: c.wSup, score: sS, detail: dS });
    // (4) 評分動能：5 日變化（3、5 日同向才給高分）
    const L = lifecycle(TS, i, s); let sM = null, dM = "評分歷史不足";
    if (isNum(L.ch5)) { const v = L.ch5 * side, agree = isNum(L.ch3) && Math.sign(L.ch3) === Math.sign(L.ch5); sM = v >= 15 && agree ? 1 : v >= 5 ? 0.75 : v > -5 ? 0.5 : v > -15 ? 0.25 : 0; dM = `5 日 ${L.ch5 > 0 ? "+" : ""}${L.ch5}、3 日 ${L.ch3 > 0 ? "+" : ""}${L.ch3}（${L.stage}）`; }
    comps.push({ key: "mom", name: "評分動能", w: c.wMom, score: sM, detail: dM });
    let num = 0, den = 0, all = 0; for (const x of comps) { all += x.w; if (isNum(x.score)) { num += x.score * x.w; den += x.w; } }
    // v4.3 候選品質模型（研究用，不影響決策）：淨風報比 35、乖離過熱 20、支撐「有效性」30、評分動能 15。
    // 支撐只看有效性（強度、有效測試次數），不再看距離 → 避免「支撐近」同時讓風報比與支撐分數加分
    const cand = (() => {
      const W = CAND_W, sV = !near ? null : near.zone ? (near.strength >= 60 ? 1 : near.strength >= 35 ? 0.7 : (near.tests || 0) >= 1 ? 0.4 : 0.2) + Math.min(0.2, 0.1 * Math.max(0, (near.tests || 0) - 1)) : 0.5;
      const parts = [{ key: "rrNet", w: W.rrNet, score: sRR }, { key: "heat", w: W.heat, score: sH }, { key: "supValid", w: W.supValid, score: sV == null ? null : Math.min(1, sV) }, { key: "mom", w: W.mom, score: sM }];
      let n = 0, a = 0; for (const x of parts) { a += x.w; if (isNum(x.score)) n += x.score * x.w; }
      return { score: a ? r1(100 * n / a) : null, parts, research: true, note: "候選模型：只供研究比較，未通過樣本外、消融與敏感度檢查前不作為預設" };
    })();
    // v4.1：缺少的項目以 0 計（不重新正規化），避免缺資料反而變高分；另外列出覆蓋率與缺少項目
    const score = den ? r1(100 * num / all) : null, complete = missing.length === 0;
    const grade = score == null ? "無法評估" : !complete ? "無法完整評估" : score >= c.good ? "品質較佳" : score >= c.buy ? "符合觀察條件" : score >= c.wait ? "等待確認" : "品質較差";
    return { levelSource: cfgOf(s).levelSource, side, score, normalizedScore: den ? r1(100 * num / den) : null, coverage: all ? r1(den / all * 100) : 0, grade, complete, missing, comps, type: tt.type, typeWhy: tt.why, flags,
      blocking: BLOCKING_MISSING.filter(m => missing.includes(m)), experimental: true, calibrated: false, candidate: cand,
      overlap: "風報比與支撐位置都會因為支撐較近而加分（停損近 → 風報比高、支撐距離短），同一條件被重複獎勵；本版只揭露、未調整權重",
      price: r2(P), stop: r2(stop), target: r2(target), rr, rrNet, rrMethod, stopSource: near ? "level" : null, targetSource: rrMethod === "target" ? "level" : rrMethod === "trail" ? "trend" : null, riskPts: r2(risk), stopATR: risk == null ? null : r2(risk / A), atr: r2(A),
      support: near ? { price: r2(near.p), date: near.d } : null, resistance: far ? { price: r2(far.p), date: far.d } : null, bias20Pct: r1(bp),
      structureFail: lv.S ? r2(lv.S.p) : null, atrStop: r2(P - side * 2 * A), brokenSup: lv.brokenSup ? { price: r2(lv.brokenSup.p), at: ctx.bars[lv.brokenSup.brokenAt].d } : null };
  }

  /* ---------- 1.4 資料可信度與市場風險（分開） ---------- */
  function reliability(o) {
    const items = [
      { name: "資料完整性", ok: o.complete === true ? true : o.complete === false ? false : null, v: o.complete === false ? "歷史不完整" : o.complete == null ? "未提供（無法確認）" : "完整" },
      { name: "資料更新", ok: o.stale ? false : o.dataState === "unknown" ? null : o.dataState == null ? null : true, v: o.stale ? "過期" : o.dataState === "unknown" || o.dataState == null ? "無法確認" : "正常" },
      { name: "因子覆蓋率", ok: isNum(o.coverage) && o.coverage >= (o.minCoverage ?? 80), v: isNum(o.coverage) ? `${o.coverage}%` : "N/A" },
      { name: "重要因子", ok: !(o.keyMissing && o.keyMissing.length), v: o.keyMissing && o.keyMissing.length ? "缺 " + o.keyMissing.join("、") : "齊全" },
      { name: "日 K", ok: true, v: o.partial ? "未收盤（暫時）" : "已收盤", info: true },
      { name: "週 K", ok: true, v: o.weekPartial ? "本週未完成" : "已完成", info: true },
      { name: "轉倉", ok: !o.rollIssue, v: o.rollIssue || (o.rollDays != null && o.rollDays <= 3 ? `轉倉後第 ${o.rollDays} 日` : "正常"), info: !o.rollIssue },
      { name: "報價來源", ok: o.sourceVerified === false ? false : o.quoteSource ? true : null, v: o.quoteSource || "未提供（無法確認）" },
    ];
    const bad = items.filter(x => x.ok === false && !x.info), unk = items.filter(x => x.ok == null && !x.info);
    const level = bad.some(x => ["資料更新", "資料完整性", "重要因子"].includes(x.name)) ? "不可用" : bad.length ? "受限" : unk.length ? "未完全確認" : "可信";
    return { level, items, issues: [...bad, ...unk].map(x => `${x.name}：${x.v}`), unknown: unk.map(x => x.name) };
  }
  function marketRisk(ctx, i, Q, s, o = {}) {
    const A = ctx.atr[i], ap = ctx.pctAt(ctx.atr.map((a, k) => (isNum(a) ? a / (ctx.C[k] - (ctx.AD[k] || 0)) : null)), i);
    let gap = null; for (let k = 0; k < 20 && i - k > 0; k++) { const g = Math.abs(ctx.bars[i - k].o - ctx.C[i - k - 1]) / (ctx.atr[i - k - 1] || A); gap = Math.max(gap ?? 0, g); }
    const items = [
      { name: "ATR 波動", v: isNum(ap) ? `第 ${r1(ap)} 百分位` : "N/A", lvl: !isNum(ap) ? null : ap >= 90 ? 2 : ap >= 70 ? 1 : 0 },
      { name: "價格過熱", v: Q && isNum(Q.bias20Pct) ? `乖離第 ${Q.bias20Pct} 百分位` : "N/A", lvl: !Q || !isNum(Q.bias20Pct) ? null : Q.bias20Pct >= 95 ? 2 : Q.bias20Pct >= 80 ? 1 : 0 },
      { name: "停損距離", v: Q && isNum(Q.stopATR) ? `${Q.stopATR}×ATR` : "N/A", lvl: !Q || !isNum(Q.stopATR) ? null : Q.stopATR > 3.5 ? 2 : Q.stopATR > 2.5 ? 1 : 0 },
      { name: "跳空風險", v: isNum(gap) ? `20 日最大跳空 ${r2(gap)}×ATR` : "N/A", lvl: !isNum(gap) ? null : gap >= 1.5 ? 2 : gap >= 0.8 ? 1 : 0 },
      { name: "部位風險", v: o.posRisk || "N/A", lvl: o.posRiskLvl ?? null },
      { name: "外部與事件", v: o.ext || "N/A（無可靠資料來源時不納入）", lvl: o.extLvl ?? null },
    ];
    const lv = items.map(x => x.lvl).filter(isNum), mx = lv.length ? Math.max(...lv) : null, missing = items.filter(x => !isNum(x.lvl)).map(x => x.name);
    // v4.1：只代表已評估的項目，未評估的項目另外列出，不給「全部檢查過」的印象
    const base = mx == null ? "N/A" : mx >= 2 ? "高" : mx === 1 ? "中" : "低";
    return { level: base, label: mx == null ? "N/A" : `${base}（已評估 ${lv.length}／${items.length} 項）`, evaluated: items.filter(x => isNum(x.lvl)).map(x => x.name), missing, items };
  }

  /* ---------- 3. 交易決策（空手與持倉分開） ---------- */
  const BAD_REG = ["空頭加速", "空頭延續", "多頭衰退"];
  /** 空手決策（只做多；做空沿用 v3 的做空設定，不在 v4 產生） */
  function decideFlat(x, s) {
    const c = cfgOf(s), SS = s.scoreStrategy, Q = x.quality, R = x.regime || { state: "狀態不明" }, L = x.life || {}, why = [];
    if (x.blocks && x.blocks.length) return { signal: "觀望", reasons: [x.blocks[0]], formal: false };
    if (!isNum(x.ts)) return { signal: "觀望", reasons: ["沒有趨勢評分"], formal: false };
    const bull = x.ts >= SS.entry, bad = BAD_REG.includes(R.state);
    if (bull && !bad) {
      if (!Q || BLOCKING_MISSING.some(m => Q.missing.includes(m))) return { signal: "觀望", reasons: ["缺有效停損位置，不給正式買進"], formal: false };
      const rrOk = Q.rrMethod === "target" ? (Q.rrNet ?? Q.rr) >= s.rr.min : Q.rrMethod === "trail" ? Q.stopATR <= 3 : false;
      if (Q.score >= c.quality.buy && rrOk) { why.push(`趨勢 ${r1(x.ts)}，${R.state}`); why.push(`${Q.type}，品質 ${Q.score}`); why.push(Q.rrMethod === "target" ? `淨風報比 1 : ${r2(Q.rrNet ?? Q.rr)}` : `停損 ${Q.stopATR}×ATR`); return { signal: "買進", reasons: why, formal: true }; }
      if (Q.flags.nearRes || (Q.rrMethod == null && Q.missing.includes("目標價"))) return { signal: "等待突破", reasons: [`壓力 ${Q.resistance ? Q.resistance.price : "—"} 太近`, Q.rr != null ? `淨風報比 1 : ${r2(Q.rrNet ?? Q.rr)}` : "沒有可用目標"].slice(0, 3), formal: false };
      if (Q.flags.overheat || Q.flags.warm) return { signal: "等待回測", reasons: [`乖離第 ${Q.bias20Pct} 百分位`, `品質 ${Q.score}`], formal: false };
      if (!rrOk) return { signal: "等待回測", reasons: [Q.rrMethod === "target" ? `淨風報比 1 : ${r2(Q.rrNet ?? Q.rr)} 不足 ${s.rr.min}` : `停損 ${Q.stopATR}×ATR 太遠`], formal: false };
      return { signal: "等待回測", reasons: [`品質 ${Q.score} 未達 ${c.quality.buy}`], formal: false };
    }
    if (!bull && (["負分改善", "初步轉強"].includes(L.stage) || ["跌深反彈", "初步反轉"].includes(R.state) && R.dir !== -1)) return { signal: "等待反轉", reasons: [`評分 ${r1(x.ts)}（${L.stage}）`, R.state].slice(0, 3), formal: false };
    if (bull && bad) return { signal: "觀望", reasons: [`市場狀態：${R.state}`], formal: false };
    return { signal: "觀望", reasons: [`評分 ${r1(x.ts)} 未達 ${SS.entry}`], formal: false };
  }
  /** 持倉決策：與進場品質無關（品質下降不等於出場） */
  function decideHold(x, s) {
    const c = cfgOf(s), SS = s.scoreStrategy, R = x.regime || {}, L = x.life || {}, Q = x.quality || {};
    if (x.stopHit) return { signal: "出場", reasons: ["觸及停損"] };
    if (x.exitSignal) return { signal: "出場", reasons: [x.exitWhy || `評分低於 ${SS.exit}`] };
    if (x.structureFail) return { signal: "出場", reasons: [x.structureFail] };
    if (x.unreliable) return { signal: "無法確認", reasons: ["資料過期或狀態未知，無法確認出場條件"], uncertain: true };
    if (x.uncertain) return { signal: "無法確認", reasons: [x.uncertainWhy || "停損或評分無法確認"], uncertain: true };
    // 減碼的比例、只有 1 口時的處理與回測規則尚未定義：只顯示轉弱警示，不指定口數、不改動持倉
    if (R.state === "多頭衰退") return { signal: "轉弱警示", reasons: ["市場狀態：多頭衰退", `評分 5 日 ${L.ch5}`], experimental: true, warnOnly: true };
    if (L.stage === "動能衰退" && isNum(Q.bias20Pct) && Q.bias20Pct >= c.hold.reduceHeatPct) return { signal: "轉弱警示", reasons: ["評分動能衰退", `乖離第 ${Q.bias20Pct} 百分位`], experimental: true, warnOnly: true };
    return { signal: "持有", reasons: [`評分 ${r1(x.ts)}，${R.state || "—"}`] };
  }
  /** 3.3 停損後重新進場檢查（不無條件重進、也不永久忽略） */
  function reentry(ctx, i, TS, lastExit, Q, s) {
    if (!lastExit || !isNum(lastExit.level)) return null;
    const C = ctx.C, k = lastExit.idx, L = lifecycle(TS, i, s), ma20 = ctx.mas[20][i];
    const lv = levelsFor(ctx, i, C[i]), struct = ctx.piv.ls.filter(p => p.confirmAt <= i && p.i > k).slice(-1)[0];
    const prevLow = ctx.piv.ls.filter(p => p.confirmAt <= k).slice(-1)[0];
    const items = [
      { name: "重新站回停損位／支撐", ok: C[i] > lastExit.level },
      { name: "收盤站回 MA20", ok: isNum(ma20) && C[i] > ma20 },
      { name: "突破後回測成功", ok: Q && Q.type === "回測" },
      { name: "評分重新改善", ok: isNum(L.ch5) && L.ch5 > 0 && isNum(TS[i]) && TS[i] > (isNum(TS[k]) ? TS[k] : -Infinity) },
      { name: "高低點結構轉強", ok: !!(struct && prevLow && struct.p > prevLow.p) || !!(lv.brokenRes) },
      { name: "重新進場風報比", ok: !!Q && (Q.rrMethod === "target" ? (Q.rrNet ?? Q.rr) >= s.rr.min : Q.rrMethod === "trail" && Q.stopATR <= 3) },
    ];
    const n = items.filter(x => x.ok).length;
    return { since: ctx.bars[k].d, level: r2(lastExit.level), items, passed: n, ok: n >= 4 && items[5].ok, label: n >= 4 && items[5].ok ? "可考慮重新進場" : "尚未符合重新進場" };
  }

  /* ---------- 2.4 量價型態（描述用，不加入總分） ---------- */
  function volumePatterns(ctx, i) {
    const bars = ctx.bars, C = ctx.C, b = bars[i], out = [], A = ctx.atr[i] || 0;
    const rv = (fld, avg) => (isNum(b[fld]) && isNum(avg[i]) && avg[i] > 0 ? b[fld] / avg[i] : null);
    const rf = rv("v", ctx.volAvg), rs = ctx.vfld === "sa" ? rv("sa", ctx.facVolAvg) : null, r = isNum(rs) ? rs : rf;
    if (!isNum(r) || i < 1) return { items: [], ratioFut: r2(rf), ratioSpot: r2(rs), agree: null };
    const up = C[i] > C[i - 1], big = r >= 1.3, small = r <= 0.8, bp = ctx.pctAt(ctx.bias[20], i), rng = b.h - b.l || 1;
    if (big && up) out.push("放量上漲"); if (small && up) out.push("縮量上漲"); if (big && !up) out.push("放量下跌"); if (small && !up) out.push("縮量下跌");
    if (r >= 2 && isNum(bp) && bp >= 90 && Math.abs(b.c - b.o) < 0.3 * rng && (b.h - Math.max(b.o, b.c)) > 0.4 * rng) out.push("高檔爆量滯漲");
    if (r >= 2 && isNum(bp) && bp <= 10 && (Math.min(b.o, b.c) - b.l) > 0.5 * rng) out.push("低檔爆量長下影線");
    const lv = levelsFor(ctx, i - 1, C[i - 1]);
    if (big && lv.R && C[i - 1] <= lv.R.p && C[i] > lv.R.p) out.push("放量突破");
    if (small && lv.S && b.l <= lv.S.p + A * ctx.s.pivot.zoneATR && C[i] >= lv.S.p) out.push("縮量回測");
    for (let k = 1; k <= 5 && i - k > 0; k++) { const L2 = levelsFor(ctx, i - k - 1, C[i - k - 1]);
      if (L2.R && C[i - k - 1] <= L2.R.p && C[i - k] > L2.R.p && C[i] < L2.R.p) { out.push(`假突破（${bars[i - k].d} 突破 ${r2(L2.R.p)} 後跌回）`); break; }
      if (L2.S && C[i - k - 1] >= L2.S.p && C[i - k] < L2.S.p && C[i] > L2.S.p) { out.push(`假跌破（${bars[i - k].d} 跌破 ${r2(L2.S.p)} 後站回）`); break; } }
    const cls = v => (!isNum(v) ? null : v >= 1.3 ? 1 : v <= 0.8 ? -1 : 0);
    return { items: out, ratioFut: r2(rf), ratioSpot: r2(rs), agree: isNum(rs) && isNum(rf) ? cls(rs) === cls(rf) : null, position: isNum(bp) ? (bp >= 80 ? "高檔" : bp <= 20 ? "低檔" : "中段") : "N/A" };
  }

  /* ---------- 整段序列：回測閘門（與即時決策用同一個 decideFlat） ---------- */
  function series4(ctx, ser, s, o = {}) {
    const c = cfgOf(s), T = trendSeries(ctx, ser, o.model || c.trendModel), from = Math.max(0, ser.SC.findIndex(v => v != null));
    const REG = regimeSeries(ctx, T.TS, from, ctx.last, s), Q = Array(ctx.n).fill(null), D = Array(ctx.n).fill(null), GATE = Array(ctx.n).fill(false), GSTOP = Array(ctx.n).fill(null), GTGT = Array(ctx.n).fill(null);
    for (let i = from; i <= ctx.last; i++) {
      if (!isNum(T.TS[i])) continue;
      const q = quality(ctx, i, T.TS, 1, s, { F: ser.FS[i] }), life = lifecycle(T.TS, i, s);
      const blocks = []; if (!isNum(T.COV[i]) || T.COV[i] < s.minCoverage) blocks.push(`覆蓋率 ${T.COV[i]}%`); if (T.KEY[i] && T.KEY[i].length) blocks.push("重要因子缺資料");
      if (isNum(T.RAW[i]) && T.TS[i] >= s.scoreStrategy.entry && T.RAW[i] < s.scoreStrategy.entry) blocks.push("缺資料使分數跨過門檻");
      const d = decideFlat({ ts: T.TS[i], quality: q, regime: REG[i], life, blocks }, s);
      Q[i] = q.score; D[i] = d.signal; GATE[i] = d.signal === "買進"; GSTOP[i] = q.stop; GTGT[i] = q.rrMethod === "target" ? q.target : null;
    }
    return { ...T, REG, Q, D, GATE, GSTOP, GTGT };
  }

  return { BLOCKING_MISSING, DEFAULTS, LIMITS, cfgOf, validate, macdCand, weeklyCompleted, trendAt, trendSeries, lifecycle, regimeRaw, regimeSeries, levelsFor, tradeType, quality, qualityStudy, CAND_W, scenarios,
    reliability, marketRisk, decideFlat, decideHold, reentry, volumePatterns, series4, REGIME_DIR };
})();
if (typeof module !== "undefined") module.exports = Eval4;

/* 台指期多空判斷 — 共用計算引擎（瀏覽器、Worker API、單元測試共用同一份）
 * 所有預設權重與門檻都是待回測驗證的策略參數，不代表已驗證的勝率。 */
const Engine = (() => {
  const VERSION = "4.0.0";
  const IND = typeof Indicators !== "undefined" ? Indicators : (typeof require === "function" ? require("./indicators.js") : null);
  const TZ = "Asia/Taipei";
  const FACTORS = [
    ["weekly", "週線趨勢"], ["align", "日線均線排列"], ["slope", "均線斜率與扣抵"], ["structure", "高低點結構"],
    ["macd", "MACD 動能"], ["volume", "量價關係"], ["boll", "布林通道"], ["bias", "均線乖離率"]];
  const FNAME = Object.fromEntries(FACTORS);
  const DED_MAS = [5, 10, 20, 60];
  const KEY_FACTORS = ["weekly", "structure"];   // 缺少就不產生正式進場訊號（v4 P0）

  const DEFAULTS = {
    version: 3,
    product: "TXF", session: "auto", kline: "full", history_days: 600,
    weights: { weekly: 15, align: 15, slope: 10, structure: 20, macd: 15, volume: 15, boll: 5, bias: 5 },
    enabled: { weekly: true, align: true, slope: true, structure: true, macd: true, volume: true, boll: true, bias: true },
    thresholds: { strongBull: 50, bull: 20, bear: -20, strongBear: -50 },
    minCoverage: 80,
    trustYahoo: true,
    quotePrimary: "yahoo",
    quoteRefreshSec: 10,
    costs: { commission: 20, taxRate: 0.00002, slipPts: 1 },   // 交易計畫與回測共用的成本：手續費（元／口／邊）、期交稅率、滑價（點／邊）     // 盤中自動更新間隔（秒）：5～60；連續失敗時自動放慢   // 即時報價主要來源：yahoo（預設，期交所為備援）或 taifex（期交所優先）
    // v4.0（實驗性）：所有候選權重與門檻集中在這裡；未經驗證前趨勢模型與決策模型都維持 v3
    v4: { trendModel: "v3", decisionModel: "v3", levelSource: "zones", candWeights: { weekly: 15, align: 15, slope: 10, structure: 25, macd: 15, volume: 15, boll: 5, bias: 0 },
      quality: { wRR: 35, wHeat: 25, wSup: 25, wMom: 15, buy: 60, good: 75, wait: 40 }, regime: { confirm: 3, bull: 20, bear: -20, adxStrong: 25, adxWeak: 20, fast: 20, deep: 8 }, hold: { reduceHeatPct: 95 } },   // v3.9.1：使用者認定 Yahoo 股市台指期近一報價可用 → 視同正式即時報價（可在設定關閉）
    rr: { min: 2, lots: 1 },
    deduction: { days: 5, factorDays: 3, slopeN: 3, flatPct: 0.02, actualShare: 70, slopeContinuous: false },   // slopeContinuous：斜率因子改用連續分數（實驗性，預設關閉）
    macd: { fast: 12, slow: 26, sig: 9, fadeBars: 3 },
    boll: { n: 20, k: 2, squeezePct: 20 },
    pctDays: 252,
    volume: { n: 20, hi: 1.3, lo: 0.8, source: "spot" },   // source：量價因子用的量能（spot＝證交所加權指數成交金額 FMTQIK；futures＝台指期全部月份成交量）
    pivot: { lookback: 3, zoneATR: 0.25 },
    atr: { n: 14, stopMult: 0.5, targetATR: 3, trailATR: 2 },
    risk: { hotPct: 95, coldPct: 5, staleMin: 10, maxLossNT: 0 },   // maxLossNT：單筆最大虧損金額（元，0＝不設），用來算可操作口數
    allowShort: true,
    momentum: { strong: 20, mild: 5 },
    strategies: {
      common: { stopATR: 0.25, minRR: 2, minCoverage: 80, validDays: 2 },
      // v3.4 放寬：觀察／確認條件改為「N 項中至少 M 項」（obsMin／confMin），門檻放寬；風報比、資料覆蓋率、風險限制仍是必要條件
      A: { on: true, deepScore: -40, lookback: 20, improve: 15, minScore: -30, macdDays: 2, crossDays: 5, shortPivot: 2, noNewLowDays: 10, supportTolATR: 0.5, obsMin: 3 },
      B: { on: true, minScore: 10, pullbackDays: 8, supportTolATR: 0.5, volShrink: 1.0, obsMin: 3, confMin: 1 },
      C: { on: true, minScore: 30, nearATR: 1, breakATR: 0.05, volHi: 1.2, maxChaseATR: 1.5, obsMin: 2, confMin: 1 },
    },
    indicators: IND ? JSON.parse(JSON.stringify(IND.DEFAULTS)) : {},
    aux: IND ? JSON.parse(JSON.stringify(IND.AUX_DEFAULT)) : {},
    // 多維度市場資料（獨立評分，不加入總分）：下載範圍與自訂事件
    market: { chipDays: 365, breadthDays: 20, bfiDays: 20, events: "" },
    stratRev: 2,
    // 評分策略（v3.5 起唯一的交易策略；只做多）：收盤評分 ≥ entry 隔日開盤進場、收盤評分 < exit 隔日開盤出場；stopATR＝進場價 − N×ATR 停損（0＝不設）
    scoreStrategy: { entry: 20, exit: 10, stopATR: 2, trailATR: 0, useLive: false, cross: false, crossTol: 20, jumpAlert: true, jumpDays: 3, jumpRise: 50 },   // jump*：評分快速回升「提醒」（只提醒、不是進場條件，待驗證）   // cross：評分負轉正輔助進場（v3.8，預設關閉，待驗證）   // useLive：有即時報價時用盤中即時評分判斷進出場   // 策略預設值版本（2＝v3.4 放寬版）
    // 支撐壓力整合引擎（只影響區間顯示與整合風報比，不影響多空評分）
    levels: { mergeATR: 0.25, lookback: 120, vpBars: 60 },
  };
  const clone = o => JSON.parse(JSON.stringify(o));
  const isNum = v => typeof v === "number" && isFinite(v);
  const r2 = v => (v == null || !isFinite(v) ? null : Math.round(v * 100) / 100);

  /* ---------- 設定：合併、遷移、驗證、版本 ---------- */
  function mergeInto(base, src) {
    if (!src || typeof src !== "object") return base;
    for (const k of Object.keys(base)) {
      if (!(k in src)) continue;
      const b = base[k], s = src[k];
      if (b && typeof b === "object" && !Array.isArray(b)) mergeInto(b, s);
      else if (typeof b === "number") { const n = typeof s === "string" ? parseFloat(s) : s; if (isNum(n)) base[k] = n; }
      else if (typeof b === "boolean") { if (typeof s === "boolean") base[k] = s; else if (s === "true" || s === "false") base[k] = s === "true"; }
      else if (typeof b === "string" && typeof s === "string") base[k] = s;
    }
    return base;
  }
  /** 舊版（v1/v2：factors{bias,macd,boll,vol,…}、bull/bear 為正數）轉成 v3。等於舊預設值的欄位改用新預設值。 */
  function migrate(input) {
    const s = clone(DEFAULTS);
    if (!input || typeof input !== "object") return s;
    if (input.version === 3) {
      // v3.4 策略放寬：只有「仍是舊預設值」的欄位才換成新預設，使用者自己改過的值保留
      if (!(input.stratRev >= 2) && input.strategies) {
        const OLD = { A: { deepScore: -50, improve: 20, minScore: -20 }, B: { minScore: 20, pullbackDays: 5, volShrink: 0.9 }, C: { minScore: 50, breakATR: 0.1, volHi: 1.3 } };
        input = JSON.parse(JSON.stringify(input));
        for (const k in OLD) for (const f in OLD[k]) if (input.strategies[k] && input.strategies[k][f] === OLD[k][f]) delete input.strategies[k][f];
      }
      const out = mergeInto(s, input); out.stratRev = 2;
      // v4.2：新安裝預設收盤判斷；既有設定沒有明寫此欄位時沿用舊預設（盤中），不默默改變
      if (!(input.scoreStrategy && typeof input.scoreStrategy.useLive === "boolean")) out.scoreStrategy.useLive = true;
      // v4.2：綜合決策的支撐壓力依據新預設為有效區；舊設定沒有此欄位時沿用當時的波段高低點，不默默改變
      if (!(input.v4 && typeof input.v4.levelSource === "string")) out.v4.levelSource = "swing";
      return out;
    }
    const f = input.factors || {};
    if (["TXF", "MXF", "TMF"].includes(input.product)) s.product = input.product;
    if (["auto", "day", "night"].includes(input.session)) s.session = input.session;
    if (isNum(input.history_days) && input.history_days > 500) s.history_days = input.history_days;
    if (f.macd) for (const k of ["fast", "slow", "sig"]) if (isNum(f.macd[k])) s.macd[k] = f.macd[k];
    if (f.boll) { if (isNum(f.boll.n)) s.boll.n = f.boll.n; if (isNum(f.boll.k)) s.boll.k = f.boll.k; }
    if (f.vol) {
      if (isNum(f.vol.hi) && f.vol.hi !== 1.2) s.volume.hi = f.vol.hi;
      if (isNum(f.vol.lo) && f.vol.lo !== 0.8) s.volume.lo = f.vol.lo;
    }
    if (isNum(input.bull) && input.bull !== 30 && input.bull > 0 && input.bull < s.thresholds.strongBull) s.thresholds.bull = input.bull;
    if (isNum(input.bear) && input.bear !== 30 && input.bear > 0 && -input.bear > s.thresholds.strongBear) s.thresholds.bear = -input.bear;
    if (input.rr) {
      if (isNum(input.rr.min) && input.rr.min !== 1.5) s.rr.min = input.rr.min;
      if (isNum(input.rr.lots)) s.rr.lots = Math.max(1, Math.round(input.rr.lots));
    }
    s.scoreStrategy.useLive = true;   // 舊版設定沿用當時的盤中判斷
    return s;
  }
  function minHistoryDays(s) { return Math.ceil((s.pctDays + 70) * 7 / 5) + 20; }
  /** 回傳錯誤訊息陣列；空陣列代表合法。 */
  function validate(s) {
    const e = [], T = s.thresholds;
    const int = (v, lo, hi, name) => { if (!Number.isInteger(v) || v < lo || v > hi) e.push(`${name}需為 ${lo}–${hi} 的整數`); };
    const rng = (v, lo, hi, name) => { if (!isNum(v) || v < lo || v > hi) e.push(`${name}需介於 ${lo} 與 ${hi}`); };
    let wsum = 0;
    for (const [k, mx] of [["A", 5], ["B", 5], ["C", 4]]) { const L = s.strategies && s.strategies[k]; if (!L) continue;
      if (L.obsMin != null) int(L.obsMin, 0, mx, `策略 ${k} 觀察條件最少符合項數`); if (k !== "A" && L.confMin != null) int(L.confMin, 0, 2, `策略 ${k} 確認條件最少符合項數`); }
    if (s.scoreStrategy) { const q = s.scoreStrategy; if (q.useLive != null && typeof q.useLive !== "boolean") e.push("評分策略「用即時評分」需為是或否"); rng(q.entry, -100, 100, "評分策略進場門檻"); rng(q.exit, -100, 100, "評分策略出場門檻"); rng(q.stopATR, 0, 10, "評分策略 ATR 停損倍數"); if (q.trailATR != null) rng(q.trailATR, 0, 10, "評分策略 ATR 移動停損倍數"); if (q.cross != null && typeof q.cross !== "boolean") e.push("負轉正進場需為是或否"); if (q.crossTol != null) rng(q.crossTol, 0, 100, "負轉正出場容忍分數"); if (q.jumpAlert != null && typeof q.jumpAlert !== "boolean") e.push("評分快速回升提醒需為是或否"); if (q.jumpDays != null) int(q.jumpDays, 1, 10, "快速回升比較天數"); if (q.jumpRise != null) rng(q.jumpRise, 10, 200, "快速回升分數");
      if (isNum(q.entry) && isNum(q.exit) && q.exit >= q.entry) e.push("評分策略的出場門檻必須低於進場門檻"); }
    if (s.levels) { rng(s.levels.mergeATR, 0.05, 1, "支撐壓力合併距離（×ATR）"); int(s.levels.lookback, 40, 250, "支撐壓力回看根數"); int(s.levels.vpBars, 20, 250, "成交量分布估算根數"); }
    if (s.market) { int(s.market.chipDays, 30, 1095, "法人籌碼下載天數"); int(s.market.breadthDays, 10, 60, "漲跌家數下載交易日數"); int(s.market.bfiDays, 5, 60, "現貨法人買賣超下載交易日數");
      if (typeof s.market.events !== "string" || s.market.events.length > 2000) e.push("自訂事件需為 2000 字以內的文字"); }
    for (const [k, n] of FACTORS) { rng(s.weights[k], 0, 100, `「${n}」權重`); if (s.enabled[k]) wsum += s.weights[k] || 0; }
    if (wsum <= 0) e.push("至少要啟用一個權重大於 0 的因子");
    if (!(T.strongBear >= -100 && T.strongBear < T.bear && T.bear <= 0 && T.bear < T.bull && T.bull >= 0 && T.bull < T.strongBull && T.strongBull <= 100))
      e.push("門檻需符合 -100 ≤ 強空 < 偏空 ≤ 0 ≤ 偏多 < 強多 ≤ 100，區間不可重疊");
    rng(s.minCoverage, 0, 100, "最低資料覆蓋率");
    rng(s.rr.min, 0.1, 20, "最低風報比"); int(s.rr.lots, 1, 1000, "口數");
    int(s.deduction.days, 1, 20, "扣抵預測天數"); int(s.deduction.factorDays, 1, 20, "因子用扣抵天數");
    int(s.deduction.slopeN, 1, 20, "均線斜率週期"); rng(s.deduction.flatPct, 0, 5, "持平門檻");
    rng(s.deduction.actualShare, 0, 100, "實際斜率占比");
    if (s.deduction.slopeContinuous != null && typeof s.deduction.slopeContinuous !== "boolean") e.push("斜率連續分數需為是或否");
    int(s.macd.fast, 1, 200, "MACD 快線"); int(s.macd.slow, 2, 400, "MACD 慢線"); int(s.macd.sig, 1, 200, "MACD 訊號線");
    if (s.macd.fast >= s.macd.slow) e.push("MACD 快線需小於慢線");
    int(s.macd.fadeBars, 1, 20, "柱體連續縮短根數");
    int(s.boll.n, 2, 200, "布林週期"); rng(s.boll.k, 0.1, 10, "布林標準差倍數"); rng(s.boll.squeezePct, 0, 100, "收斂百分位");
    int(s.pctDays, 20, 1000, "百分位計算天數");
    int(s.volume.n, 2, 250, "均量天數"); rng(s.volume.hi, 1, 10, "放量門檻"); rng(s.volume.lo, 0, 1, "縮量門檻");
    if (typeof s.trustYahoo !== "boolean") e.push("Yahoo 報價設定需為是或否");
    if (!s.costs || !isNum(s.costs.commission) || s.costs.commission < 0 || s.costs.commission > 1000) e.push("手續費必須在 0～1000 元");
    if (!s.costs || !isNum(s.costs.taxRate) || s.costs.taxRate < 0 || s.costs.taxRate > 0.001) e.push("期交稅率必須在 0～0.001");
    if (!s.costs || !isNum(s.costs.slipPts) || s.costs.slipPts < 0 || s.costs.slipPts > 50) e.push("滑價必須在 0～50 點");
    if (!Number.isInteger(s.quoteRefreshSec) || s.quoteRefreshSec < 5 || s.quoteRefreshSec > 60) e.push("盤中自動更新間隔必須是 5～60 秒的整數");
    if (!["yahoo", "taifex"].includes(s.quotePrimary)) e.push("即時報價主要來源必須是 Yahoo 股市或期交所");
    if (!isNum(s.risk.maxLossNT) || s.risk.maxLossNT < 0) e.push("單筆最大虧損金額不可為負數");
    { const V4v = typeof Eval4 !== "undefined" ? Eval4 : (typeof require === "function" ? (() => { try { return require("./eval4.js"); } catch (x) { return null; } })() : null); if (V4v) e.push(...V4v.validate(s)); }
    if (!(s.volume.lo < s.volume.hi)) e.push("縮量門檻需小於放量門檻");
    if (!["spot", "futures"].includes(s.volume.source)) e.push("量能來源必須是加權指數成交金額或台指期成交量");
    int(s.pivot.lookback, 1, 20, "Pivot Lookback"); rng(s.pivot.zoneATR, 0, 5, "支撐壓力區寬度");
    int(s.atr.n, 2, 100, "ATR 週期"); rng(s.atr.stopMult, 0, 10, "停損緩衝倍數");
    rng(s.atr.targetATR, 0.5, 20, "無壓力時目標 ATR 倍數"); rng(s.atr.trailATR, 0.5, 20, "移動停利 ATR 倍數");
    rng(s.risk.hotPct, 50, 100, "過熱百分位"); rng(s.risk.coldPct, 0, 50, "超跌百分位");
    if (!(s.risk.coldPct < s.risk.hotPct)) e.push("超跌百分位需小於過熱百分位");
    rng(s.risk.staleMin, 1, 1440, "報價過期分鐘數");
    rng(s.momentum.mild, 0, 200, "動能「逐漸」門檻"); rng(s.momentum.strong, 0, 200, "動能「明顯」門檻");
    if (!(s.momentum.mild < s.momentum.strong)) e.push("動能「逐漸」門檻需小於「明顯」門檻");
    const ST = s.strategies, Cm = ST.common;
    rng(Cm.stopATR, 0, 5, "策略 ATR 停損緩衝"); rng(Cm.minRR, 0.5, 20, "策略最低風報比"); rng(Cm.minCoverage, 0, 100, "策略最低覆蓋率"); int(Cm.validDays, 1, 20, "訊號有效交易日數");
    rng(ST.A.deepScore, -100, 0, "策略 A 跌深評分"); int(ST.A.lookback, 5, 120, "策略 A 回看天數"); rng(ST.A.improve, 0, 200, "策略 A 評分改善門檻");
    rng(ST.A.minScore, -100, 100, "策略 A 最低評分"); int(ST.A.macdDays, 1, 20, "策略 A MACD 確認天數"); int(ST.A.crossDays, 1, 20, "策略 A 黃金交叉有效天數");
    int(ST.A.shortPivot, 1, 10, "策略 A 短期 Pivot"); int(ST.A.noNewLowDays, 3, 60, "策略 A 不創低回看天數"); rng(ST.A.supportTolATR, 0, 5, "策略 A 支撐容許範圍");
    rng(ST.B.minScore, -100, 100, "策略 B 評分門檻"); int(ST.B.pullbackDays, 1, 20, "策略 B 回測天數"); rng(ST.B.supportTolATR, 0, 5, "策略 B 支撐容許範圍"); rng(ST.B.volShrink, 0.1, 2, "策略 B 縮量門檻");
    rng(ST.C.minScore, -100, 100, "策略 C 評分門檻"); rng(ST.C.nearATR, 0, 10, "策略 C 接近壓力範圍"); rng(ST.C.breakATR, 0, 5, "策略 C 突破確認倍數");
    rng(ST.C.volHi, 1, 10, "策略 C 放量門檻"); rng(ST.C.maxChaseATR, 0.1, 20, "策略 C 最大追價距離");
    if (IND && s.indicators) {
      const X = s.indicators;
      int(X.adx.n, 2, 100, "ADX 週期"); if (!(X.adx.t1 < X.adx.t2 && X.adx.t2 < X.adx.t3 && X.adx.t3 < X.adx.t4)) e.push("ADX 門檻需由小到大");
      int(X.rsi.n, 2, 100, "RSI 週期"); if (!(X.rsi.os < X.rsi.ob)) e.push("RSI 超賣需小於超買");
      int(X.kd.n, 2, 100, "KD 週期"); int(X.kd.k, 1, 20, "K 平滑"); int(X.kd.d, 1, 20, "D 平滑"); int(X.kd.dullDays, 1, 30, "KD 鈍化天數");
      int(X.cci.n, 2, 200, "CCI 週期"); int(X.wr.n, 2, 200, "Williams %R 週期"); if (!(X.wr.os < X.wr.ob)) e.push("Williams %R 超賣需小於超買");
      rng(X.sar.af, 0.001, 1, "SAR 加速因子"); rng(X.sar.max, 0.01, 1, "SAR 最大加速因子"); if (!(X.sar.af <= X.sar.max)) e.push("SAR 加速因子需 ≤ 最大值");
      int(X.obv.ma, 2, 200, "OBV 均線"); int(X.div.lookback, 1, 20, "背離 Pivot"); int(X.div.maxGap, 5, 400, "背離最大間隔"); int(X.div.recent, 1, 200, "背離有效天數");
      if (X.avwap.custom && !/^\d{4}-\d{2}-\d{2}$/.test(X.avwap.custom)) e.push("AVWAP 自訂日期格式需為 YYYY-MM-DD");
      for (const k of ["A", "B", "C"]) for (const [id, nm] of IND.AUX[k]) if (!["off", "aux", "req", "risk"].includes((s.aux[k] || {})[id])) e.push(`策略 ${k}「${nm}」模式錯誤`);
    }
    int(s.history_days, 120, 3000, "歷史天數");
    if (s.history_days < minHistoryDays(s)) e.push(`歷史天數至少要 ${minHistoryDays(s)} 天，才算得出 ${s.pctDays} 日百分位`);
    if (!["TXF", "MXF", "TMF"].includes(s.product)) e.push("商品代碼錯誤");
    if (!["auto", "day", "night"].includes(s.session)) e.push("時段設定錯誤");
    if (!["full", "day"].includes(s.kline)) e.push("K 線類型設定錯誤");
    return e;
  }
  /** 評分參數版本（只含影響多空總分的參數）；策略參數另有 strategyVersion。 */
  function paramsVersion(s) {
    const { strategies, momentum, rr, allowShort, risk, minCoverage, thresholds, session, history_days, indicators, aux, market, levels, stratRev, scoreStrategy, ...core } = s;
    return `v${s.version}-${hash(core)}`;
  }
  function strategyVersion(s) { return `s${s.version}-${hash({ ss: s.scoreStrategy })}`; }
  function hash(o) {
    const str = JSON.stringify(o); let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, "0");
  }

  /* ---------- 日期與交易時段 ---------- */
  const tpeParts = ms => { const d = new Date(ms + 8 * 3600e3); return { date: d.toISOString().slice(0, 10), wd: d.getUTCDay(), min: d.getUTCHours() * 60 + d.getUTCMinutes() }; };
  function marketState(ms) {
    const p = tpeParts(ms);
    if (p.wd >= 1 && p.wd <= 5 && p.min >= 525 && p.min < 825) return "day_open";
    if ((p.wd >= 1 && p.wd <= 5 && p.min >= 900) || (p.wd >= 2 && p.wd <= 6 && p.min < 300)) return "night_open";
    return "closed";
  }
  function pickSession(pref, ms) {
    if (pref === "day" || pref === "night") return pref;
    const m = tpeParts(ms).min; return (m >= 900 || m < 300) ? "night" : "day";
  }
  const addDays = (iso, n) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const weekday = iso => new Date(iso + "T00:00:00Z").getUTCDay();
  /** 下一批交易日（週一至週五；無法排除國定假日）。 */
  function nextTradingDays(iso, n) { const out = []; let d = iso; while (out.length < n) { d = addDays(d, 1); const w = weekday(d); if (w >= 1 && w <= 5) out.push(d); } return out; }
  /** 依日曆月份切段（期交所一次最多查一個月）：[起, 該月月底或 end]。 */
  function monthRanges(start, end) {
    const out = []; let cur = start;
    while (cur <= end) {
      const d = new Date(cur + "T00:00:00Z"), last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
      const e = last < end ? last : end; out.push([cur, e]); cur = addDays(e, 1);
    }
    return out;
  }
  const qdate = q => (q && /^\d{8}$/.test(String(q.date)) ? `${String(q.date).slice(0, 4)}-${String(q.date).slice(4, 6)}-${String(q.date).slice(6)}` : null);

  /* ---------- 期交所日 K CSV ---------- */
  /** 回傳 {YYYY-MM-DD: [[月份,開,高,低,收,量,時段], …]}，時段 "D"＝一般、"N"＝盤後（夜盤）；只取月合約（排除週合約與價差），每天每個時段保留成交量前 3 名。 */
  function parseDailyCsv(text) {
    if (/<html/i.test(text.slice(0, 800))) { if (text.includes("查無資料")) return {}; throw new Error("期交所回傳網頁而不是 CSV"); }
    const lines = text.split(/\r?\n/).filter(l => l.trim()); if (!lines.length) return {};
    const split = line => { const out = []; let cur = "", q = false; for (const ch of line) { if (ch === '"') q = !q; else if (ch === "," && !q) { out.push(cur.trim()); cur = ""; } else cur += ch; } out.push(cur.trim()); return out; };
    const head = split(lines[0]);
    const col = (...ns) => { const i = head.findIndex(h => ns.some(n => h.includes(n))); return i < 0 ? null : i; };
    const C = { d: col("交易日期"), m: col("到期月份"), o: col("開盤價"), h: col("最高價"), l: col("最低價"), c: col("收盤價"), v: col("成交量"), s: col("交易時段"), oi: col("未沖銷契約數"), st: col("結算價") };
    if (C.d == null || C.c == null || C.m == null) throw new Error("CSV 欄位跟預期不同：" + head.slice(0, 8).join(","));
    const out = {}, issues = { missingOHLC: 0, badOHLC: 0, missingVolume: 0, duplicate: 0, badDate: 0 }, seen = new Set();
    const numOf = x => { const t = String(x == null ? "" : x).replace(/,/g, "").trim(); if (t === "" || t === "-" || t === "--") return null; const v = parseFloat(t); return isFinite(v) ? v : null; };
    for (let i = 1; i < lines.length; i++) {
      const r = split(lines[i]);
      if (r.length <= C.c) continue;
      const ses = C.s != null && (r[C.s] || "").includes("盤後") ? "N" : "D";
      const m = r[C.m]; if (!/^\d{6}$/.test(m)) continue;
      const c = numOf(r[C.c]); if (c == null) continue;
      const d = String(r[C.d] || "").replace(/\//g, "-"); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) { issues.badDate++; continue; }
      const key = d + "|" + m + "|" + ses; if (seen.has(key)) { issues.duplicate++; continue; } seen.add(key);
      // 缺值保留為缺失，不用收盤價或 0 冒充；開高低缺失或關係不合理的列不進入連續序列（交由缺口檢查揭露）
      const o = C.o == null ? null : numOf(r[C.o]), h = C.h == null ? null : numOf(r[C.h]), l = C.l == null ? null : numOf(r[C.l]);
      if (o == null || h == null || l == null) { issues.missingOHLC++; continue; }
      if (!(c > 0 && o > 0 && h > 0 && l > 0) || h < Math.max(o, c) || l > Math.min(o, c)) { issues.badOHLC++; continue; }
      const v = C.v == null ? null : numOf(r[C.v]); if (v == null) issues.missingVolume++;   // 真實 0 量保留為 0；缺失為 null
      const opt = j => (j == null ? null : numOf(r[j]));
      (out[d] = out[d] || []).push([m, o, h, l, c, v, ses, ses === "D" ? opt(C.oi) : null, ses === "D" ? opt(C.st) : null]);
    }
    // 第 10 欄：一般時段全部月份未平倉合計（只取前 3 個月份前先加總）
    for (const d in out) { const all = out[d].sort((a, b) => (b[5] ?? -1) - (a[5] ?? -1)), D = all.filter(r => r[6] === "D");
      const tot = C.oi == null || !D.some(r => r[7] != null) ? null : D.reduce((a, r) => a + (r[7] || 0), 0);
      out[d] = [...D.slice(0, 3).map(r => (r.push(tot), r)), ...all.filter(r => r[6] === "N").slice(0, 3)]; }
    Object.defineProperty(out, "issues", { value: issues, enumerable: false });   // 不可列舉：不影響依日期迭代
    return out;
  }
  /**
   * 近月連續序列（回溯調整）：每日取「前一交易日」一般時段成交量最大的月合約（避免用當天收盤才知道的成交量選約），換月不倒退；換月日以新舊合約同日收盤價差調整換月前的價格。
   * mode "full"：把屬於該交易日的夜盤（前一晚 15:00～當日 05:00）併入：開盤取夜盤開盤、高低取兩盤極值、收盤取日盤、量相加。
   * 夜盤列的日期標示方式（標開盤日或標交易日）由資料自動判斷：夜盤開盤價應接近前一交易日日盤收盤價。
   */
  /** 把證交所加權指數成交金額（元）併到日 K：bars[i].sa；沒有資料的日子保持 null（不補值） */
  function attachSpotAmount(bars, map) { let hit = 0; for (const b of bars) { const v = map ? map[b.d] : null; b.sa = isNum(v) ? v : null; if (b.sa != null) hit++; } return hit; }
  /** 解析證交所 FMTQIK 回應：{ 日期: 成交金額（元） } */
  function parseFmtqikAmount(j) {
    const f = (j && j.fields) || [], fi = f.findIndex(x => String(x).includes("成交金額")), out = {};
    if (fi < 0) return out;
    for (const r of j.data || []) { const m = String(r[0]).trim().match(/^(\d{2,3})\/(\d{1,2})\/(\d{1,2})$/); const v = parseFloat(String(r[fi]).replace(/,/g, ""));
      if (m && isFinite(v)) out[`${+m[1] + 1911}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`] = v; }
    return out;
  }
  /** 解析證交所 FMTQIK 回應：{ 日期: 發行量加權股價指數收盤 } */
  function parseFmtqikIndex(j) {
    const f = (j && j.fields) || [], fi = f.findIndex(x => String(x).includes("加權股價指數")), out = {};
    if (fi < 0) return out;
    for (const r of j.data || []) { const m = String(r[0]).trim().match(/^(\d{2,3})\/(\d{1,2})\/(\d{1,2})$/); const v = parseFloat(String(r[fi]).replace(/,/g, ""));
      if (m && isFinite(v)) out[`${+m[1] + 1911}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`] = v; }
    return out;
  }
  /** 解析證交所 MI_5MINS_HIST（加權指數每日開高低收）：{ 日期: {o,h,l,c} } */
  function parseTwseIndexOHLC(j) {
    const f = (j && j.fields) || [], ix = k => f.findIndex(x => String(x).includes(k)), io = ix("開盤"), ih = ix("最高"), il = ix("最低"), ic = ix("收盤"), out = {};
    if ([io, ih, il, ic].some(v => v < 0)) return out;
    const num = v => parseFloat(String(v).replace(/,/g, ""));
    for (const r of j.data || []) { const m = String(r[0]).trim().match(/^(\d{2,3})\/(\d{1,2})\/(\d{1,2})$/); if (!m) continue;
      const o = num(r[io]), h = num(r[ih]), l = num(r[il]), c = num(r[ic]); if (![o, h, l, c].every(isFinite)) continue;
      out[`${+m[1] + 1911}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`] = { o, h, l, c }; }
    return out;
  }
  function buildContinuous(raw, mode) {
    raw = raw || {};
    const dates = Object.keys(raw).sort(); const bars = [], rolls = [];
    const dayRows = d => (raw[d] || []).filter(r => r[6] !== "N"), nightRows = d => (raw[d] || []).filter(r => r[6] === "N");
    let cur = null, prevTop = null;
    for (const d of dates) {
      const rows = dayRows(d); if (!rows.length) continue;
      // 選約只用「決策當時已知」的資料：用前一個交易日日盤成交量最大的月份（當天的成交量要到收盤才知道，夜盤開盤時更不可能知道）
      let pick = (prevTop && rows.find(r => r[0] === prevTop)) || rows[0];
      if (cur && pick[0] < cur) { const keep = rows.find(r => r[0] === cur); pick = keep || rows.find(r => r[0] >= cur) || pick; }
      if (cur && pick[0] > cur) {
        const old = rows.find(r => r[0] === cur);
        let off = null;
        if (old) off = pick[4] - old[4];
        else { const p = dayRows(bars.length ? bars[bars.length - 1].d : ""); const a = p.find(r => r[0] === pick[0]), b = p.find(r => r[0] === cur); if (a && b) off = a[4] - b[4]; }
        rolls.push({ index: bars.length, date: d, from: cur, to: pick[0], offset: off });
      }
      cur = pick[0]; prevTop = rows[0][0];
      // 成交量用「全部月份合計」：換月期間單一合約的量會驟減或暴增，不代表市場活動（v3.6.1 修正）；vc＝所選合約自己的量
      const vAll = rows.some(r => r[5] == null) ? null : rows.reduce((a, r) => a + r[5], 0);
      bars.push({ d, o: pick[1], h: pick[2], l: pick[3], c: pick[4], v: vAll, vc: pick[5], contract: pick[0] });
    }
    let nightConvention = null, merged = 0;
    if (mode === "full") {
      let sa = 0, na = 0, sb = 0, nb = 0;
      for (let i = 1; i < bars.length; i++) {
        const T = bars[i], P = bars[i - 1]; if (T.contract !== P.contract) continue;
        const a = nightRows(P.d).find(r => r[0] === T.contract), b = nightRows(T.d).find(r => r[0] === T.contract);
        if (a) { sa += Math.abs(a[1] - P.c); na++; } if (b) { sb += Math.abs(b[1] - P.c); nb++; }
      }
      if (na || nb) {
        nightConvention = !nb || (na && sa / na <= sb / nb) ? "start" : "trade";
        for (let i = 0; i < bars.length; i++) {
          const T = bars[i], src = nightConvention === "start" ? (i > 0 ? bars[i - 1].d : null) : T.d;
          const n = src ? nightRows(src).find(r => r[0] === T.contract) : null;
          if (n) { const nAll = nightRows(src); const nv = nAll.some(r => r[5] == null) ? null : nAll.reduce((a, r) => a + r[5], 0);
            T.o = n[1]; T.h = Math.max(T.h, n[2]); T.l = Math.min(T.l, n[3]); T.v = T.v == null || nv == null ? null : T.v + nv; T.night = true; merged++; }
        }
      }
    }
    let adj = 0;
    for (let i = bars.length - 1, k = rolls.length - 1; i >= 0; i--) {
      while (k >= 0 && rolls[k].index > i) { adj += rolls[k].offset || 0; k--; }
      if (adj) { const b = bars[i]; b.o += adj; b.h += adj; b.l += adj; b.c += adj; b.adj = adj; }
    }
    return { bars, rollovers: rolls, mode: mode === "full" ? "full" : "day", nightConvention, nightMerged: merged };
  }

  /**
   * 即時行情抓不到時的備援：用期交所每日行情（官方收盤資料）組出最近一個日盤與夜盤的報價。
   * 夜盤日期換算成「收盤當下的日曆日、05:00」，與即時行情的日期慣例一致（週六凌晨的夜盤屬於下週一）。
   */
  function quoteFromDaily(raw, product) {
    const cont = buildContinuous(raw, "full"); if (!cont.bars.length) return null;
    const conv = cont.nightConvention || "start", dates = Object.keys(raw).sort();
    const lastDay = [...dates].reverse().find(d => (raw[d] || []).some(r => r[6] !== "N")); if (!lastDay) return null;
    const m = cont.bars[cont.bars.length - 1].contract, dayRow = raw[lastDay].find(r => r[6] !== "N" && r[0] === m) || raw[lastDay].find(r => r[6] !== "N");
    const prevDay = [...dates].reverse().find(d => d < lastDay && (raw[d] || []).some(r => r[6] !== "N"));
    const prevRow = prevDay ? (raw[prevDay].find(r => r[6] !== "N" && r[0] === dayRow[0]) || null) : null;
    const code = { TXF: "TXF", MXF: "MXF", TMF: "TMF" }[product] || "TXF";
    const mk = (r, d, time, ref, label) => ({ symbol: `${code} ${r[0]}`, name: `${label}（期交所每日行情，非即時）`, price: r[4], ref, open: r[1], high: r[2], low: r[3],
      bid: null, ask: null, volume: r[5], date: d.replace(/-/g, ""), time, fallback: true, source: "期交所每日行情" });
    const day = mk(dayRow, lastDay, "134500", prevRow ? prevRow[4] : null, "日盤收盤");
    // 最近一個已公布的夜盤：標開盤日 → 在 lastDay（或之後）傍晚開盤；標交易日 → 標在 lastDay 之後
    let night = null;
    if (conv === "start") { const nr = (raw[lastDay] || []).find(r => r[6] === "N" && r[0] === dayRow[0]) || (raw[lastDay] || []).find(r => r[6] === "N");
      if (nr) night = mk(nr, addDays(lastDay, 1), "050000", dayRow[4], "夜盤收盤"); }
    else { const nd = [...dates].reverse().find(d => d > lastDay && (raw[d] || []).some(r => r[6] === "N"));
      if (nd) { const nr = raw[nd].find(r => r[6] === "N"); night = mk(nr, addDays(lastDay, 1), "050000", dayRow[4], "夜盤收盤"); } }
    return { day, night, latest: night || day, convention: conv };
  }
  /** 缺口檢查：以「缺了幾個平日」判斷（沒有官方交易日曆，連假也可能被列出，所以只提示不推定）。≥ 3 個平日：提示；≥ 6 個平日：可能是資料缺漏 */
  /** 農曆正月初一（台股春節休市大約落在除夕前幾天到初五前後）。只用來辨識春節連假，不當作完整交易日曆 */
  const LUNAR_NY = { 2015: "02-19", 2016: "02-08", 2017: "01-28", 2018: "02-16", 2019: "02-05", 2020: "01-25", 2021: "02-12", 2022: "02-01", 2023: "01-22",
    2024: "02-10", 2025: "01-29", 2026: "02-17", 2027: "02-06", 2028: "01-26", 2029: "02-13", 2030: "02-03", 2031: "01-23", 2032: "02-11", 2033: "01-31", 2034: "02-19", 2035: "02-08" };
  /** 缺口是否為春節休市：缺口涵蓋正月初一前後 6 天內，而且缺少的平日不超過 9 天 */
  function isLunarNewYearGap(from, to, weekdays) {
    if (weekdays > 9) return false;
    for (const y of [+from.slice(0, 4), +to.slice(0, 4)]) { const ny = LUNAR_NY[y]; if (!ny) continue; const day = `${y}-${ny}`;
      if (from <= addDays(day, 6) && to >= addDays(day, -6)) return true; }
    return false;
  }
  function gapCheck(bars) {
    const out = [];
    for (let i = 1; i < bars.length; i++) { let n = 0, d = bars[i - 1].d; while (true) { d = addDays(d, 1); if (d >= bars[i].d) break; if (![0, 6].includes(weekday(d))) n++; }
      if (n >= 3 && isLunarNewYearGap(bars[i - 1].d, bars[i].d, n)) continue;   // 春節休市不是資料缺漏，不提示
      if (n >= 3) out.push({ from: bars[i - 1].d, to: bars[i].d, weekdays: n, text: `日 K 在 ${bars[i - 1].d} 與 ${bars[i].d} 之間少了 ${n} 個平日${n >= 6 ? "：很可能是資料缺漏，指標可能失真" : "：可能是連假，也可能是資料缺漏（沒有官方交易日曆可確認）"}` }); }
    return out;
  }
  /** 歷史資料內容雜湊：同日期、同根數但數值被修訂時也會改變（回測快取用） */
  function barsHash(bars) { let h = 0x811c9dc5; for (const b of bars) for (const v of [b.d, b.o, b.h, b.l, b.c, b.v, b.contract]) { const t = String(v); for (let k = 0; k < t.length; k++) { h ^= t.charCodeAt(k); h = Math.imul(h, 0x01000193) >>> 0; } } return h.toString(16); }
  /** 報價屬於哪個時段（依成交時間）：15:00～隔日 06:00 為夜盤 */
  const quoteSessionOf = q => { const t = String((q && q.time) || "").padStart(6, "0"); return t >= "150000" || t < "060000" ? "night" : "day"; };
  /** 組合給 analyze 的 quotes：備援報價依它自己的時間歸到日盤或夜盤，避免把夜盤收盤當成日盤報價 */
  function quotesMap(Q) { if (!Q) return {}; const m = {}; if (Q.other && Q.other.quote) m[Q.other.session] = Q.other.quote;
    if (Q.quote) m[Q.quote.fallback ? quoteSessionOf(Q.quote) : Q.session] = Q.quote; return m; }
  /** 期交所商品代號的合約月份：TXFL6 → 月份代碼 L＝12、年尾數 6 → 取最接近 refYear 的年份（例 2026） */
  function contractOfSymbol(sym, refYear) {
    const m = /^(?:TXF|MXF|TMF)([A-L])(\d)/.exec(String(sym || "")); if (!m) return null;
    const mm = m[1].charCodeAt(0) - 64, d = +m[2], ry = refYear || new Date().getUTCFullYear();
    let y = ry - (ry % 10) + d; if (y < ry - 5) y += 10; if (y > ry + 5) y -= 10;
    return `${y}${String(mm).padStart(2, "0")}`;
  }
  /** 台指期近月合約（依「到期月份第三個星期三為最後交易日」推定）。距離到期日 1 天內（含當天）可能遇假日順延或換月，回傳 null（無法確定） */
  function nearContractOf(iso) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ""))) return null;
    const y = +iso.slice(0, 4), m = +iso.slice(5, 7), third = (yy, mm) => { const w = new Date(Date.UTC(yy, mm - 1, 1)).getUTCDay(); return `${yy}-${String(mm).padStart(2, "0")}-${String(1 + ((3 - w + 7) % 7) + 14).padStart(2, "0")}`; };
    const ex = third(y, m), dd = (Date.parse(iso) - Date.parse(ex)) / 864e5;
    if (Math.abs(dd) <= 1) return null;
    const ny = dd > 0 ? (m === 12 ? y + 1 : y) : y, nm = dd > 0 ? (m === 12 ? 1 : m + 1) : m;
    return `${ny}${String(nm).padStart(2, "0")}`;
  }
  /** v4.3.1 報價的正式資格：允許使用＋已核對＋未過期，才可作為正式訊號與停損確認的依據；其餘只能是暫時評價 */
  function quoteGate(qc, stale) {
    if (!qc || !qc.present) return { formal: false, provisional: false, why: "沒有即時報價" };
    const bad = qc.checks.filter(c => c.ok !== true);
    if (!qc.allowed) return { formal: false, provisional: false, why: "報價來源未設定為可用" };
    if (stale) return { formal: false, provisional: true, why: "報價已過期" };
    if (bad.length) return { formal: false, provisional: true, why: bad.map(c => `${c.name}${c.ok === false ? "不符" : "無法確認"}：${c.why}`).join("；"), mismatch: bad.some(c => c.ok === false) };
    return { formal: true, provisional: false, why: null };
  }
  /** v4.3 報價核對：「允許使用」（使用者設定）與「已核對」（時間、合約、時段、日期都對得上）分開。
   *  每項 ok：true 通過、false 不符、null 無法確認。verified＝全部 true。不改變進場資格（資格仍看 allowed）。 */
  function quoteCheck(q, o) {
    if (!q || !isNum(q.price)) return { present: false, allowed: false, verified: false, checks: [] };
    const s = o.settings || DEFAULTS, now = o.now || Date.now(), today = tpeParts(now).date, qd = qdate(q), tt = String(q.time || "").padStart(6, "0"), checks = [];
    const add = (name, ok, why) => checks.push({ name, ok, why });
    const qms = qd && /^\d{6}$/.test(tt) ? Date.parse(`${qd}T${tt.slice(0, 2)}:${tt.slice(2, 4)}:${tt.slice(4, 6)}+08:00`) : NaN;
    if (!isFinite(qms)) add("時間", false, "報價沒有可解析的日期時間");
    else if (qms > now + 5 * 60e3) add("時間", false, `報價時間 ${qd} ${tt.slice(0, 2)}:${tt.slice(2, 4)} 晚於現在`);
    else if (o.mstate !== "closed" && now - qms > (s.risk.staleMin || 10) * 60e3) add("時間", false, `報價已超過 ${s.risk.staleMin} 分鐘未更新`);
    else add("時間", true, `${qd} ${tt.slice(0, 2)}:${tt.slice(2, 4)}`);
    let qc = q.contract || contractOfSymbol(q.symbol, +today.slice(0, 4)), inferred = false; const hc = o.lastBar && o.lastBar.contract || null;
    if (!qc && q.yahoo && qd) { qc = nearContractOf(qd); inferred = !!qc; }   // Yahoo「近一」：依到期規則推定近月合約
    if (!qc) add("合約", null, q.yahoo ? "Yahoo「近一」在到期日前後無法確定是哪個合約" : "報價沒有合約資訊");
    else if (!hc) add("合約", null, `報價 ${qc}；歷史資料沒有合約欄位可比對`);
    else add("合約", qc === hc ? true : false, qc === hc ? qc + (inferred ? "（依到期規則推定）" : "") : `報價 ${qc}${inferred ? "（推定）" : ""} 與歷史近月 ${hc} 不同（可能已換月）`);
    const ss = quoteSessionOf(q), want = o.mstate === "day_open" ? "day" : o.mstate === "night_open" ? "night" : null;
    if (!want) add("時段", true, `休市中；報價屬${ss === "day" ? "日盤" : "夜盤"}`);
    else add("時段", ss === want ? true : false, ss === want ? (ss === "day" ? "日盤" : "夜盤") : `目前是${want === "day" ? "日盤" : "夜盤"}，報價卻屬${ss === "day" ? "日盤" : "夜盤"}`);
    if (!qd) add("日期", false, "沒有日期");
    else if (qd > today) add("日期", false, `報價日期 ${qd} 晚於今天`);
    else if (o.lastBarDate && qd < o.lastBarDate) add("日期", false, `報價日期 ${qd} 早於歷史最後一根 ${o.lastBarDate}`);
    else { const w = weekday(qd); add("日期", w >= 1 && w <= 5 || ss === "night" ? true : false, w >= 1 && w <= 5 ? qd : `${qd} 是週末`); }
    const allowed = !(q.yahoo && s.trustYahoo === false);
    return { present: true, allowed, verified: checks.every(c => c.ok === true), contract: qc || null, contractInferred: inferred, source: q.yahoo ? "Yahoo 股市" : q.fallback ? "期交所每日行情" : "期交所即時行情", checks,
      note: "「允許使用」由你的設定決定；「已核對」＝時間、合約、時段、日期都對得上。兩者都成立且未過期，才可產生正式盤中訊號與停損確認" };
  }
  /** Yahoo 股市「台指期近一（WTX&）」網頁解析（非官方備援；只取頁面上的成交價與更新時間，找不到就回傳 null，不猜） */
  function parseYahooFut(html, product) {
    const H = String(html || ""), strip = s => s.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
    const field = label => {   // 標籤後面緊接的數字才算（跳過「開盤 | 2026/…」這類狀態文字與導覽列）
      const key = ">" + label + "<"; let i = -1;
      while ((i = H.indexOf(key, i + 1)) >= 0) { const m = strip(H.slice(i + key.length - 1, i + 400)).match(/^\s*([\d,]+(?:\.\d+)?)(?![\d,.]*\s*\/)/); if (m) return parseFloat(m[1].replace(/,/g, "")); }
      return null; };
    const price = field("成交"); if (!isNum(price) || price <= 0) return null;
    const tm = H.match(/(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})(?:\s|<[^>]*>)*更新/); if (!tm) return null;
    const before = strip(H.slice(Math.max(0, tm.index - 400), tm.index)), state = (before.match(/(收盤|開盤|盤中|試撮|休市)\s*\|?\s*$/) || [])[1] || null;
    const vol = field("總量");
    return { symbol: "WTX&", name: "台指期近一（Yahoo 股市）", price, ref: field("昨收"), open: field("開盤"), high: field("最高"), low: field("最低"),
      bid: field("買價"), ask: field("賣價"), volume: product === "TXF" ? vol : null, date: tm[1] + tm[2] + tm[3], time: tm[4] + tm[5] + "00",
      fallback: true, yahoo: true, yahooState: state, source: "Yahoo 股市（非官方）",
      note: product === "TXF" ? null : "Yahoo 只有大台近月價格，小台／微台價格與大台相同指數、差距通常只有幾點，這裡以大台價格代替" };
  }
  /* ---------- 基本運算 ---------- */
  function sma(a, n) { const o = Array(a.length).fill(null); let s = 0, cnt = 0; for (let i = 0; i < a.length; i++) { s += a[i]; cnt++; if (i >= n) { s -= a[i - n]; cnt--; } if (i >= n - 1) o[i] = s / n; } return o; }
  function ema(a, n) { const o = [], k = 2 / (n + 1); let e = null; for (const v of a) { e = e === null ? v : v * k + e * (1 - k); o.push(e); } return o; }
  function stdev(a, i, n, m) { let v = 0; for (let j = i - n + 1; j <= i; j++) v += (a[j] - m) ** 2; return Math.sqrt(v / n); }
  function percentileOf(arr, val) { const v = arr.filter(isNum); if (v.length < 20 || !isNum(val)) return null; return v.filter(x => x <= val).length / v.length * 100; }
  function atr(bars, n) {
    const o = Array(bars.length).fill(null); let a = null, sum = 0;
    for (let i = 1; i < bars.length; i++) {
      const b = bars[i], pc = bars[i - 1].c, tr = Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
      if (i <= n) { sum += tr; if (i === n) { a = sum / n; o[i] = a; } } else { a = (a * (n - 1) + tr) / n; o[i] = a; }
    }
    return o;
  }
  /** Pivot：左右各 L 根。只在 i+L ≤ last 時確認（confirmAt = i+L），不使用未來資料。 */
  function pivots(bars, L, last) {
    const hs = [], ls = [];
    for (let i = L; i <= last - L; i++) {
      let isH = true, isL = true;
      for (let j = i - L; j <= i + L && (isH || isL); j++) {
        if (j === i) continue;
        if (j < i ? bars[j].h >= bars[i].h : bars[j].h > bars[i].h) isH = false;
        if (j < i ? bars[j].l <= bars[i].l : bars[j].l < bars[i].l) isL = false;
      }
      if (isH) hs.push({ i, d: bars[i].d, p: bars[i].h, confirmAt: i + L });
      if (isL) ls.push({ i, d: bars[i].d, p: bars[i].l, confirmAt: i + L });
    }
    return { hs, ls };
  }
  const dirOf = (pct, flat) => (pct == null ? null : pct > flat ? 1 : pct < -flat ? -1 : 0);
  const DIRTXT = { 1: "上揚", 0: "持平", "-1": "下彎" };
  const snap = v => Math.max(-1, Math.min(1, Math.round(v * 2) / 2));
  const rms60 = (arr, i) => { let v = 0, c = 0; for (let j = Math.max(0, i - 59); j <= i; j++) if (arr[j] != null && isFinite(arr[j])) { v += arr[j] ** 2; c++; } return c < 20 ? null : Math.sqrt(v / c) || null; };   // 近 60 根、以 0 為中心的均方根
  const countMap = (ups, downs) => { const d = ups - downs; if (ups === 3) return 1; if (downs === 3) return -1; if (d >= 1 && ups >= 2) return 0.5; if (d <= -1 && downs >= 2) return -0.5; return 0; };

  /* ---------- 均線扣抵 ---------- */
  /**
   * SMA(N,t+k) = SMA(N,t+k-1) + (P(t+k) − C(t+k−N)) / N，逐日遞推。
   * closes 的最後一筆是「目前這根」（未收盤時就是即時價，只計一次）。
   * future：未來每日的假設收盤價（長度 ≥ days）。
   */
  function deduction(closes, N, future, days, flatPct, slopeN, startDate, curPrice) {
    const t = closes.length - 1;
    if (t + 1 < N + Math.max(1, slopeN)) return { N, ok: false, reason: "資料不足" };
    const ma = sma(closes, N), cur = ma[t];
    const curDir = dirOf((cur - ma[t - slopeN]) / ma[t - slopeN] * 100 / slopeN, flatPct);
    const val = idx => (idx <= t ? closes[idx] : future[idx - t - 1]);
    const dates = nextTradingDays(startDate, days), rows = []; let prev = cur, turn = null;
    for (let k = 1; k <= days; k++) {
      const ded = val(t + k - N), p = future[k - 1], next = prev + (p - ded) / N;
      const dir = dirOf((next - prev) / prev * 100, flatPct);
      rows.push({ k, date: dates[k - 1], price: p, deduct: ded, gap: p - ded, gapPct: (p - ded) / ded * 100, ma: next, dir });
      if (turn == null && dir !== 0 && curDir !== null && dir !== curDir) turn = { k, date: dates[k - 1], to: dir };
      prev = next;
    }
    const nextDed = rows[0].deduct;
    return { N, ok: true, calendarEstimated: true, ma: cur, dir: curDir, hist: ma.slice(Math.max(0, t - 19)), rows, nextDeduct: nextDed,
      gap: (isNum(curPrice) ? curPrice : closes[t]) - nextDed, gapPct: ((isNum(curPrice) ? curPrice : closes[t]) - nextDed) / nextDed * 100, minCloseUp: nextDed, turn };
  }
  function crossHints(dedMap) {
    const out = [];
    for (const [a, b] of [[5, 10], [10, 20]]) {
      const A = dedMap[a], B = dedMap[b]; if (!A || !B || !A.ok || !B.ok) continue;
      const s0 = Math.sign(A.ma - B.ma);
      for (let k = 0; k < A.rows.length; k++) {
        const s = Math.sign(A.rows[k].ma - B.rows[k].ma);
        if (s !== 0 && s !== s0) { out.push({ fast: a, slow: b, type: s > 0 ? "golden" : "death", date: A.rows[k].date, k: k + 1 }); break; }
      }
    }
    return out;
  }

  /* ---------- 評分核心：prepare 一次算好指標陣列；factorsAt 只用第 i 根（含）以前的資料 ---------- */
  /** o.lastCompleted：最後一根已完成 K 的索引（Pivot 只在這之前確認）；o.ohlc：資料是否有高低價與成交量。 */
  function prepare(bars, s, o = {}) {
    const n = bars.length, C = bars.map(b => b.c), last = o.lastCompleted != null ? o.lastCompleted : n - 1;
    const mas = {}; for (const N of DED_MAS) mas[N] = sma(C, N);
    const ef = ema(C, s.macd.fast), es = ema(C, s.macd.slow), dif = C.map((_, i) => ef[i] - es[i]), dea = ema(dif, s.macd.sig), osc = dif.map((v, i) => v - dea[i]);
    const bm = sma(C, s.boll.n), bu = [], bl = [], bw = [];
    const AD = bars.map(b => b.adj || 0);   // 回溯調整量：百分比的分母改用「當時的實際價位」，未來換月不會改寫過去的百分比
    for (let i = 0; i < n; i++) { if (bm[i] == null) { bu.push(null); bl.push(null); bw.push(null); continue; } const sd = stdev(C, i, s.boll.n, bm[i]); bu.push(bm[i] + s.boll.k * sd); bl.push(bm[i] - s.boll.k * sd); bw.push((2 * s.boll.k * sd) / (bm[i] - AD[i])); }
    const bias = {}; for (const N of DED_MAS) bias[N] = C.map((c, i) => (mas[N][i] ? (c - mas[N][i]) / (mas[N][i] - AD[i]) * 100 : null));
    const atrArr = atr(bars, s.atr.n);
    const piv = pivots(bars, s.pivot.lookback, last);
    const shortL = ((s.strategies || {}).A || {}).shortPivot || 2, pivShort = pivots(bars, shortL, last);
    // 週 K：每根日 K 所屬週別；已完成的週以該週最後一根日 K 收盤為週收
    const wk = [], wIdx = [];
    for (let i = 0; i < n; i++) { const d = bars[i].d, wd = weekday(d), mon = addDays(d, -((wd + 6) % 7));
      if (!wk.length || wk[wk.length - 1].w !== mon) wk.push({ w: mon, first: i, last: i, o: bars[i].o, h: bars[i].h, l: bars[i].l, c: bars[i].c, v: bars[i].v || 0 });
      else { const w = wk[wk.length - 1]; w.last = i; w.c = bars[i].c; w.h = Math.max(w.h, bars[i].h); w.l = Math.min(w.l, bars[i].l); w.v += bars[i].v || 0; }
      wIdx.push(wk.length - 1); }
    // 前 N 根（不含當根）平均成交量
    const vn = s.volume.n, volAvg = Array(n).fill(null);
    for (let i = vn; i < n; i++) { let sum = 0, ok = true; for (let j = i - vn; j < i; j++) { if (!isNum(bars[j].v)) { ok = false; break; } sum += bars[j].v; } if (ok) volAvg[i] = sum / vn; }
    // 量價因子用的量能（可選加權指數成交金額）；ctx.volAvg 仍是期貨量，給支撐壓力與 AVWAP 錨點用
    const vfld = s.volume.source === "futures" ? "v" : "sa", facVolAvg = vfld === "v" ? volAvg : Array(n).fill(null);
    if (vfld === "sa") for (let i = vn; i < n; i++) { let sum = 0, ok = true; for (let j = i - vn; j < i; j++) { if (!isNum(bars[j].sa)) { ok = false; break; } sum += bars[j].sa; } if (ok) facVolAvg[i] = sum / vn; }
    const pctAt = (arr, i) => percentileOf(arr.slice(Math.max(0, i - s.pctDays + 1), i + 1), arr[i]);
    const confirmedPiv = [...piv.hs, ...piv.ls];
    const levelsAt = (i, ref) => {   // 第 i 根 K 收盤時已確認的支撐壓力（相對價格 ref）
      let R = null, S = null;
      for (const p of confirmedPiv) { if (p.confirmAt > i || p.i < i - 120) continue; if (p.p > ref && (!R || p.p < R.p)) R = p; if (p.p < ref && (!S || p.p > S.p)) S = p; }
      return { R, S };
    };
    const levelsAbove = (i, ref) => confirmedPiv.filter(p => p.confirmAt <= i && p.i >= i - 120 && p.p > ref).sort((a, b) => a.p - b.p);
    const ctx = { bars, n, C, AD, s, last, mas, dif, dea, osc, bm, bu, bl, bw, bias, atr: atrArr, piv, pivShort, wk, wIdx, volAvg, vfld, facVolAvg, pctAt, levelsAt, levelsAbove, ohlc: o.ohlc !== false };
    ctx.X = IND ? IND.compute(ctx) : null;
    return ctx;
  }
  /** 預估 N 日均線在 h 個交易日後的值（未來每日收盤假設為 P）：逐日 SMA += (P − 扣抵值)/N。 */
  function predMA(ctx, i, N, h, P) {
    let m = ctx.mas[N][i]; if (m == null) return null;
    for (let k = 1; k <= h; k++) { const idx = i + k - N; const ded = idx <= i ? ctx.C[idx] : P; m += (P - ded) / N; }
    return m;
  }
  /**
   * 第 i 根 K 的八項因子與總分。o：{ tc（最後完成 K）, P（現價，預設 C[i]）, today, mstate, prov（第 i 根未收盤）, nightLive }
   * 歷史逐日評分與即時評分都用這個函式。
   */
  function factorsAt(ctx, i, o = {}) {
    const s = ctx.s, bars = ctx.bars, C = ctx.C, { mas, dif, dea, osc, bm, bu, bl, bw, bias: biasArr } = ctx;
    const tc = o.tc != null ? o.tc : i, P = isNum(o.P) ? o.P : C[i], today = o.today || bars[i].d, mstate = o.mstate || "closed", prov = !!o.prov;
    const ATR = ctx.atr[tc], zoneW = ATR ? ATR * s.pivot.zoneATR : 0, ohlc = ctx.ohlc;
    const F = {};
    const fac = (k, score, reason, extra = {}) => { F[k] = { key: k, name: FNAME[k], score: score == null ? null : extra.continuous ? r2(Math.max(-1, Math.min(1, score))) : snap(score), available: score != null, provisional: false, reason, ...extra }; };

    // 週線：已完成的週 K ＋ 本週到第 i 根為止（未完成則標示暫時）
    (() => {
      const k = ctx.wIdx[i], w = ctx.wk[k], comp = ctx.wk.slice(Math.max(0, k - 11), k).map(x => x.c), wc = [...comp, C[i]];
      const fri = addDays(w.w, 4), d = bars[i].d;
      let partialW = false; for (let j = w.first; j <= i; j++) if (bars[j].partial) partialW = true;
      partialW = partialW || (d < fri && today <= fri) || (d === fri && mstate === "day_open" && today === fri);
      const m5 = sma(wc, 5), m10 = sma(wc, 10), j = wc.length - 1;
      if (j < 10 || m10[j - 1] == null) return fac("weekly", null, "週 K 不足 11 根");
      const c = wc[j], a = m5[j], b = m10[j], up5 = a > m5[j - 1], up10 = b > m10[j - 1], dn5 = a < m5[j - 1], dn10 = b < m10[j - 1];
      let sc = 0, why;
      if (c > a && c > b && a > b && up5 && up10) { sc = 1; why = "週收盤在 MA5W、MA10W 之上，多頭排列且兩線上揚"; }
      else if (c < a && c < b && a < b && dn5 && dn10) { sc = -1; why = "週收盤在 MA5W、MA10W 之下，空頭排列且兩線下彎"; }
      else if (c > a && (a > b || up5)) { sc = 0.5; why = "週收盤站上 MA5W，初步轉強但未完整多頭排列"; }
      else if (c < a && (a < b || dn5)) { sc = -0.5; why = "週收盤跌破 MA5W，初步轉弱"; }
      else why = "週線均線糾結或方向不明";
      fac("weekly", sc, `${why}（週收 ${r2(c)}，MA5W ${r2(a)}，MA10W ${r2(b)}）`);
      F.weekly.provisional = partialW; if (partialW) F.weekly.reason += "；本週 K 尚未收完，屬暫時訊號";
    })();

    (() => {
      const [a, b, c, d] = DED_MAS.map(N => mas[N][i]), x = C[i];
      if ([a, b, c, d].some(v => v == null)) return fac("align", null, "資料不足 60 日");
      let sc = 0, why;
      if (a > b && b > c && c > d && x > a) { sc = 1; why = "MA5 > MA10 > MA20 > MA60，收盤在 MA5 之上"; }
      else if (a < b && b < c && c < d && x < a) { sc = -1; why = "MA5 < MA10 < MA20 < MA60，收盤在 MA5 之下"; }
      else if (a > b && x > b) { sc = 0.5; why = "MA5 > MA10 且收盤在 MA10 之上，尚未完整多頭排列"; }
      else if (a < b && x < b) { sc = -0.5; why = "MA5 < MA10 且收盤在 MA10 之下，尚未完整空頭排列"; }
      else why = "均線糾結或多空條件混合";
      fac("align", sc, why); F.align.provisional = prov;
    })();

    (() => {
      const n = s.deduction.slopeN, h = s.deduction.factorDays, flat = s.deduction.flatPct, three = [5, 10, 20];
      if (three.some(N => mas[N][i] == null || i - n < 0 || mas[N][i - n] == null)) return fac("slope", null, "資料不足");
      const AD = ctx.AD, act = three.map(N => dirOf((mas[N][i] - mas[N][i - n]) / (mas[N][i - n] - AD[i - n]) * 100 / n, flat));
      const pred = three.map(N => { const m = predMA(ctx, i, N, h, P); return m == null ? 0 : dirOf((m - mas[N][i]) / (mas[N][i] - AD[i]) * 100 / h, flat); });
      const cnt = a => [a.filter(v => v === 1).length, a.filter(v => v === -1).length];
      const A = countMap(...cnt(act)), B = countMap(...cnt(pred)), w = s.deduction.actualShare / 100;
      let raw = A * w + B * (1 - w), sc = Math.sign(raw) * (Math.abs(raw) >= 0.75 ? 1 : Math.abs(raw) >= 0.35 ? 0.5 : 0);   // 只有預測、沒有實際斜率時不足以改變分數
      const txt = a => three.map((N, k) => `MA${N}${DIRTXT[a[k]]}`).join("、");
      if (s.deduction.slopeContinuous) {   // 連續版（實驗性）：各均線每日斜率 ÷ 自身近 60 日斜率的均方根，再以 tanh 壓到 ±1；實際／預估照同樣比例加權
        const key = "slp" + n; ctx[key] = ctx[key] || {};
        const sl = N => { if (!ctx[key][N]) { const a = Array(C.length).fill(null); for (let j = n; j < C.length; j++) if (mas[N][j] != null && mas[N][j - n] != null) a[j] = (mas[N][j] - mas[N][j - n]) / (mas[N][j - n] - AD[j - n]) / n; ctx[key][N] = a; } return ctx[key][N]; };
        const za = three.map(N => { const a = sl(N), sd = rms60(a, i); return sd && a[i] != null ? Math.tanh(a[i] / sd) : 0; });
        const zp = three.map(N => { const sd = rms60(sl(N), i), m = predMA(ctx, i, N, h, P); return sd && m != null ? Math.tanh((m - mas[N][i]) / (mas[N][i] - AD[i]) / h / sd) : 0; });
        const av = a => a.reduce((x, y) => x + y, 0) / a.length; raw = av(za) * w + av(zp) * (1 - w); sc = r2(Math.max(-1, Math.min(1, raw)));
        const zt = a => three.map((N, k) => `MA${N} ${a[k] >= 0 ? "+" : ""}${r2(a[k])}`).join("、");
        return fac("slope", sc, `連續分數：實際 ${zt(za)}；${h} 日扣抵 ${zt(zp)}；${Math.round(w * 100)}/${Math.round((1 - w) * 100)} 加權 ${r2(raw)}（斜率 ÷ 近 60 日典型斜率）`, { raw: r2(raw), continuous: true });
      }
      fac("slope", sc, `實際：${txt(act)}（${A}）；${h} 日扣抵：${txt(pred)}（${B}）；${Math.round(w * 100)}/${Math.round((1 - w) * 100)} 加權 ${r2(raw)}`, { raw: r2(raw) });
      F.slope.provisional = prov;
    })();

    (() => {
      const hs = ctx.piv.hs.filter(p => p.confirmAt <= tc), ls = ctx.piv.ls.filter(p => p.confirmAt <= tc);
      if (!ohlc) return fac("structure", null, "備援資料沒有高低價");
      if (hs.length < 2 || ls.length < 2) return fac("structure", null, "已確認的高低點不足");
      const [h1, h2] = hs.slice(-2), [l1, l2] = ls.slice(-2), x = C[i];
      const HH = h2.p > h1.p, HL = l2.p > l1.p, LH = h2.p < h1.p, LL = l2.p < l1.p;
      let sc = 0, why;
      if (HH && HL) { if (x < l2.p) { sc = -0.5; why = "原本高低點墊高，但收盤跌破前低，初步跌破上升結構"; } else { sc = 1; why = "高點墊高、低點墊高（HH + HL）"; } }
      else if (LH && LL) { if (x > h2.p) { sc = 0.5; why = "原本高低點降低，但收盤突破前高，初步突破下降結構"; } else { sc = -1; why = "高點降低、低點降低（LH + LL）"; } }
      else if (HL && LH) { if (x > h2.p) { sc = 0.5; why = "收斂結構向上突破前高"; } else if (x < l2.p) { sc = -0.5; why = "收斂結構向下跌破前低"; } else why = "高點降低、低點墊高，區間收斂"; }
      else if (HL) { sc = 0.5; why = "低點不再破低"; }
      else if (LH) { sc = -0.5; why = "高點不再創高"; }
      else why = "區間震盪，結構不明";
      fac("structure", sc, `${why}（前高 ${r2(h1.p)}→${r2(h2.p)}，前低 ${r2(l1.p)}→${r2(l2.p)}）`);
      F.structure.provisional = prov;
    })();

    (() => {
      if (i + 1 < s.macd.slow + s.macd.sig + 2) return fac("macd", null, "資料不足");
      const d = dif[i], g = dea[i], h0 = osc[i], h1 = osc[i - 1];
      let streak = 0; for (let j = i; j > 0 && streak < 50; j--) { if (Math.sign(osc[j]) === Math.sign(osc[j - 1]) && Math.abs(osc[j]) < Math.abs(osc[j - 1])) streak++; else break; }
      let since = 0; for (let j = i; j > 0 && Math.sign(osc[j]) === Math.sign(osc[j - 1]); j--) since++;
      const crossToday = Math.sign(h0) !== Math.sign(h1) && h0 !== 0;
      const crossTxt = h0 > 0 ? "黃金交叉" : "死亡交叉", ev = crossToday ? `當日${crossTxt}` : `${crossTxt}後第 ${since + 1} 根`;
      const fade = s.macd.fadeBars, expand = Math.abs(h0) > Math.abs(h1);
      let sc = 0, why;
      if (d > 0 && g > 0 && d > g && expand) { sc = 1; why = "DIF、Signal 在零軸上，DIF > Signal，正柱擴大"; }
      else if (d < 0 && g < 0 && d < g && expand) { sc = -1; why = "DIF、Signal 在零軸下，DIF < Signal，負柱擴大"; }
      else if (h0 > 0 && g < 0) { sc = 0.5; why = "零軸下方黃金交叉"; }
      else if (h0 < 0 && g > 0) { sc = -0.5; why = "零軸上方死亡交叉"; }
      else if (h0 > 0) { sc = streak >= fade ? -0.5 : 0.5; why = streak >= fade ? `正柱連續縮短 ${streak} 根` : "多頭動能仍在但有所減弱"; }
      else if (h0 < 0) { sc = streak >= fade ? 0.5 : -0.5; why = streak >= fade ? `負柱連續縮短 ${streak} 根` : "空頭動能仍在但有所減弱"; }
      else why = "動能方向不明確";
      fac("macd", sc, `${why}；${ev}（DIF ${r2(d)}、Signal ${r2(g)}、柱 ${r2(h0)}）`, { crossToday, barsSinceCross: since });
      F.macd.provisional = prov;
    })();

    (() => {
      const b = tc, n = s.volume.n;
      const vf = ctx.vfld, spot = vf === "sa";
      if (!ohlc) return fac("volume", null, "備援資料沒有高低價");
      if (bars.slice(Math.max(0, b - n), b + 1).some(x => !isNum(x[vf]))) {
        const miss = bars.slice(Math.max(0, b - n), b + 1).filter(x => !isNum(x[vf])).map(x => x.d);
        return fac("volume", null, spot ? `缺少加權指數成交金額（證交所）：${miss.length === 1 && miss[0] === bars[b].d ? bars[b].d + " 尚未公布或下載失敗" : miss.slice(-3).join("、") + (miss.length > 3 ? ` 等 ${miss.length} 天` : "")}` : "沒有期貨成交量資料");
      }
      if (b < n + 1 || ctx.facVolAvg[b] == null) return fac("volume", null, "資料不足");
      const avg = ctx.facVolAvg[b], ratio = bars[b][vf] / avg;
      const L0 = ctx.levelsAt(b - 1, C[b - 1]), cb = C[b], cp = C[b - 1];
      const tag = ratio >= s.volume.hi ? "放量" : ratio <= s.volume.lo ? "縮量" : "正常量";
      let sc = 0, why = "量價方向不明確";
      if (ratio >= s.volume.hi && L0.R && cp <= L0.R.p && cb > L0.R.p) { sc = 1; why = `放量突破壓力 ${r2(L0.R.p)}`; }
      else if (ratio >= s.volume.hi && L0.S && cp >= L0.S.p && cb < L0.S.p) { sc = -1; why = `放量跌破支撐 ${r2(L0.S.p)}`; }
      else if (ratio <= s.volume.lo && L0.S && bars[b].l <= L0.S.p + zoneW && cb >= L0.S.p) { sc = 0.5; why = `縮量回測支撐 ${r2(L0.S.p)} 守穩`; }
      else if (ratio <= s.volume.lo && L0.R && bars[b].h >= L0.R.p - zoneW && cb <= L0.R.p) { sc = -0.5; why = `縮量反彈受阻於壓力 ${r2(L0.R.p)}`; }
      fac("volume", sc, `${why}；${bars[b].d} ${tag}，量比 ${r2(ratio)}（${spot ? `加權指數成交金額 ${r2(bars[b].sa / 1e8)} 億，${n} 日均額 ${r2(avg / 1e8)} 億` : `台指期成交量，${n} 日均量 ${Math.round(avg).toLocaleString()} 口`}）`, { ratio: r2(ratio), date: bars[b].d, source: spot ? "spot" : "futures" });
      if (b !== i || o.nightLive) { F.volume.provisional = true; F.volume.reason += "；盤中無同時段歷史量，改用最後一根完整日 K（暫時）"; }
    })();

    (() => {
      if (bm[i] == null || i < 5 || bw[i - 5] == null || bm[i - 3] == null) return fac("boll", null, "資料不足");
      const x = C[i], expand = bw[i] > bw[i - 5], midUp = bm[i] > bm[i - 3], midDn = bm[i] < bm[i - 3], pct = ctx.pctAt(bw, i), sq = pct != null && pct <= s.boll.squeezePct;
      let sc = 0, why;
      if (x > bu[i] && expand) { sc = 1; why = "價格向上突破上軌且帶寬擴張"; }
      else if (x < bl[i] && expand) { sc = -1; why = "價格向下突破下軌且帶寬擴張"; }
      else if (sq) why = "帶寬收斂（收斂本身不代表多空）";
      else if (x > bm[i] && midUp) { sc = 0.5; why = "價格在中軌之上且中軌上揚"; }
      else if (x < bm[i] && midDn) { sc = -0.5; why = "價格在中軌之下且中軌下彎"; }
      else why = "價格方向不明";
      fac("boll", sc, `${why}（帶寬 ${r2(bw[i] * 100)}%，${expand ? "擴張" : "收窄"}，${s.pctDays} 日百分位 ${pct == null ? "—" : r2(pct)}）`);
      F.boll.provisional = prov;
    })();

    (() => {
      const b = DED_MAS.map(N => biasArr[N][i]);
      if (b.some(v => v == null) || i < 3 || biasArr[20][i - 3] == null) return fac("bias", null, "資料不足");
      const pos = b.filter(v => v > 0).length, dir = biasArr[20][i] - biasArr[20][i - 3];
      let sc = 0;
      if (pos === 4 && dir > 0) sc = 1; else if (pos === 0 && dir < 0) sc = -1; else if (pos >= 3) sc = 0.5; else if (pos <= 1) sc = -0.5;
      fac("bias", sc, `價格在 ${pos}/4 條均線之上，MA20 乖離 ${r2(b[2])}%（3 日${dir > 0 ? "擴大" : "縮小"}）`);
      F.bias.provisional = prov;
    })();

    let num = 0, den = 0, all = 0; const factors = [];
    for (const [k] of FACTORS) {
      const f = F[k], w = s.weights[k] || 0, on = !!s.enabled[k];
      f.weight = w; f.enabled = on; if (!on) f.reason = "已停用";
      if (on) { all += w; if (f.available) { num += f.score * w; den += w; } }
      factors.push(f);
    }
    const coverage = all ? den / all * 100 : 0, score = den ? 100 * num / den : null;
    // v4 P0：原始加權分數（缺資料的因子以 0 計、不放大其餘權重）＋重要因子缺失。用來防止「只因缺資料」讓正規化分數跨過門檻
    const rawScore = all && den ? 100 * num / all : null, keyMissing = KEY_FACTORS.filter(k => s.enabled[k] && F[k] && !F[k].available);
    return { F, factors, score: r2(score), rawScore: r2(rawScore), coverage: r2(coverage), keyMissing, missing: factors.filter(f => f.enabled && !f.available).map(f => f.key),
      trend: classify(score, s.thresholds), provisional: factors.some(f => f.enabled && f.provisional) };
  }
  /** 逐日歷史評分（每天只用當天收盤以前的資料）。回傳與 ctx 索引對齊的陣列；附參數版本，避免不同參數混成同一條走勢。 */
  function scoreHistory(ctx, from, to, withFactors) {
    const out = [], end = Math.min(to == null ? ctx.n - 1 : to, ctx.last);
    for (let i = Math.max(0, from || 0); i <= end; i++) {
      const fa = factorsAt(ctx, i, { tc: i });
      out.push({ i, d: ctx.bars[i].d, close: ctx.C[i], score: fa.score, rawScore: fa.rawScore, keyMissing: fa.keyMissing, coverage: fa.coverage, F: withFactors ? fa.F : undefined,
        scores: withFactors ? Object.fromEntries(fa.factors.map(f => [f.key, f.available && f.enabled ? f.score : null])) : undefined });
    }
    return { paramsVersion: paramsVersion(ctx.s), points: out };
  }
  /** 評分動能：ScoreChange(N) = Score(t) − Score(t−N)；與總分分開顯示，不重複計分。 */
  function momentum(pts, s) {
    const sc = pts.map(p => p.score), t = sc.length - 1, M = s.momentum;
    if (t < 0 || sc[t] == null) return null;
    const ch = N => (t - N >= 0 && sc[t - N] != null ? r2(sc[t] - sc[t - N]) : null);
    const avg = N => { const w = sc.slice(Math.max(0, t - N + 1)).filter(isNum); return w.length === Math.min(N, t + 1) ? r2(w.reduce((a, b) => a + b, 0) / w.length) : null; };
    const last20 = sc.slice(Math.max(0, t - 19)).filter(isNum);
    const c5 = ch(5);
    const label = c5 == null ? "資料不足" : c5 >= M.strong ? "明顯改善" : c5 >= M.mild ? "逐漸改善" : c5 > -M.mild ? "相對穩定" : c5 > -M.strong ? "逐漸惡化" : "明顯惡化";
    return { score: sc[t], ch3: ch(3), ch5: c5, ch10: ch(10), ma5: avg(5), ma10: avg(10), hi20: last20.length ? Math.max(...last20) : null, lo20: last20.length ? Math.min(...last20) : null, label };
  }
  /** 標記評分由負轉正、由正轉負、跨越偏多／偏空門檻的日期。 */
  function scoreEvents(pts, T) {
    const ev = [];
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1].score, b = pts[k].score; if (a == null || b == null) continue;
      if (a < 0 && b >= 0) ev.push({ k, d: pts[k].d, type: "neg2pos", label: "由負轉正" });
      if (a >= 0 && b < 0) ev.push({ k, d: pts[k].d, type: "pos2neg", label: "由正轉負" });
      if (a < T.bull && b >= T.bull) ev.push({ k, d: pts[k].d, type: "bullUp", label: "站上偏多門檻" });
      if (a > T.bear && b <= T.bear) ev.push({ k, d: pts[k].d, type: "bearDown", label: "跌破偏空門檻" });
    }
    return ev;
  }

  /* ---------- 主分析 ---------- */
  /** 把即時報價併入日 K（未收盤 K 只計一次）；analyze 與 Worker 推播共用，確保盤中評分算法一致 */
  function liveBars(base, q, quotesIn, session, s, mstate) {
    const warn = [], opts = { quotes: quotesIn };
    // 序列：即時報價屬於還沒有正式資料的交易日 → 加一根「未收盤 K」（只計一次）；正式資料已含當日 → 不重複計入
    const full = s.kline === "full";
    const bars = base.map(b => ({ ...b })); const lastD = bars[bars.length - 1].d, qd = qdate(q);
    let partial = false, pendingOfficial = false;
    const qbar = (x, d, extra) => ({ d, o: isNum(x.open) ? x.open : x.price, h: isNum(x.high) ? Math.max(x.high, x.price) : x.price,
      l: isNum(x.low) ? Math.min(x.low, x.price) : x.price, c: x.price, v: isNum(x.volume) ? x.volume : null, partial: true, live: true, ...extra });
    if (!full) {
      if (q && isNum(q.price) && session === "day" && !(q.fallback && quoteSessionOf(q) !== "day") && qd && qd > lastD) {
        partial = mstate === "day_open"; pendingOfficial = !partial; bars.push(qbar(q, qd));
      }
    } else {
      // 夜盤歸屬：15:00 後開始的夜盤屬於下一個交易日；凌晨（< 06:00）的夜盤屬於當日（週六凌晨屬於下週一）
      const hasQs = !!opts.quotes, qs = opts.quotes || {}, okFor = (x, ss) => x && !(x.fallback && quoteSessionOf(x) !== ss);
      const dayQ = hasQs ? qs.day || null : (session === "day" && okFor(q, "day") ? q : null), nightQ = hasQs ? qs.night || null : (session === "night" && okFor(q, "night") ? q : null);
      const belongs = x => { const d = qdate(x); if (!d) return null; const tt = String(x.time || "").padStart(6, "0"), wd = weekday(d);
        return tt >= "150000" || wd === 0 || wd === 6 ? nextTradingDays(d, 1)[0] : d; };
      const dqd = qdate(dayQ);
      if (dayQ && isNum(dayQ.price) && dqd && dqd > lastD) {
        const nq = nightQ && isNum(nightQ.price) && belongs(nightQ) === dqd ? nightQ : null, b = qbar(dayQ, dqd, { nightIncluded: !!nq });
        if (nq) { b.o = isNum(nq.open) ? nq.open : nq.price; b.h = Math.max(b.h, isNum(nq.high) ? nq.high : nq.price); b.l = Math.min(b.l, isNum(nq.low) ? nq.low : nq.price); b.v = (b.v || 0) + (nq.volume || 0); }
        else warn.push("全日 K：今天這根還沒有前一晚夜盤的資料，暫時只含日盤。");
        partial = mstate === "day_open"; pendingOfficial = !partial; bars.push(b);
      }
      if (nightQ && isNum(nightQ.price)) {
        const bt = belongs(nightQ);
        if (bt && bt > bars[bars.length - 1].d) {
          if (mstate === "night_open") { bars.push(qbar(nightQ, bt, { nightOnly: true })); warn.push(`全日 K：最新一根是 ${bt} 交易日，目前只含夜盤，尚未收盤。`); }
          else warn.push(`非交易時段：K 線與評分以最後交易日 ${bars[bars.length - 1].d} 為準；屬於 ${bt} 交易日的夜盤（收 ${nightQ.price}）未併入 K 線，只用於現價與風報比。`);
        }
      }
    }
    return { bars, partial, pendingOfficial, warn };
  }
  /** 輕量盤中評分（推播用）：與 analyze 相同的併 K 方式與 factorsAt 參數，只算即時評分與上一根已完成 K 的收盤評分 */
  function liveScore(opts) {
    const s = opts.settings || clone(DEFAULTS), now = opts.now || Date.now(), q = opts.quote || null, session = opts.session || pickSession(s.session, now), mstate = marketState(now);
    const base = (opts.bars || []).filter(b => isNum(b.c)); if (base.length < 80) return { error: "歷史 K 線不足" };
    const LB = liveBars(base, q, opts.quotes, session, s, mstate), bars = LB.bars, t = bars.length - 1; let tc = t; while (tc > 0 && bars[tc].partial) tc--;
    const C = bars.map(b => b.c), P = q && isNum(q.price) ? q.price : C[t], nightLive = s.kline !== "full" && !!(q && isNum(q.price) && !bars[t].live);
    const ctx = prepare(bars, s, { lastCompleted: tc, ohlc: true }), todayTpe = tpeParts(now).date;
    const V4 = opts.Eval4 || null, v4c = V4 && V4.cfgOf(s).trendModel === "v4c";
    const tr = (j, fa) => { if (!v4c) return fa; const x = V4.trendAt(ctx, j, fa.F, "v4c", s); return { ...fa, score: x.score, coverage: x.coverage, rawScore: x.rawScore, keyMissing: x.keyMissing }; };
    const live = tr(t, factorsAt(ctx, t, { tc, P, today: todayTpe, mstate, prov: !!bars[t].partial, nightLive })), close = tr(tc, factorsAt(ctx, tc, { tc }));
    const prevClose = tc > 0 ? tr(tc - 1, factorsAt(ctx, tc - 1, { tc: tc - 1 })) : null;
    return { score: live.score, coverage: live.coverage, rawScore: live.rawScore, keyMissing: live.keyMissing || [], closeScore: close.score, closeDate: bars[tc].d,
      closeCoverage: close.coverage, closeRaw: close.rawScore, closeKey: close.keyMissing || [], prevCloseScore: prevClose ? prevClose.score : null, price: P, partial: !!bars[t].partial, nightLive, barDate: bars[t].d };
  }
  /**
   * opts: { bars, rollovers, source, quote, session, now(ms), settings, future:[…], position:{side,avg,lots}, overrides:{entry,stop,target}, ohlc:true }
   */
  function analyze(opts) {
    const s = opts.settings || clone(DEFAULTS), now = opts.now || Date.now();
    const q = opts.quote || null, session = opts.session || pickSession(s.session, now), mstate = marketState(now);
    const base = (opts.bars || []).filter(b => isNum(b.c));
    const result = { meta: { engine: VERSION, paramsVersion: paramsVersion(s), product: s.product, timezone: TZ, source: opts.source || null,
      session, marketState: mstate, rollovers: (opts.rollovers || []).length, adjusted: (opts.rollovers || []).length > 0, generatedAt: new Date(now).toISOString() },
      warnings: [] };
    const W = result.warnings;
    if (!base.length) { result.error = "沒有歷史 K 線"; return result; }

    // 1. 序列（與推播共用 liveBars）
    const LB = liveBars(base, q, opts.quotes, session, s, mstate), bars = LB.bars, partial = LB.partial, pendingOfficial = LB.pendingOfficial; W.push(...LB.warn);
    const full = s.kline === "full", qd = qdate(q);
    const t = bars.length - 1; let tc = t; while (tc > 0 && bars[tc].partial) tc--;   // tc：最後一根已完成 K
    const C = bars.map(b => b.c), P = q && isNum(q.price) ? q.price : C[t];
    const nightLive = !full && !!(q && isNum(q.price) && !bars[t].live);
    result.meta.kline = full ? "full" : "day";
    result.meta.lastClosedBar = bars[tc] ? bars[tc].d : null;
    result.meta.barClosed = !bars[t].partial;
    result.meta.livePriceInBars = !!bars[t].live;
    result.meta.dataTime = q && q.time ? `${qd || ""} ${String(q.time).padStart(6, "0").replace(/(\d\d)(\d\d)(\d\d)/, "$1:$2:$3")}`.trim() : bars[t].d;
    for (const g of gapCheck(bars.slice(0, tc + 1))) W.push(g.text);
    if (pendingOfficial) W.push("日盤已收盤，期交所正式日 K 尚未更新，今天這根暫用即時行情的資料。");
    if (nightLive) W.push("夜盤報價不併入日 K；技術指標以日盤已完成 K 線計算，現價只用於風報比與突破判斷（暫時訊號）。");

    // 2. 資料新鮮度
    let stale = false;
    const todayTpe = tpeParts(now).date;
    if (mstate === "closed" && !W.some(w => w.startsWith("非交易時段"))) W.push(`非交易時段：以最後交易日 ${bars[tc].d} 的資料評估。`);
    let dataState = "ok";
    if (q && qd && mstate !== "closed" && qd < addDays(todayTpe, -1)) {   // 交易時段內報價停在兩天以前：可能是休市，也可能是資料中斷；沒有官方交易日曆可確認 → 狀態未知
      dataState = "unknown"; W.push(`報價日期 ${qd} 早於昨天：可能是休市，也可能是資料中斷，無法確認（沒有官方交易日曆）。新部位的正式訊號暫停。`);
    }
    if (q && qd && q.time && mstate !== "closed" && qd >= addDays(todayTpe, -1)) {
      const tt = String(q.time).padStart(6, "0"), qms = Date.parse(`${qd}T${tt.slice(0, 2)}:${tt.slice(2, 4)}:${tt.slice(4, 6)}+08:00`);
      if (isFinite(qms) && now - qms > s.risk.staleMin * 60e3) { stale = true; W.push(`報價時間 ${result.meta.dataTime} 已超過 ${s.risk.staleMin} 分鐘未更新。`); }
    }
    const expectLast = (() => { let d = tpeParts(now).date; if (tpeParts(now).min < 900) d = addDays(d, -1); while ([0, 6].includes(weekday(d))) d = addDays(d, -1); return d; })();
    // 有報價時以「報價日期」判斷歷史是否落後（連假期間報價也停在最後交易日，不算過期）；沒有報價才用日曆推算
    const ref = qd ? (qd < expectLast ? qd : expectLast) : expectLast;
    const tradDaysBehind = (() => { let n = 0, d = bars[tc].d; while (d < ref && n < 30) { d = addDays(d, 1); if (![0, 6].includes(weekday(d))) n++; } return n; })();
    if (tradDaysBehind > (qd ? 1 : 3)) { stale = true; W.push(`歷史 K 線最後一天是 ${bars[tc].d}，比最新報價日落後，可能已過期。`); }
    if (!q) W.push("沒有即時報價，以最後一根日 K 計算。");
    result.meta.stale = stale; result.meta.dataState = stale ? "stale" : dataState;

    // 3. 指標（與歷史逐日評分共用 prepare／factorsAt）
    const ohlc = opts.ohlc !== false;
    const ctx = prepare(bars, s, { lastCompleted: tc, ohlc });
    Object.defineProperty(result, "_ctx", { value: ctx, enumerable: false });
    const { mas, dif, dea, osc, bm, bu, bl, bw, bias: biasArr, piv } = ctx, levelsAt = ctx.levelsAt;
    const macdOk = C.length >= s.macd.slow + s.macd.sig + 2;
    const pw = (arr, i) => ctx.pctAt(arr, i);
    const ATR = ctx.atr[tc];
    const ind = {
      ma: DED_MAS.map(n => ({ n, value: r2(mas[n][t]), bias: r2(biasArr[n][t]), biasPct: r2(pw(biasArr[n], t)) })),
      macd: macdOk ? { dif: r2(dif[t]), signal: r2(dea[t]), hist: r2(osc[t]), prevHist: r2(osc[t - 1]) } : null,
      boll: bm[t] != null ? { mid: r2(bm[t]), upper: r2(bu[t]), lower: r2(bl[t]), bandwidth: r2(bw[t] * 100), bandwidth5: bw[t - 5] != null ? r2(bw[t - 5] * 100) : null,
        bwPct: r2(pw(bw, t)), state: null } : null,
      atr: r2(ATR), atrPeriod: s.atr.n,
    };
    if (ind.boll) ind.boll.state = ind.boll.bwPct != null && ind.boll.bwPct <= s.boll.squeezePct ? "收斂" : (bw[t - 5] != null && bw[t] > bw[t - 5] ? "擴張" : "收窄中");

    // 4. 均線扣抵（未來價格預設最新價，可自訂）
    const fut = []; for (let k = 0; k < s.deduction.days; k++) fut.push(isNum((opts.future || [])[k]) ? opts.future[k] : P);
    const ded = {}; for (const n of DED_MAS) ded[n] = deduction(C, n, fut, s.deduction.days, s.deduction.flatPct, s.deduction.slopeN, bars[t].d, P);
    result.deduction = { assumed: fut, basis: bars[t].live ? "今日未收盤 K（即時價）只計一次" : "最後一根已完成日 K", tradingDayNote: "未來交易日以週一至週五推算，未排除國定假日",
      items: DED_MAS.map(n => ded[n]), crosses: crossHints(ded), predictive: true };

    // 5. 支撐壓力（只用已確認 Pivot）
    const zoneW = ATR ? ATR * s.pivot.zoneATR : 0;
    const lastSH = piv.hs.filter(p => p.confirmAt <= tc).slice(-1)[0] || null, lastSL = piv.ls.filter(p => p.confirmAt <= tc).slice(-1)[0] || null;
    const lv = levelsAt(tc, P);
    const brk = (() => {
      if (!lastSH && !lastSL) return { state: "資料不足" };
      const cc = C[tc];
      if (lastSH && cc > lastSH.p) return { state: "突破前高", level: lastSH.p };
      if (lastSL && cc < lastSL.p) return { state: "跌破前低", level: lastSL.p };
      return { state: "區間內" };
    })();
    const zone = p => (p ? { level: r2(p.p), from: r2(p.p - zoneW), to: r2(p.p + zoneW), date: p.d } : null);
    result.levels = { lastSwingHigh: lastSH ? { price: lastSH.p, date: lastSH.d } : null, lastSwingLow: lastSL ? { price: lastSL.p, date: lastSL.d } : null,
      resistance: zone(lv.R), support: zone(lv.S), breakout: brk, atr: r2(ATR), refPrice: P, pivotLookback: s.pivot.lookback,
      liveBreak: nightLive && lastSH && P > lastSH.p ? "夜盤現價高於前高（暫時）" : nightLive && lastSL && P < lastSL.p ? "夜盤現價低於前低（暫時）" : null };

    // 6–7. 八項因子與總分（共用 factorsAt）
    const FA = factorsAt(ctx, t, { tc, P, today: todayTpe, mstate, prov: !!bars[t].partial, nightLive });
    const factors = FA.factors, coverage = FA.coverage, score = FA.score, T = s.thresholds, trend = FA.trend;
    result.weekly = ctx.wk.slice(-60).map((w, k, arr) => ({ week: w.w, o: r2(w.o), h: r2(w.h), l: r2(w.l), c: r2(w.c), v: w.v,
      closed: k < arr.length - 1 || !FA.F.weekly.provisional }));
    result.factors = factors; result.score = score; result.coverage = coverage; result.trend = trend; result.rawScore = FA.rawScore; result.keyMissing = FA.keyMissing;
    result.provisional = FA.provisional || nightLive;
    result.indicators = ind;
    if (IND && ctx.X) {
      const tech = IND.summaryAt(ctx, ctx.X, t, tc);
      tech.weekly = IND.weeklyTrend(ctx, ctx.X.I);
      const ap = ctx.pctAt(ctx.atr, tc), bp = ind.boll ? ind.boll.bwPct : null, parts = [ap, bp].filter(isNum);
      const lvl = parts.length ? Math.max(...parts) : null;   // 風險分類取各項百分位最高者（保守），各項數值另外列出
      tech.volatility = { atrPct: r2(ap), bwPct: bp, score: r2(lvl), cls: lvl == null ? "資料不足" : lvl < 25 ? "低波動" : lvl < 75 ? "正常波動" : lvl < 95 ? "高波動" : "極端波動",
        coverage: r2(parts.length / 5 * 100), missing: ["臺指選擇權波動率指數百分位", "美國 VIX 百分位", "隱含波動率變化"], note: "高波動不代表空頭；分類取各項百分位中最高者（保守）；目前只用 ATR 與布林帶寬，其餘資料來源尚未接上" };
      result.tech = tech;
    }

    // 7b. 支撐壓力整合（不影響多空評分；既有 Pivot 支撐壓力與交易計畫保留，另外提供整合版比較）
    const LVm = typeof Levels !== "undefined" ? Levels : (typeof require !== "undefined" ? (() => { try { return require("./levels.js"); } catch (e) { return null; } })() : null);
    if (LVm) {
      const Zs = LVm.analyze(ctx, tc, P, s, { avwap: result.tech && result.tech.avwap ? result.tech.avwap.lines : [] });
      result.levels.zones = Zs;
      if (Zs.available) {
        const mult = { TXF: 200, MXF: 50, TMF: 10 }[s.product] || 200, CC = { commission: (s.costs || DEFAULTS.costs).commission, taxRate: (s.costs || DEFAULTS.costs).taxRate, slip: (s.costs || DEFAULTS.costs).slipPts, mult },
          cost = { ...LVm.roundTripCost(P, mult, CC), ...CC }, en = (opts.overrides || {}).entry;   // v4.3.1：與交易計畫、回測同一組成本設定
        result.levels.zonePlan = { long: LVm.plan(Zs, 1, s, cost, isNum(en) ? en : null), short: LVm.plan(Zs, -1, s, cost, isNum(en) ? en : null),
          cost: { points: r2(cost.points), nt: Math.round(cost.nt), product: s.product, note: `一口來回：手續費 ${CC.commission}×2 元、期交稅 ${CC.taxRate}×2、滑價 ${CC.slip}×2 點（與交易計畫相同的成本設定）` }, minRR: s.rr.min };
      }
    }

    // 8. 交易計畫：結構停損 + ATR 緩衝（v4.2：預設用「有效」支撐壓力區，與 K 線圖、交易規劃同一套；舊 Pivot 版保留作比較）
    const planPivot = side => {
      const ov = opts.overrides || {}, A = ATR || 0, buf = A * s.atr.stopMult;
      const entry = isNum(ov.entry) ? ov.entry : P;
      const L1 = levelsAt(tc, entry);
      let stop, stopWhy, target, tgtWhy;
      if (side > 0) {
        if (L1.S) { stop = L1.S.p - buf; stopWhy = `支撐 ${r2(L1.S.p)} − ${s.atr.stopMult}×ATR`; } else { stop = entry - 2 * A; stopWhy = "無已確認支撐，暫用 2×ATR"; }
        const R = [...piv.hs, ...piv.ls].filter(p => p.confirmAt <= tc && p.i >= tc - 120 && p.p >= entry + 0.5 * A).sort((a, b) => a.p - b.p)[0];
        if (R) { target = R.p; tgtWhy = `壓力 ${r2(R.p)}`; } else { target = entry + s.atr.targetATR * A; tgtWhy = `上方無壓力，以 ${s.atr.targetATR}×ATR 推估`; }
      } else {
        if (L1.R) { stop = L1.R.p + buf; stopWhy = `壓力 ${r2(L1.R.p)} + ${s.atr.stopMult}×ATR`; } else { stop = entry + 2 * A; stopWhy = "無已確認壓力，暫用 2×ATR"; }
        const S2 = [...piv.hs, ...piv.ls].filter(p => p.confirmAt <= tc && p.i >= tc - 120 && p.p <= entry - 0.5 * A).sort((a, b) => b.p - a.p)[0];
        if (S2) { target = S2.p; tgtWhy = `支撐 ${r2(S2.p)}`; } else { target = entry - s.atr.targetATR * A; tgtWhy = `下方無支撐，以 ${s.atr.targetATR}×ATR 推估`; }
      }
      if (isNum(ov.stop)) { stop = ov.stop; stopWhy = "自訂"; }
      if (isNum(ov.target)) { target = ov.target; tgtWhy = "自訂"; }
      const risk = (entry - stop) * side, reward = (target - entry) * side;
      return { side, entry: r2(entry), stop: r2(stop), target: r2(target), stopWhy, tgtWhy, risk: r2(risk), reward: r2(reward), rr: rrRatio(risk, reward), ok: risk > 0 && reward > 0 && rrRatio(risk, reward) >= s.rr.min };
    };

    const ZV = result.levels && result.levels.zones && result.levels.zones.available ? result.levels.zones : null;
    const zValid = z => z && (z.strength >= 35 || z.effectiveTests >= 1);   // 與 K 線圖、Levels.plan 相同的「有效」定義
    const plan = side => {
      if (!ZV) return { ...planPivot(side), basis: "pivot" };
      const ov = opts.overrides || {}, A = ATR || 0, buf = A * s.atr.stopMult, entry = isNum(ov.entry) ? ov.entry : P, adj = bars[tc].adj || 0;
      const all = [...ZV.supports, ...ZV.resistances, ...(ZV.current ? [ZV.current] : [])].filter(zValid).map(z => ({ ...z, lo: z.lo - adj, hi: z.hi - adj }));
      const zt = z => `${Math.round(z.lo)}～${Math.round(z.hi)}（強度 ${z.strength}）`;
      let stop, stopWhy, target, tgtWhy;
      if (side > 0) {
        const sz = all.filter(z => z.lo < entry).sort((a, b) => b.lo - a.lo)[0], tz = all.filter(z => z.lo > entry).sort((a, b) => a.lo - b.lo)[0];
        if (sz) { stop = sz.lo - buf; stopWhy = `有效支撐區 ${zt(sz)} 下緣 − ${s.atr.stopMult}×ATR`; } else { stop = entry - 2 * A; stopWhy = "下方沒有有效支撐區，暫用 2×ATR"; }
        if (tz) { target = tz.lo; tgtWhy = `有效壓力區 ${zt(tz)} 下緣`; } else { target = entry + s.atr.targetATR * A; tgtWhy = `上方沒有有效壓力區，以 ${s.atr.targetATR}×ATR 推估`; }
      } else {
        const sz = all.filter(z => z.hi > entry).sort((a, b) => a.hi - b.hi)[0], tz = all.filter(z => z.hi < entry).sort((a, b) => b.hi - a.hi)[0];
        if (sz) { stop = sz.hi + buf; stopWhy = `有效壓力區 ${zt(sz)} 上緣 + ${s.atr.stopMult}×ATR`; } else { stop = entry + 2 * A; stopWhy = "上方沒有有效壓力區，暫用 2×ATR"; }
        if (tz) { target = tz.hi; tgtWhy = `有效支撐區 ${zt(tz)} 上緣`; } else { target = entry - s.atr.targetATR * A; tgtWhy = `下方沒有有效支撐區，以 ${s.atr.targetATR}×ATR 推估`; }
      }
      if (isNum(ov.stop)) { stop = ov.stop; stopWhy = "自訂"; }
      if (isNum(ov.target)) { target = ov.target; tgtWhy = "自訂"; }
      const BTp = typeof Backtest !== "undefined" ? Backtest : (typeof require === "function" ? (() => { try { return require("./backtest.js"); } catch (e) { return null; } })() : null);
      if (BTp) { if (!isNum(ov.stop)) stop = BTp.roundPx(stop, side, "stop"); if (!isNum(ov.target)) target = BTp.roundPx(target, side, "target"); }
      const tEst = !isNum(ov.target) && /推估/.test(tgtWhy), cs = s.costs || DEFAULTS.costs, m0 = { TXF: 200, MXF: 50, TMF: 10 }[s.product] || 10;
      const risk = (entry - stop) * side, reward = (target - entry) * side;
      const rrNet = BTp ? BTp.netRR({ side, entry, stop, target, mult: m0, slip: cs.slipPts, commission: cs.commission, taxRate: cs.taxRate }) : rrRatio(risk, reward);
      return { side, entry: r2(entry), stop: r2(stop), target: r2(target), stopWhy, tgtWhy, risk: r2(risk), reward: r2(reward), rr: rrRatio(risk, reward), rrNet, ok: risk > 0 && reward > 0 && isNum(rrNet) && rrNet >= s.rr.min, basis: "zones",
        targetSource: isNum(ov.target) ? "custom" : tEst ? "atr" : "level", stopSource: isNum(ov.stop) ? "custom" : /暫用/.test(stopWhy) ? "atr" : "level",
        tooClose: target != null && Math.abs(target - entry) < 0.5 * A ? "目標距進場價不到 0.5×ATR，空間有限" : null, pivot: planPivot(side) };
    };

    // 9. 進場時機（只用已完成 K 與已確認 Pivot）
    const timing = side => {
      const K = 3, out = { confirmed: false, why: "" };
      if (side > 0) {
        for (let j = tc; j > tc - K && j > 0; j--) {
          const R = levelsAt(j - 1, C[j - 1]).R;
          if (R && C[j - 1] <= R.p && C[j] > R.p && C[tc] > R.p) { out.confirmed = true; out.why = `${bars[j].d} 收盤突破壓力 ${r2(R.p)}`; return out; }
          const S = levelsAt(j - 1, C[j - 1]).S;
          if (S && bars[j].l <= S.p + zoneW && C[j] >= S.p && C[tc] > S.p) { out.confirmed = true; out.why = `${bars[j].d} 回測支撐 ${r2(S.p)} 守住`; return out; }
        }
        out.why = "尚未確認突破壓力或回測支撐";
      } else {
        for (let j = tc; j > tc - K && j > 0; j--) {
          const S = levelsAt(j - 1, C[j - 1]).S;
          if (S && C[j - 1] >= S.p && C[j] < S.p && C[tc] < S.p) { out.confirmed = true; out.why = `${bars[j].d} 收盤跌破支撐 ${r2(S.p)}`; return out; }
          const R = levelsAt(j - 1, C[j - 1]).R;
          if (R && bars[j].h >= R.p - zoneW && C[j] <= R.p && C[tc] < R.p) { out.confirmed = true; out.why = `${bars[j].d} 反彈壓力 ${r2(R.p)} 受阻`; return out; }
        }
        out.why = "尚未確認跌破支撐或反彈受阻";
      }
      return out;
    };

    // 10. 風險
    const b20 = ind.ma.find(m => m.n === 20).biasPct;
    const risk = { hot: b20 != null && b20 >= s.risk.hotPct, cold: b20 != null && b20 <= s.risk.coldPct, bias20Pct: b20, stale, coverageOk: coverage >= s.minCoverage, notes: [] };
    if (risk.hot) risk.notes.push(`MA20 乖離在歷史第 ${b20} 百分位（≥ ${s.risk.hotPct}），限制追多`);
    if (risk.cold) risk.notes.push(`MA20 乖離在歷史第 ${b20} 百分位（≤ ${s.risk.coldPct}），限制追空`);
    if (!risk.coverageOk) risk.notes.push(`有效資料覆蓋率 ${r2(coverage)}% 低於 ${s.minCoverage}%，禁止正式進場訊號`);
    if (stale) risk.notes.push("資料可能過期，禁止正式進場訊號");
    if (b20 == null) risk.notes.push(`歷史不足 ${s.pctDays} 日，無法判斷過熱／超跌`);
    result.risk = risk;

    // 11. 空手建議
    const evalSide = side => {
      const p = plan(side), tm = timing(side);
      const conds = [
        { name: "多空評分", pass: score != null && (side > 0 ? score >= T.bull : score <= T.bear), detail: `${r2(score)}（門檻 ${side > 0 ? "≥ " + T.bull : "≤ " + T.bear}）` },
        { name: "資料覆蓋率", pass: risk.coverageOk && !stale, detail: `${r2(coverage)}%（最低 ${s.minCoverage}%）${stale ? "，資料過期" : ""}` },
        { name: "風險報酬比", pass: p.ok, detail: p.rr == null ? "無法計算" : `淨 1 : ${r2(p.rrNet ?? p.rr)}（最低 1 : ${s.rr.min}）${p.targetSource === "atr" ? "；目標是 ATR 推估，不是實際壓力" : ""}` },
        { name: side > 0 ? "突破或回測確認" : "跌破或反彈受阻確認", pass: tm.confirmed, detail: tm.why },
        { name: side > 0 ? "未過熱" : "未超跌", pass: side > 0 ? !risk.hot : !risk.cold, detail: b20 == null ? "百分位資料不足" : `MA20 乖離百分位 ${b20}` },
      ];
      if (b20 == null) conds[4].pass = false;
      return { plan: p, timing: tm, conds, allPass: conds.every(c => c.pass) };
    };
    const L = evalSide(1), S = s.allowShort ? evalSide(-1) : null;
    let advice;
    if (score == null) advice = { action: "wait", label: "資料不足", tone: 0, why: "沒有可用的評價因子" };
    else if (score >= T.bull) {
      if (L.allPass) advice = { action: "long", label: score >= T.strongBull ? "符合做多條件" : "符合試單條件（做多）", tone: 1, why: L.timing.why };
      else { const f = L.conds.find(c => !c.pass); advice = { action: "wait", label: f.name === "未過熱" ? "偏多但過熱，限制追多" : f.name === "風險報酬比" ? "偏多，風報比不足不建議進場" : f.name === "資料覆蓋率" ? "偏多，資料不足禁止正式訊號" : "偏多，等待確認", tone: 0.5, why: `${f.name}：${f.detail}` }; }
    } else if (score <= T.bear) {
      if (!S) advice = { action: "wait", label: "偏空，不做多", tone: -0.5, why: "做空建議已在後台停用" };
      else if (S.allPass) advice = { action: "short", label: score <= T.strongBear ? "符合做空條件" : "符合試單條件（做空）", tone: -1, why: S.timing.why };
      else { const f = S.conds.find(c => !c.pass); advice = { action: "wait", label: f.name === "未超跌" ? "偏空但超跌，限制追空" : f.name === "風險報酬比" ? "偏空，風報比不足不建議進場" : f.name === "資料覆蓋率" ? "偏空，資料不足禁止正式訊號" : "偏空，等待確認", tone: -0.5, why: `${f.name}：${f.detail}` }; }
    } else advice = { action: "wait", label: "觀望", tone: 0, why: "多空未明" };
    // 11b. 歷史評分（近期）、評分動能、三種策略（共用 factorsAt／Strategies.evaluate）
    const hd = Math.max(40, (opts.historyDays || 0));
    const hist = scoreHistory(ctx, Math.max(0, tc - hd + 1), tc).points;
    if (hist.length && hist[hist.length - 1].i === t) hist.pop();
    hist.push({ i: t, d: bars[t].d, close: C[t], score, coverage, provisional: !!bars[t].partial || nightLive });
    const SC = Array(bars.length).fill(null); for (const p of hist) SC[p.i] = p.score;
    result.scoreHistory = { paramsVersion: result.meta.paramsVersion, points: hist };
    result.momentum = momentum(hist, s);
    // 11c. 評分策略（唯一的交易策略，只做多）
    //  - 「最新訊號」：判斷用評分（收盤或盤中即時）與門檻的關係，再經共用進場資格 Backtest.entryEligibility（覆蓋率、新鮮度、完整性、來源）
    //  - 「策略假設持倉」：用與回測相同的模擬器 Backtest.simulate 回放近期歷史（隔日開盤成交、停損、出場、轉倉），只供參考，不代表使用者已進場
    //  - 「使用者實際持倉」：只來自「我的部位」
    const BTm = typeof Backtest !== "undefined" ? Backtest : (typeof require === "function" ? (() => { try { return require("./backtest.js"); } catch (e) { return null; } })() : null);
    const SS = { ...DEFAULTS.scoreStrategy, ...(s.scoreStrategy || {}) }, mult0 = { TXF: 200, MXF: 50, TMF: 10 }[s.product] || 10;
    const nextOpen = full ? "下一根全日 K 開盤（通常是當天 15:00 夜盤開盤）" : "下一個日盤開盤（08:45）";
    // 選定的趨勢評分模型（v3 原八因子／v4c 候選）：決策、資格、出場、回放全部用同一個模型（v4.1 修正：切換模型必須完整生效）
    const V4e = typeof Eval4 !== "undefined" ? Eval4 : (typeof require === "function" ? (() => { try { return require("./eval4.js"); } catch (e) { return null; } })() : null);
    const tModel = V4e ? V4e.cfgOf(s).trendModel : "v3";
    const trendOf = (i, fa) => {   // fa：factorsAt 的結果
      if (tModel === "v4c" && V4e) { const x = V4e.trendAt(ctx, i, fa.F, "v4c", s); return { score: x.score, coverage: x.coverage, rawScore: x.rawScore, keyMissing: x.keyMissing, F: fa.F, parts: x.parts }; }
      return { score: fa.score, coverage: fa.coverage, rawScore: fa.rawScore, keyMissing: fa.keyMissing, F: fa.F }; };
    const scoreAtClose = j => trendOf(j, factorsAt(ctx, j, { tc: j })).score;
    const live = !!bars[t].partial || nightLive, closePt = trendOf(tc, factorsAt(ctx, tc, { tc })), liveT = trendOf(t, FA);
    const scClose = closePt.score, covClose = closePt.coverage;
    // v4.3.1：盤中報價要「允許使用＋已核對＋未過期」才可作為正式判斷；否則盤中評分只是暫時評價，正式判斷沿用最後收盤（不被覆蓋）
    const QC = quoteCheck(q, { settings: s, now, mstate, lastBar: bars[tc], lastBarDate: bars[tc] ? bars[tc].d : null }), QG = quoteGate(QC, stale);
    const wantLive = SS.useLive !== false && live && liveT.score != null, useLive = wantLive && QG.formal;
    const liveProv = wantLive && !QG.formal ? { score: liveT.score, why: QG.why || "報價未核對" } : null;
    const dScore = useLive ? liveT.score : scClose, dCov = useLive ? liveT.coverage : covClose, dRaw = useLive ? liveT.rawScore : closePt.rawScore, dKey = useLive ? liveT.keyMissing : closePt.keyMissing;
    const yUnv = !!(q && q.yahoo && s.trustYahoo === false);   // Yahoo 報價且使用者未設定為可用
    const qFormal = QG.formal;   // 即時報價可否用於正式判斷（停損確認也用這個）
    const src = useLive ? `盤中即時評分 ${liveT.score}（${q && q.yahoo ? "Yahoo 股市報價" : "即時報價"} ${String((q && q.time) || "").replace(/^(\d\d)(\d\d).*/, "$1:$2")}）` : `收盤評分 ${scClose}（${bars[tc].d}）`;
    const elig = BTm ? BTm.entryEligibility({ score: dScore, entry: SS.entry, coverage: dCov, minCoverage: s.minCoverage, stale, dataState, complete: opts.historyComplete, basis: useLive ? "live" : "close", sourceVerified: useLive ? qFormal : !yUnv, rawScore: dRaw, keyMissing: dKey })
      : { ok: false, scoreOk: false, blocks: ["回測模組未載入"] };
    // 策略假設持倉：近 180 根回放（另以 120 根起點核對是否受起點影響）
    let hyp = null;
    const RB = opts.replayBars ?? 180;   // Worker 端可傳 0 省略（CPU 限制）
    if (BTm && tc > 40 && RB > 0) {
      const replay = back => { const from = Math.max(1, tc - back), SCh = Array(bars.length).fill(null), COVh = Array(bars.length).fill(null);
        for (const p of scoreHistory(ctx, from, tc, tModel === "v4c").points) { const x = tModel === "v4c" ? trendOf(p.i, p) : p; SCh[p.i] = x.score; COVh[p.i] = x.coverage; }
        return BTm.simulate(ctx, null, SCh, { mode: "score", scoreEntry: SS.entry, scoreExitThr: SS.exit, scoreStopATR: SS.stopATR, scoreCross: !!SS.cross, scoreCrossTol: SS.crossTol, COV: COVh, minCoverage: s.minCoverage,
          exits: { target: 0, trailATR: SS.trailATR || 0, maExit: 0, scoreExit: null, structureExit: false, maxHold: 0 }, from, to: tc, noForceClose: true,
          capital: 1e12, lots: 1, riskPct: 0, marginPerLot: 0, mult: mult0, commission: 0, taxRate: 0, slip: 0 }); };
      const r1 = replay(RB), r0 = replay(Math.round(RB * 2 / 3));
      if (!r1.error) {
        const st = r => (r.openPosition ? "long@" + r.openPosition.entryDate : "flat") + "|" + (r.pending ? r.pending.type : "");
        hyp = { state: r1.openPosition ? "long" : "flat", position: r1.openPosition, pending: r1.pending, lastTrade: r1.trades[r1.trades.length - 1] || null, window: [bars[Math.max(1, tc - RB)].d, bars[tc].d],
          startSensitive: !r0.error && st(r0) !== st(r1),
          note: "依與回測相同的規則回放近 " + RB + " 個交易日（收盤訊號、隔日開盤成交、停損、轉倉），只是策略的假設狀態，不代表你已經進場" };
      }
    }
    // 評分負轉正（輔助進場，預設關閉）：收盤策略＝前一交易日收盤 < 0、今天收盤 > 0；盤中＝最後收盤 < 0、盤中即時 > 0（盤中版未經回測驗證）
    const prevCloseSc = tc > 0 ? scoreAtClose(tc - 1) : null, crossRef = useLive ? scClose : prevCloseSc;
    const crossNow = !!SS.cross && !!BTm && BTm.crossTrigger(crossRef, dScore, SS.entry);
    const eligX = crossNow ? BTm.entryEligibility({ score: dScore, entry: -Infinity, coverage: dCov, minCoverage: s.minCoverage, stale, dataState, complete: opts.historyComplete, basis: useLive ? "live" : "close", sourceVerified: useLive ? qFormal : !yUnv, rawScore: dRaw, keyMissing: dKey }) : null;
    // 評分快速回升（提醒）：收盤評分比 N 個交易日前的收盤評分上升 ≥ 門檻，且還沒到進場門檻。只提醒，不改變交易建議或訊號
    const jD = Math.max(1, Math.round(SS.jumpDays || 3)), jR = SS.jumpRise || 50, jFrom = tc - jD >= 0 ? scoreAtClose(tc - jD) : null;
    const jDelta = isNum(scClose) && isNum(jFrom) ? r2(scClose - jFrom) : null;
    const jump = { on: SS.jumpAlert !== false, days: jD, rise: jR, fromDate: tc - jD >= 0 ? bars[tc - jD].d : null, from: isNum(jFrom) ? r2(jFrom) : null, to: isNum(scClose) ? r2(scClose) : null, delta: jDelta,
      hit: SS.jumpAlert !== false && jDelta != null && jDelta >= jR && scClose < SS.entry };
    const sZone = dScore == null ? "unknown" : dScore >= SS.entry ? "entry" : dScore < SS.exit ? "exit" : "middle";
    const sig = { liveProvisional: liveProv, quoteFormal: QG.formal, entry: SS.entry, exit: SS.exit, stopATR: SS.stopATR, trailATR: SS.trailATR || 0, useLive: SS.useLive !== false, cross: !!SS.cross, crossTol: SS.crossTol, crossRef, crossNow, jump, basis: useLive ? "live" : "close", closeDate: bars[tc].d, closeScore: scClose, closeCoverage: covClose,
      liveScore: live ? liveT.score : null, decisionScore: dScore, trendModel: tModel, zone: sZone, eligibility: elig, hypothetical: hyp, atr: r2(ctx.atr[tc]), nextOpen,
      validation: useLive ? "盤中即時評分沒有歷史盤中資料可回測，回測結果不能當成它的驗證" : "與回測相同：收盤評分訊號、" + nextOpen + "成交" };
    const posIn = opts.position && opts.position.side === "long" && isNum(opts.position.avg) ? opts.position : null;
    const posShort = opts.position && opts.position.side === "short" && isNum(opts.position.avg) ? opts.position : null;   // 策略只做多：空單只顯示風險，不當成空手
    /** 停損檢查（v4.2）：只檢查「目前停損」生效之後的價格，不追溯套用到生效前。
     *  sinceMs：停損生效時間（持倉紀錄保存）；沒有 → 歷史觸發無法確認，只看現價。
     *  日 K 只有日盤（08:45～13:45）：生效時間落在某日盤中 → 該日高低點無法判斷先後；夜盤高低點不在日 K 內。合約不同的日子不比較。side：1 多單、-1 空單 */
    const stopCheck = (side, sp, pos) => {
      /* v4.3：依「停損異動紀錄」逐段檢查（每段只檢查自己生效期間的價格），四種狀態：
       *  hit（已確認觸及）／possible（可能觸及）／insufficient（資料不足）／notHit（尚未觸及）
       *  每根 K 涵蓋的時間：全日 K＝前一交易日 15:00～當日 13:45（含夜盤、跨午夜）；日盤 K＝當日 08:45～13:45（夜盤不在資料內 → 資料不足）。
       *  一根 K 只有高低點，無法知道先後順序：停損在這根 K 期間生效或變更 → 只能判為「可能觸及」，不推測。
       *  合約不同的日子不比較；報價未驗證時，現價觸及只算「可能觸及」。觸發不代表成交，也不改動持倉。 */
      if (!isNum(sp)) return null;
      const hitF = (x, p) => (side > 0 ? x <= p : x >= p), pc = pos.contract || null, word = side > 0 ? "最低" : "最高";
      const out = { hit: false, status: "notHit", notes: [] }, flag = (st, note) => {
        const rank = { notHit: 0, insufficient: 1, possible: 2, hit: 3 };
        if (rank[st] > rank[out.status]) out.status = st; if (note && out.notes.length < 6) out.notes.push(note);
      };
      // v4.3.1：現價／今日盤中高低點只有在報價「允許＋已核對＋未過期」且合約與持倉相同時，才能確認觸及
      const qCon = QC.contract || null, conBad = !!(q && pc && qCon && qCon !== pc), qOk = qFormal && !conBad;
      const qWhy = conBad ? `報價合約 ${qCon} 與持倉 ${pc} 不同` : QG.why || "報價未核對";
      if (q && isNum(q.price) && hitF(P, sp)) {
        if (qOk) return { hit: true, status: "hit", why: `現價 ${P} ${side > 0 ? "≤" : "≥"} 停損 ${sp}`, notes: [] };
        flag(conBad ? "insufficient" : "possible", `現價 ${P} ${side > 0 ? "≤" : "≥"} 停損 ${sp}，但${qWhy}，請以券商報價確認`);
      }
      else if (!(q && isNum(q.price)) && hitF(P - (bars[t].adj || 0), sp) && !(pc && bars[t].contract && bars[t].contract !== pc))   // 沒有即時報價：用最後一根正式 K 的收盤價
        return { hit: true, status: "hit", why: `最後收盤價 ${r2(P - (bars[t].adj || 0))} ${side > 0 ? "≤" : "≥"} 停損 ${sp}`, notes: [] };
      const segs = (Array.isArray(pos.stopLog) && pos.stopLog.length ? pos.stopLog : pos.stopSince ? [{ price: sp, since: pos.stopSince, until: null }] : [])
        .map(g => ({ p: g.price, a: Date.parse(g.since), z: g.until ? Date.parse(g.until) : Infinity })).filter(g => isNum(g.p) && isFinite(g.a) && g.z > g.a);
      if (!segs.length) { out.noSince = true; flag("insufficient", "停損沒有保存生效時間：歷史觸發無法確認（只用現價判斷）；請在「我的部位」修改停損並填生效時間"); out.hit = out.status === "possible" ? null : false; return out; }
      const a0 = Math.min(...segs.map(g => g.a)), tp = (d, hm) => Date.parse(`${d}T${hm}:00+08:00`);
      let nightGap = false;
      for (let j = 0; j <= t; j++) {
        const b = bars[j], liveBar = j === t && !!b.partial;
        const ws = liveBar || full ? (j > 0 ? tp(bars[j - 1].d, "15:00") : tp(b.d, "08:45") - 18 * 3600e3) : tp(b.d, "08:45"), we = liveBar ? Infinity : tp(b.d, "13:45");
        if (we <= a0) continue;
        if (!full && !liveBar && j > 0 && tp(bars[j - 1].d, "15:00") < we && tp(b.d, "05:00") > a0) nightGap = true;   // 日盤 K：前一晚夜盤不在資料內
        const on = segs.filter(g => g.a < we && g.z > ws); if (!on.length) continue;
        if (pc && b.contract && b.contract !== pc) { flag("insufficient", `${b.d} 的資料是 ${b.contract} 合約，與持倉 ${pc} 不同，未比較`); continue; }
        if (liveBar && conBad) { flag("insufficient", `今日盤中：${qWhy}，未比較`); continue; }
        if (liveBar && full && b.nightIncluded === false) flag("insufficient", "今日全日 K 缺前一晚夜盤資料：夜盤是否觸及無法確認");
        const x = liveBar ? (side > 0 ? (q && isNum(q.low) ? q.low : null) : (q && isNum(q.high) ? q.high : null)) : (side > 0 ? b.l : b.h) - (b.adj || 0);
        if (!isNum(x)) { flag("insufficient", `${b.d}${liveBar ? "（今日盤中）" : ""} 沒有${word}價`); continue; }
        const tag = `${b.d}${liveBar ? "（今日盤中）" : ""}`, hits = on.filter(g => hitF(x, g.p)); if (!hits.length) continue;
        const whole = hits.find(g => g.a <= ws && g.z >= we);
        if (whole && on.length === 1 && !(liveBar && !qOk)) return { hit: true, status: "hit", why: `${tag} ${word}價 ${r2(x)} 曾越過停損 ${r2(whole.p)}（當時生效的停損；之後可能已反彈）`, notes: out.notes };
        flag("possible", `${tag} ${word}價 ${r2(x)} 越過停損 ${r2(hits[0].p)}，但${liveBar && !qOk ? qWhy : "停損在這根 K 期間生效或變更，K 棒無法判斷先後"}`);
      }
      if (nightGap) flag("insufficient", "目前是日盤 K：夜盤高低點不在資料內，夜盤是否觸及無法確認");
      out.hit = out.status === "possible" ? null : false;   // 相容舊欄位：true＝已確認、null＝可能、false＝未確認觸及
      return out;
    };
    const STOP_LBL = { hit: "已確認觸及", possible: "可能觸及", insufficient: "資料不足", notHit: "尚未觸及" };
    const stopCheckR = (side, sp, pos) => { const r = stopCheck(side, sp, pos); if (r) sig.stopStatus = { status: r.status, label: STOP_LBL[r.status], stop: sp, why: r.why || null, notes: r.notes || [], note: "停損觸發只是提醒，不代表已成交；持倉不會自動變更" }; return r; };
    // 使用者實際多單的停損：以「我的部位」保存的停損為準（使用者確認過的值）；沒有保存時才依進場 ATR 推算並標示
    let pstop = null;
    if (posIn) {
      const eIdx = posIn.date ? bars.findIndex(b => b.d >= posIn.date) : -1;
      let atrE = isNum(posIn.atr) ? posIn.atr : null, atrSrc = atrE != null ? "持倉紀錄保存的 ATR" : null;
      if (atrE == null && eIdx > 0 && isNum(ctx.atr[eIdx - 1])) { atrE = ctx.atr[eIdx - 1]; atrSrc = `依進場日前一交易日（${bars[eIdx - 1].d}）的 ATR 推算`; }
      const calcInit = atrE != null && SS.stopATR > 0 ? posIn.avg - SS.stopATR * atrE : null;
      // 只採用已保存的停損；沒有保存時顯示「未設定」，ATR 推算值只是參考，不當成已生效停損
      const init = isNum(posIn.stopInitial) ? posIn.stopInitial : null, cur = isNum(posIn.stopCurrent) ? posIn.stopCurrent : init;
      let sugg = null;   // 移動停損建議（只收緊；不會自動寫回持倉，要使用者確認採用）
      if (cur != null && SS.trailATR > 0 && eIdx >= 0 && BTm) { sugg = cur; for (let j = eIdx; j <= tc; j++) sugg = BTm.trailStop(sugg, C[j] - (bars[j].adj || 0), ctx.atr[j], SS.trailATR); if (!(sugg > cur)) sugg = null; }
      const rolled = eIdx >= 0 && bars[eIdx].contract && bars[tc].contract && bars[eIdx].contract !== bars[tc].contract;
      pstop = { entryDate: posIn.date || null, contract: posIn.contract || (eIdx >= 0 ? bars[eIdx].contract : null), atrAtEntry: r2(atrE),
        atrSource: isNum(posIn.stopCurrent) || isNum(posIn.stopInitial) ? "持倉紀錄保存的停損" : "未設定：持倉紀錄沒有保存停損" + (calcInit != null ? `（${atrSrc}的參考值 ${r2(calcInit)} 未生效）` : ""),
        initial: r2(init), current: r2(cur), saved: cur != null, since: cur != null ? posIn.stopSince || null : null, suggestedTrail: r2(sugg), trailing: SS.trailATR > 0,
        refEntryATR: cur == null ? r2(calcInit) : null,   // 依進場 ATR 推算的參考停損（未生效）
        refTodayATR: cur == null && SS.stopATR > 0 && isNum(ctx.atr[tc]) ? r2(P - SS.stopATR * ctx.atr[tc]) : null,
        rollWarning: rolled ? `進場時合約 ${bars[eIdx].contract} 與目前近月 ${bars[tc].contract} 不同：若已轉倉，請更新持倉的合約與均價` : (posIn.contract && bars[tc].contract && posIn.contract !== bars[tc].contract ? `持倉合約 ${posIn.contract} 不是目前近月 ${bars[tc].contract}` : null) };
    }
    sig.actualStop = pstop;
    // v4.3.1：實際持倉的成本風險與權益回吐（以已保存停損、目前價格計算；只顯示，不設新的阻擋門檻）
    { const pp = posIn || posShort, sp = pp ? (posIn ? pstop && pstop.current : isNum(posShort.stopCurrent) ? posShort.stopCurrent : posShort.stopInitial) : null, CS0 = s.costs || DEFAULTS.costs;
      sig.positionRisk = pp && isNum(sp) && BTm ? BTm.positionRisk({ side: posIn ? 1 : -1, lots: pp.lots, avg: pp.avg, stop: sp, mark: P, mult: mult0, slip: CS0.slipPts, commission: CS0.commission, taxRate: CS0.taxRate }) : null; }
    const unreliable = stale || dataState === "unknown";
    const lastValid = `最後有效評價：收盤評分 ${scClose}（${bars[tc].d}）`;
    if (posShort) {
      // 空單：本策略只做多，不提供空單的回補或加碼建議；只揭露停損與損益（停損用「我的部位」保存的值）
      const sp = isNum(posShort.stopCurrent) ? posShort.stopCurrent : isNum(posShort.stopInitial) ? posShort.stopInitial : null, conds = [];
      if (sp == null) conds.push({ key: "noStop", label: "沒有停損", why: "空單沒有保存停損" });
      else if (unreliable) { conds.push({ key: "stopUnknown", label: "無法確認是否觸及停損", why: `已保存停損 ${sp}；資料過期或狀態未知` }); sig.stopStatus = { status: "insufficient", label: "資料不足", stop: sp, notes: ["資料過期或狀態未知"] }; }
      else { const sc = stopCheckR(-1, sp, posShort); if (sc && sc.hit) conds.push({ key: "stopHit", label: "空單觸及停損", why: sc.why });
        else if (sc && sc.noSince) conds.push({ key: "stopHistUnknown", label: "歷史觸發無法確認", why: sc.notes.join("；") });
        else if (sc && sc.hit === null) conds.push({ key: "stopUnknown", label: "無法確認是否觸及停損", why: sc.notes.join("；") }); }
      const pnl = r2(posShort.avg - P);
      sig.actualStop = { side: "short", current: sp, saved: sp != null, since: sp != null ? posShort.stopSince || null : null };
      advice = { action: "short", label: conds.some(c => c.key === "stopHit") ? "空單觸及停損（策略不支援空單，請自行判斷）" : "持有空單：目前策略只支援多單",
        tone: conds.some(c => c.key === "stopHit") ? -1 : 0, conditions: conds, unsupported: true,
        why: `評分門檻與綜合決策都只產生多單建議，不提供空單的回補、減碼或加碼訊號，也不會把空單視為空手。空單損益 ${pnl > 0 ? "+" : ""}${pnl} 點；停損 ${sp == null ? "未設定" : sp}。目前趨勢評分 ${dScore ?? "—"} 僅供參考` };
    } else if (posIn) {
      // 持倉時：各項條件分開列出，不自行決定優先順序（規則待使用者確認）
      const sp = pstop.current, conds = [];
      if (sp != null) { if (unreliable) { conds.push({ key: "stopUnknown", label: "無法確認是否觸及停損", why: `已保存停損 ${sp}；資料過期或狀態未知，請以券商報價確認` }); sig.stopStatus = { status: "insufficient", label: "資料不足", stop: sp, notes: ["資料過期或狀態未知"] }; }
        else { const sc = stopCheckR(1, sp, posIn); if (sc && sc.hit) conds.push({ key: "stopHit", label: "觸及停損", why: sc.why });
          else if (sc && sc.noSince) conds.push({ key: "stopHistUnknown", label: "歷史觸發無法確認", why: sc.notes.join("；") });
          else if (sc && sc.hit === null) conds.push({ key: "stopUnknown", label: "無法確認是否觸及停損", why: sc.notes.join("；") }); } }
      else conds.push({ key: "noStop", label: "停損未設定", why: pstop.atrSource });
      if (!unreliable && (dScore == null || (isNum(dCov) && dCov < s.minCoverage) || (dKey && dKey.length)))
        conds.push({ key: "scoreUnknown", label: "無法確認", why: dScore == null ? "評分無法計算" : isNum(dCov) && dCov < s.minCoverage ? `評分覆蓋率 ${dCov}% 不足 ${s.minCoverage}%，無法確認出場條件` : `重要因子缺資料：${dKey.join("、")}` });
      // 負轉正進場的持倉：收盤評分回到出場門檻以上之前，出場線＝進場評分 − 容忍；之後改回一般規則（與回測相同）
      let crossPos = null;
      if (posIn.entryRule === "cross") {
        const eIdx2 = posIn.date ? bars.findIndex(b => b.d >= posIn.date) : -1;
        if (!isNum(posIn.entryScore)) crossPos = { missing: true };
        else { let reached = posIn.entryScore >= SS.exit, known = eIdx2 >= 0;
          if (known) for (let j = eIdx2; j <= tc && !reached; j++) { const v = tModel === "v3" && SC[j] != null ? SC[j] : scoreAtClose(j); if (isNum(v) && v >= SS.exit) reached = true; }
          crossPos = { reached, known, line: r2(posIn.entryScore - (SS.crossTol ?? 20)) }; }
        sig.crossPosition = crossPos;
      }
      if (crossPos && crossPos.missing) conds.push({ key: "crossInfo", label: "負轉正持倉缺進場評分", why: "沒有保存進場當時的評分，改用一般出場規則；請到「我的部位」修改補上" });
      if (crossPos && !crossPos.missing && !crossPos.reached) {
        if (!unreliable && dScore != null && dScore < crossPos.line) conds.push({ key: "exitSignal", label: "出場訊號", why: `負轉正進場：${src} 跌破出場線 ${crossPos.line}（進場評分 ${posIn.entryScore} − ${SS.crossTol ?? 20}）${useLive ? "（盤中評價，未經回測驗證）" : ""}` });
        if (!crossPos.known) conds.push({ key: "crossInfo", label: "無法確認是否已回到出場門檻", why: posIn.date ? `進場日 ${posIn.date} 之後還沒有收盤評分，暫用負轉正出場線` : "缺少進場日期，暫用負轉正出場線；請補上進場時間" });
      } else if (!unreliable && dScore != null && dScore < SS.exit) conds.push({ key: "exitSignal", label: "出場訊號", why: `${src} 低於出場門檻 ${SS.exit}${useLive ? "（盤中評價，未經回測驗證）" : ""}` });
      else if (!unreliable && dScore != null && dScore < SS.entry) conds.push({ key: "weakening", label: "留意轉弱", why: `${src} 低於進場門檻 ${SS.entry}，但還沒跌破出場門檻 ${SS.exit}` });
      const prevSc = prevCloseSc;
      if (!unreliable && isNum(prevSc) && isNum(scClose) && scClose - prevSc <= -20) conds.push({ key: "drop", label: "留意轉弱", why: `收盤評分一天下降 ${r2(prevSc - scClose)} 分（${prevSc} → ${scClose}）` });
      const pnl = r2(P - posIn.avg), dist = sp != null ? r2(P - sp) : null;
      const info = `損益 ${pnl > 0 ? "+" : ""}${pnl} 點；距停損 ${dist == null ? "—" : dist + " 點"}`;
      if (unreliable) advice = { action: "stale", label: "資料過期或狀態未知：不提供即時結論", tone: 0, why: `${lastValid}。${info}（以最後價格計算）`, conditions: conds };
      else if (!conds.length) advice = { action: "hold", label: `續抱：${src}`, tone: 1, why: `沒有觸發任何警示；${info}`, conditions: conds };
      else if (conds.every(c => c.key === "crossInfo")) advice = { action: "hold", label: `續抱：${src}`, tone: 1, why: conds.map(c => `【${c.label}】${c.why}`).join("；") + `；${info}`, conditions: conds };
      else advice = { action: conds.some(c => c.key === "stopHit" || c.key === "exitSignal") ? "exit" : "watch", label: conds.length === 1 ? conds[0].label : `${conds.length} 項條件觸發：${[...new Set(conds.map(c => c.label))].join("、")}`,
        tone: conds.some(c => c.key === "stopHit") ? -1 : -0.5, why: conds.map(c => `【${c.label}】${c.why}`).join("；") + `。${info}。各項條件分開列出，處理順序請自行判斷`, conditions: conds };
    } else if (unreliable) {
      advice = { action: "stale", label: "資料過期或狀態未知：不提供買賣結論", tone: 0, why: `${lastValid}。${elig.blocks.join("、")}` };
    } else if (elig.ok) {
      const ref = SS.stopATR > 0 && isNum(ctx.atr[tc]) ? r2(P - SS.stopATR * ctx.atr[tc]) : null;
      advice = { action: "long", label: `可考慮買進：${src} ≥ ${SS.entry}`, tone: 1,
        why: `${useLive ? "盤中評價（未經回測驗證）" : "依收盤評價，回測規則是" + nextOpen + "成交"}；參考停損 ${ref == null ? "不設" : `≈ ${ref}（成交價 − ${SS.stopATR}×ATR，ATR ${r2(ctx.atr[tc])}）`}。實際買進後請到「我的部位」填入成交資料，才會建立持倉` };
    } else if (crossNow && eligX.ok) {
      const ref = SS.stopATR > 0 && isNum(ctx.atr[tc]) ? r2(P - SS.stopATR * ctx.atr[tc]) : null;
      advice = { action: "long", rule: "cross", label: `可考慮買進（負轉正）：${src}，前一收盤評分 ${crossRef}`, tone: 0.75,
        why: `輔助規則，證據有限、尚未確認有效。${useLive ? "盤中評價（未經回測驗證）" : "依收盤評價，回測規則是" + nextOpen + "成交"}；出場：收盤評分回到 ${SS.exit} 以上之前，跌破 ${r2(dScore - (SS.crossTol ?? 20))}（進場評分 − ${SS.crossTol ?? 20}）出場，之後改回低於 ${SS.exit} 出場；參考停損 ${ref == null ? "不設" : `≈ ${ref}（成交價 − ${SS.stopATR}×ATR）`}。實際買進後請到「我的部位」填入成交資料，進場依據選「評分負轉正」並填入進場評分` };
    } else if (crossNow) {
      advice = { action: "wait", rule: "cross", label: `等待確認：評分負轉正（${crossRef} → ${dScore}），但資料條件不足`, tone: 0.5, why: "原因：" + eligX.blocks.join("、") };
    } else if (elig.scoreOk) {
      advice = { action: "wait", label: `等待確認：評分 ${dScore} 已達進場門檻，但資料條件不足`, tone: 0.5, why: "原因：" + elig.blocks.join("、") };
    } else if (useLive && isNum(scClose) && scClose < SS.entry && isNum(liveT.score) && liveT.score >= SS.entry) {
      advice = { action: "wait", label: `等待確認：盤中評分 ${liveT.score} 達標，收盤評分 ${scClose} 還沒達標`, tone: 0.5, why: "盤中評價會隨價格跳動；收盤確認後再判斷" };
    } else {
      advice = { action: "wait", label: `觀望：${src}`, tone: sZone === "middle" ? 0.5 : dScore != null && dScore <= -20 ? -0.5 : 0, why: dScore == null ? "沒有可用的評分" : `還差 ${r2(SS.entry - dScore)} 分到進場門檻 ${SS.entry}${elig.blocks.length ? "；另外：" + elig.blocks.join("、") : ""}` };
    }
    if (useLive) advice.live = `盤中即時評分會隨價格跳動，可能來回穿越門檻；最後收盤評分 ${scClose}。盤中策略沒有歷史盤中資料可回測，回測結果不能當成它的驗證。`;
    else if (liveProv) advice.live = `盤中評分 ${liveProv.score} 只是暫時評價（${liveProv.why}）；正式判斷沿用收盤評分 ${scClose}。`;
    else if (SS.useLive !== false && !live) advice.live = "目前沒有即時報價（非交易時段或即時行情抓不到），以最後收盤評分判斷。";
    // 資料品質：分別揭露，不能只看覆蓋率
    { const F = FA.F, keys = Object.keys(F), on = keys.filter(k => s.enabled[k] !== false), miss = on.filter(k => F[k].score == null), prov = on.filter(k => F[k].provisional);
      const wMiss = miss.reduce((a, k) => a + (s.weights[k] || 0), 0), wOn = on.reduce((a, k) => a + (s.weights[k] || 0), 0);
      result.quality = { coverage, coverageMeaning: "有資料的因子權重佔啟用權重的比例；只代表數值是否齊全，不代表資料新鮮或可信",
        freshness: stale ? "stale" : dataState, historyComplete: opts.historyComplete ?? null, quoteSource: q ? (q.yahoo ? (yUnv ? "Yahoo 股市（未驗證）" : "Yahoo 股市（設定為可用）") : q.fallback ? "期交所每日收盤（非即時）" : "期交所即時行情") : "無報價",
        sourceVerified: !yUnv, sourceAllowed: !yUnv, quoteCheck: QC, quoteGate: QG, liveProvisional: liveProv,
        dataKinds: { daily: bars[t].partial ? "盤中暫時（未收盤）" : "正式（已收盤）", weekly: FA.F.weekly && FA.F.weekly.provisional ? "本週未完成" : "已完成週", calendar: "推估（週一至週五，未含國定假日與颱風休市）" }, missingFactors: miss.map(k => ({ key: k, weight: s.weights[k] })), provisionalFactors: prov,
        renormalization: miss.length ? `缺少 ${miss.join("、")}（權重 ${wMiss}／${wOn}）：其餘因子的權重被放大 ${r2(wOn / Math.max(1, wOn - wMiss))} 倍重新正規化，分數比較容易走極端` : null,
        csvIssues: opts.csvIssues || null }; }
    // 評價解釋：各因子貢獻、與上一個收盤評價（同參數、同資料基準）比較、盤中與收盤差異、支持與風險
    { const contrib = fa => { const on = fa.factors.filter(f => f.enabled), den = on.filter(f => f.available).reduce((a, f) => a + f.weight, 0);
        return Object.fromEntries(on.map(f => [f.key, { score: f.available ? f.score : null, weight: f.weight, effWeight: f.available && den ? r2(100 * f.weight / den) : 0, points: f.available && den ? r2(100 * f.score * f.weight / den) : null }])); };
      const cur = contrib(FA), close = factorsAt(ctx, tc, { tc }), prevClose = tc > 0 ? factorsAt(ctx, tc - 1, { tc: tc - 1 }) : null;
      const cClose = contrib(close), cPrev = prevClose ? contrib(prevClose) : null;
      const diff = (a, b) => Object.keys(a).map(k => ({ key: k, name: FNAME[k], from: b && b[k] ? b[k].points : null, to: a[k].points, fromScore: b && b[k] ? b[k].score : null, toScore: a[k].score,
        delta: a[k].points != null && b && b[k] && b[k].points != null ? r2(a[k].points - b[k].points) : null })).filter(x => x.delta == null ? x.from !== x.to : Math.abs(x.delta) >= 0.5).sort((x, y) => Math.abs(y.delta ?? 99) - Math.abs(x.delta ?? 99));
      const live2 = !!bars[t].partial;
      result.explain = { factors: cur, closeDate: bars[tc].d, prevDate: tc > 0 ? bars[tc - 1].d : null, paramsVersion: result.meta.paramsVersion,
        vsPrevClose: prevClose ? { from: prevClose.score, to: close.score, changes: diff(cClose, cPrev), renormalized: prevClose.coverage !== close.coverage } : null,
        liveVsClose: live2 ? { close: close.score, live: score, changes: diff(cur, cClose) } : null,
        supports: FA.factors.filter(f => f.enabled && f.available && f.score > 0).map(f => ({ name: f.name, points: cur[f.key].points, reason: f.reason })).sort((a, b) => b.points - a.points),
        against: FA.factors.filter(f => f.enabled && f.available && f.score < 0).map(f => ({ name: f.name, points: cur[f.key].points, reason: f.reason })).sort((a, b) => a.points - b.points),
        risks: [...(risk.hot ? [`MA20 乖離在 ${s.pctDays} 日的 ${r2(risk.bias20Pct)} 百分位（過熱；目前不影響評分策略，只提醒）`] : []), ...(risk.cold ? ["MA20 乖離超跌"] : []),
          ...(stale ? ["資料過期"] : []), ...(dataState === "unknown" ? ["資料狀態未知（可能休市或資料中斷）"] : []), ...(FA.factors.some(f => f.enabled && f.provisional) ? ["含暫時因子（未收盤 K 或未收完的週 K）"] : []),
          ...(coverage < 100 ? [`覆蓋率 ${r2(coverage)}%：缺資料的因子不計分，其餘權重被放大`] : []), ...(q && q.yahoo ? [yUnv ? "即時價來自 Yahoo 股市（未驗證，不產生正式進場訊號）" : "即時價來自 Yahoo 股市（小台／微台以大台價格代替）"] : [])],
        note: "分數是規則加權結果，不代表上漲機率。貢獻點數＝因子分數 × 權重 ÷ 有資料的權重合計 × 100；八項貢獻相加＝總分。" }; }
    result.scoreStrategy = sig; result.meta.strategyVersion = strategyVersion(s);
    advice.provisional = result.provisional;
    result.long = L; result.short = S; result.advice = advice;

    // 12. 持倉管理（不套用空手進場訊號）
    const pos = opts.position;
    if (pos && (pos.side === "long" || pos.side === "short") && isNum(pos.avg)) {
      const side = pos.side === "long" ? 1 : -1, A = ATR || 0, lots = Math.max(1, pos.lots || 1);
      const lvl = levelsAt(tc, C[tc]), structStop = side > 0 ? (lvl.S ? lvl.S.p - A * s.atr.stopMult : null) : (lvl.R ? lvl.R.p + A * s.atr.stopMult : null);
      const pnlPts = (P - pos.avg) * side, trail = side > 0 ? Math.max(structStop ?? -Infinity, P - s.atr.trailATR * A) : Math.min(structStop ?? Infinity, P + s.atr.trailATR * A);
      const against = side > 0 ? score != null && score <= T.bear : score != null && score >= T.bull;
      const strongAgainst = side > 0 ? score != null && score <= T.strongBear : score != null && score >= T.strongBull;
      let action, why;
      if (structStop != null && (P - structStop) * side <= 0) { action = "停損"; why = `現價已觸及結構停損 ${r2(structStop)}`; }
      else if (strongAgainst) { action = "停損"; why = `趨勢已轉為${side > 0 ? "強勢空頭" : "強勢多頭"}`; }
      else if (against || (side > 0 ? risk.hot : risk.cold)) { action = "轉弱警示"; why = against ? "多空評分已轉向不利方向" : (side > 0 ? "MA20 乖離過熱" : "MA20 乖離超跌"); }
      else if (A && pnlPts >= s.atr.trailATR * A) { action = "移動停利"; why = `獲利 ${r2(pnlPts)} 點已超過 ${s.atr.trailATR}×ATR，停利上移至 ${r2(trail)}`; }
      else { action = "持有"; why = structStop != null ? `守住結構停損 ${r2(structStop)} 前續抱` : "尚無已確認的結構停損，請自行設定"; }
      if (side > 0) {   // 多單：與上方建議同一套條件（只讀，不改動持倉紀錄）
        action = advice.action === "hold" ? "續抱" : advice.action === "stale" ? "資料過期" : advice.label; why = advice.why;
        result.position = { side: pos.side, avg: pos.avg, lots, pnlPts: r2(pnlPts), action, why, conditions: advice.conditions || [], stop: pstop, structStop: r2(structStop), trailStop: null, rule: "評分策略" };
      } else   // 空單：與主要建議相同（策略不支援空單，不再另外產生減碼／停利建議，避免與主要建議矛盾）；結構停損只供參考
      result.position = { side: pos.side, avg: pos.avg, lots, pnlPts: r2(pnlPts), action: advice.label, why: advice.why, conditions: advice.conditions || [], unsupported: true, stop: sig.actualStop, trailStop: null };
    }

    // 12b. v4.0 四維度評價（實驗性；與 v3 評分並存，不改動 v3 的建議與持倉紀錄）
    const V4m = typeof Eval4 !== "undefined" ? Eval4 : (typeof require === "function" ? (() => { try { return require("./eval4.js"); } catch (e) { return null; } })() : null);
    if (V4m) try {
      const c4 = V4m.cfgOf(s), model = c4.trendModel, ib = useLive ? t : tc, days = Math.max(60, opts.v4Days || 120);
      const H4 = scoreHistory(ctx, Math.max(0, tc - days + 1), tc, model === "v4c").points;
      const TS = Array(bars.length).fill(null), FSd = {};
      for (const p of H4) { TS[p.i] = model === "v4c" ? V4m.trendAt(ctx, p.i, p.F, "v4c", s).score : p.score; FSd[p.i] = p.F; }
      const tNow = liveT;   // 與評分門檻決策共用同一個模型的分數
      if (t !== tc || useLive) TS[t] = tNow.score;
      const tD = ib === t && t !== tc ? tNow : closePt;
      const REG = V4m.regimeSeries(ctx, TS, Math.max(0, tc - days + 1), ib, s), reg = REG[ib], life = V4m.lifecycle(TS, ib, s);
      const Q4 = V4m.quality(ctx, ib, TS, 1, s, { P, F: ib === t ? FA.F : closePt.F, zones: result.levels && result.levels.zones && result.levels.zones.available ? result.levels.zones : undefined });
      const covs = H4.slice(-20).map(p => p.coverage).filter(isNum).sort((a, b) => a - b), covMed = covs.length ? covs[covs.length >> 1] : null;
      const blocks4 = [...(elig ? elig.blocks : [])];
      if (tD.keyMissing && tD.keyMissing.length && !blocks4.some(b => /重要因子/.test(b))) blocks4.push("重要因子缺資料：" + tD.keyMissing.join("、"));
      const flat = V4m.decideFlat({ ts: tD.score, quality: Q4, regime: reg, life, blocks: blocks4 }, s);
      const lastRoll = (() => { for (let j = tc; j > Math.max(0, tc - 10); j--) if (bars[j].contract && bars[j - 1] && bars[j - 1].contract && bars[j].contract !== bars[j - 1].contract) return tc - j + 1; return null; })();
      const relia = V4m.reliability({ complete: opts.historyComplete, stale, dataState, coverage: tD.coverage, minCoverage: s.minCoverage, keyMissing: tD.keyMissing, partial: !!bars[t].partial,
        weekPartial: !!FA.F.weekly.provisional, rollDays: lastRoll, sourceVerified: !yUnv, quoteSource: result.quality ? result.quality.quoteSource : null });
      const maxLoss = s.risk && isNum(s.risk.maxLossNT) && s.risk.maxLossNT > 0 ? s.risk.maxLossNT : null;
      const CS = s.costs || DEFAULTS.costs, perLot = BTm && isNum(Q4.stop) ? BTm.perLotRisk({ entry: P, stop: Q4.stop, mult: mult0, slip: CS.slipPts, commission: CS.commission, taxRate: CS.taxRate }) : null,
        allowLots = BTm ? BTm.lotsByLoss(maxLoss, perLot) : null;
      const mrisk = V4m.marketRisk(ctx, tc, Q4, s, { posRisk: allowLots != null ? `最大虧損 ${maxLoss} 元 → 可操作 ${allowLots} 口` : undefined, posRiskLvl: allowLots != null ? (allowLots < 1 ? 2 : 0) : undefined });
      let hold = null, re = null;
      if (posIn) {
        const cs = advice.conditions || [], lsl = result.levels.lastSwingLow;
        hold = V4m.decideHold({ ts: tD.score, regime: reg, life, quality: Q4, stopHit: cs.some(x => x.key === "stopHit"), exitSignal: cs.some(x => x.key === "exitSignal"), exitWhy: (cs.find(x => x.key === "exitSignal") || {}).why,
          structureFail: lsl && C[tc] < lsl.price ? `收盤跌破前低 ${r2(lsl.price)}（結構失效）` : null, unreliable: stale || dataState === "unknown",
          uncertain: cs.some(x => x.key === "stopUnknown" || x.key === "scoreUnknown"), uncertainWhy: (cs.find(x => x.key === "stopUnknown" || x.key === "scoreUnknown") || {}).why }, s);
      } else if (opts.lastExit && isNum(opts.lastExit.level)) { const k = bars.findIndex(b => b.d >= opts.lastExit.date);   // 成交價是實際價位，換成連續序列的調整後價位再比較
        if (k >= 0 && k <= tc && tc - k <= 40) { re = V4m.reentry(ctx, tc, TS, { idx: k, level: opts.lastExit.level + (bars[k].adj || 0) }, Q4, s); if (re) re.levelRaw = opts.lastExit.level; } }
      result.v4 = { experimental: true, trendModel: model, decisionModel: c4.decisionModel, basis: ib === t && t !== tc ? "live" : "close", date: bars[ib].d,
        trend: { score: tD.score, rawScore: tD.rawScore, coverage: tD.coverage, keyMissing: tD.keyMissing || [], missing: model === "v3" ? (ib === t ? FA.missing : null) : (tD.parts || []).filter(x => !isNum(x.score)).map(x => x.key),
          comparable: covMed == null || Math.abs((tD.coverage ?? 0) - covMed) <= 10, coverageMedian20: covMed, label: tD.score == null ? "N/A" : tD.score >= 60 ? "強勢多頭" : tD.score >= 20 ? "偏多" : tD.score > -20 ? "中性" : tD.score > -60 ? "偏空" : "強勢空頭",
          close: { score: scClose }, parts: tD.parts || null },
        regime: reg, life, quality: Q4, reliability: relia, risk: mrisk, reentry: re,
        decision: posShort ? { signal: "空單持倉", reasons: ["策略只支援多單，不提供空單出場或新倉建議"], holding: true, side: "short", unsupported: true, formal: false }
          : posIn ? { ...hold, holding: true, side: "long" } : { ...flat, holding: false, side: null },
        volume: V4m.volumePatterns(ctx, tc), lots: { maxLossNT: maxLoss, perLotNT: perLot == null ? null : Math.round(perLot), allowed: allowLots },
        stops: { technical: Q4.stop, atr: Q4.atrStop, structure: Q4.structureFail }, scenarios: V4m.scenarios(ctx, ib, TS, s, { P, live: ib === t && !!bars[t].partial, dataBlocks: elig ? elig.blocks : [], zones: result.levels && result.levels.zones && result.levels.zones.available ? result.levels.zones : undefined }), history: H4.slice(-60).map(p => ({ d: p.d, ts: TS[p.i], reg: REG[p.i] ? REG[p.i].state : null })) };
    } catch (e) { result.v4 = { error: String(e && e.message || e) }; }

    // 12c. 共用交易計畫（v4.1）：總覽、交易規劃與建議理由都引用這一份；單筆最大虧損不足 1 口時擋下正式買進
    {
      const v4 = result.v4 || {}, dm = (V4e ? V4e.cfgOf(s).decisionModel : "v3") === "v4" && v4.decision ? "v4" : "v3", Q4 = v4.quality || {}, CS = s.costs || DEFAULTS.costs;
      const RP = (px, role) => (BTm && isNum(px) ? BTm.roundPx(px, 1, role) : px);   // v4.3：取到跳動單位，多單往下（保守）
      const atrStop = SS.stopATR > 0 && isNum(ctx.atr[tc]) ? RP(P - SS.stopATR * ctx.atr[tc], "stop") : null, lsl = result.levels.lastSwingLow;
      const alts = [{ key: "atr", name: `ATR 停損（現價 − ${SS.stopATR}×ATR）`, price: atrStop }, { key: "tech", name: "技術停損（有效支撐 − 緩衝）", price: isNum(Q4.stop) ? Q4.stop : null },
        { key: "struct", name: "結構失效（收盤跌破前低）", price: lsl ? RP(lsl.price - (bars[tc].adj || 0), "stop") : null }];
      const side = posShort ? "short" : posIn ? "long" : "flat";
      // 持倉時：主要停損一律是「已保存停損」（出場判斷用的同一個值）；新計算的值只列為調整建議，人工採用才更新
      const saved = side === "flat" ? null : (sig.actualStop || {}), chosenKey = side !== "flat" ? "saved" : dm === "v4" ? "tech" : "atr";
      const stop = side !== "flat" ? { key: "saved", name: "已保存停損", price: isNum(saved.current) ? saved.current : null } : alts.find(a => a.key === chosenKey);
      // 目標價：評分門檻用 K 線圖同一套「有效壓力區」（下緣）；綜合決策沿用它自己的技術目標（第 2 步再評估是否統一）
      const vRes = ZV && dm === "v3" ? [...ZV.resistances, ...(ZV.current ? [ZV.current] : [])].filter(zValid).map(z => r2(z.lo - (bars[tc].adj || 0))).filter(x => x > P).sort((a, b) => a - b)[0] : undefined;
      const target = RP(dm === "v3" && ZV ? (vRes ?? null) : isNum(Q4.target) && Q4.rrMethod === "target" ? Q4.target : null, "target");
      const rr = side === "flat" && isNum(stop.price) && target != null && P > stop.price ? r2((target - P) / (P - stop.price)) : null;
      const rrNet = rr == null || !BTm ? null : BTm.netRR({ side: 1, entry: P, stop: stop.price, target, mult: mult0, slip: CS.slipPts, commission: CS.commission, taxRate: CS.taxRate });
      const perLot = BTm && side === "flat" && isNum(stop.price) ? BTm.perLotRisk({ entry: P, stop: stop.price, mult: mult0, slip: CS.slipPts, commission: CS.commission, taxRate: CS.taxRate }) : null;
      const budget = s.risk && isNum(s.risk.maxLossNT) && s.risk.maxLossNT > 0 ? s.risk.maxLossNT : null, allowed = BTm ? BTm.lotsByLoss(budget, perLot) : null;
      // 本次建議的訊號（依選定的決策模型）
      const V3SIG = { long: "買進", hold: "持有", watch: "持有（留意）", exit: "出場", stale: "觀望", wait: "觀望", short: "空單持倉" };
      let signal, reasons;
      if (dm === "v4") { signal = v4.decision.signal; reasons = (v4.decision.reasons || []).slice(0, 3); }
      else { signal = V3SIG[advice.action] || "觀望"; if (advice.action === "wait" && /^等待確認/.test(advice.label)) signal = "等待確認";
        if (side === "long") {   // 持倉：不確定時不說「持有」；轉弱只警示
          const ks = (advice.conditions || []).map(c => c.key);
          if (advice.action === "stale") signal = "無法確認";
          else if (advice.action === "watch") signal = ks.some(k => k === "stopUnknown" || k === "scoreUnknown") ? "無法確認" : ks.some(k => k === "weakening" || k === "drop") ? "轉弱警示" : "持有（留意）";
        }
        reasons = (advice.conditions && advice.conditions.length ? advice.conditions.map(c => c.label) : String(advice.why || "").split(/[；。]/).filter(Boolean)).slice(0, 3); }
      const blocks = [], pending = [];
      if (signal === "買進") {
        if (budget != null && !isNum(stop.price)) blocks.push(`沒有可用的停損（${stop.name.replace(/（.*/, "")}），無法依單筆最大虧損計算口數`);
        else if (budget != null && allowed < 1) blocks.push(`單筆最大虧損 ${budget} 元不足以交易 1 口（每口預估 ${Math.round(perLot)} 元）`);
      }
      if (budget == null) pending.push("未設定單筆最大虧損：尚未做資金風險檢查");
      if (useLive) pending.push("盤中暫時訊號：收盤後才確認，日線回測績效不能直接套用");
      if (perLot != null) pending.push("預估停損損失不是保證的最大虧損：跳空或成交偏差可能更大");
      const blocked = blocks.length > 0, finalSignal = blocked ? "觀望" : signal;
      if (blocked) {   // 兩種決策模型都套用同一個資金風險阻擋
        reasons = [blocks[0], ...reasons.filter(x => !/買進/.test(x))].slice(0, 3);
        if (dm === "v3" && advice.action === "long") advice = { ...advice, action: "wait", originalAction: "long", label: "不足以交易 1 口：不給正式買進", tone: 0.5, why: blocks.join("；") + "。" + advice.why };
        if (v4.decision && v4.decision.signal === "買進") v4.decision = { ...v4.decision, signal: "觀望", formal: false, reasons: [blocks[0], ...(v4.decision.reasons || [])].slice(0, 3), blockedBy: blocks };
      }
      result.plan = { models: { trend: tModel, decision: dm }, basis: useLive ? "live" : "close", dataTime: useLive && q ? `${String(q.date).replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3")} ${String(q.time || "").padStart(6, "0").replace(/(\d\d)(\d\d).*/, "$1:$2")}` : bars[tc].d,
        position: side, signal: finalSignal, rawSignal: signal, formal: finalSignal === "買進" && (dm === "v3" || v4.decision.formal !== false), reasons,
        entryRef: side === "flat" ? r2(P) : null,
        stop: side === "flat" ? { method: chosenKey, name: stop.name, price: stop.price, role: "新倉參考停損", alternatives: alts.map(a => ({ ...a, chosen: a.key === chosenKey })) }
          : { method: "saved", name: "已保存停損", price: stop.price, role: "已保存停損", since: saved.since || null, sinceKnown: !!saved.since, alternatives: [] },
        stopAdjust: side === "long" && pstop ? (pstop.suggestedTrail != null ? { price: pstop.suggestedTrail, why: `移動停損建議（${SS.trailATR}×ATR，只收緊）；按「採用建議停損」才會更新` }
          : stop.price == null && pstop.refTodayATR != null ? { price: pstop.refTodayATR, why: `參考：現價 − ${SS.stopATR}×ATR（未生效；請到「我的部位」設定停損）` } : null) : null,
        target, targetNote: dm === "v3" && ZV ? (target == null ? "上方沒有有效壓力區：不設目標價" : "最近的有效壓力區下緣") : target == null ? (Q4.rrMethod === "trail" ? "上方沒有有效壓力：不設目標價（移動停利）" : "沒有有效目標價") : "最近的有效壓力",
        rr, rrNet, rrMethod: rr == null ? null : "淨風報比＝（目標 − 參考進場價）×每點價值 − 來回成本，除以（停損損失＋來回成本）", rrGate: dm === "v4", rrMin: s.rr.min,
        targetSource: target != null ? "level" : "trend", stopSource: side !== "flat" ? "saved" : chosenKey === "tech" ? (isNum(stop.price) ? "level" : null) : chosenKey,
        rrNote: dm === "v4" ? `綜合決策要求淨風報比 ≥ ${s.rr.min}（上方沒有壓力時改看停損距離 ≤ 3×ATR）` : "評分門檻策略不以風報比作為進場條件，這裡只供參考",
        perLotNT: perLot == null ? null : Math.round(perLot), costs: { ...CS, mult: mult0 }, budgetNT: budget, allowedLots: allowed,
        lotsText: budget == null ? "未設定" : perLot == null ? "無法計算（沒有停損）" : `${allowed} 口`, blocks, pending,
        noAutoFill: "建議不會自動新增或修改持倉；實際成交請到「我的部位」手動確認" };
      result.advice = advice;
    }

    // 13. 圖表用序列（最後 120 根）
    const from = Math.max(0, t - 119);
    result.series = { dates: bars.slice(from).map(b => b.d), close: C.slice(from), partialLast: !!bars[t].partial,
      open: bars.slice(from).map(b => r2(b.o)), high: bars.slice(from).map(b => r2(b.h)), low: bars.slice(from).map(b => r2(b.l)), vol: bars.slice(from).map(b => (isNum(b.v) ? b.v : null)), adj: bars.slice(from).map(b => b.adj || 0),
      ma: Object.fromEntries(DED_MAS.map(n => [n, mas[n].slice(from).map(r2)])), upper: bu.slice(from).map(r2), lower: bl.slice(from).map(r2),
      dif: dif.slice(from).map(r2), signal: dea.slice(from).map(r2), hist: osc.slice(from).map(r2), macdOk };
    result.price = P;
    return result;
  }
  /** Score ≥ 強多 → 強勢多頭；≥ 偏多 → 初步偏多；≤ 強空 → 強勢空頭；≤ 偏空 → 初步偏空；其餘多空未明。 */
  function classify(score, T) {
    if (score == null) return { label: "資料不足", dir: 0 };
    if (score >= T.strongBull) return { label: "強勢多頭", dir: 2 };
    if (score >= T.bull) return { label: "初步偏多", dir: 1 };
    if (score <= T.strongBear) return { label: "強勢空頭", dir: -2 };
    if (score <= T.bear) return { label: "初步偏空", dir: -1 };
    return { label: "多空未明", dir: 0 };
  }
  function rrRatio(risk, reward) { return risk > 0 && reward > 0 ? Math.round(reward / risk * 100) / 100 : null; }

  return { liveScore, isLunarNewYearGap, attachSpotAmount, parseFmtqikAmount, parseFmtqikIndex, parseTwseIndexOHLC, gapCheck, barsHash, parseYahooFut, quoteSessionOf, quotesMap, quoteCheck, quoteGate, nearContractOf, contractOfSymbol, VERSION, TZ, FACTORS, DEFAULTS, clone, migrate, validate, paramsVersion, minHistoryDays, mergeInto,
    marketState, pickSession, nextTradingDays, addDays, monthRanges, parseDailyCsv, buildContinuous, quoteFromDaily,
    sma, ema, atr, pivots, percentileOf, deduction, crossHints, analyze, rrRatio, classify,
    prepare, factorsAt, predMA, strategyVersion, scoreHistory, momentum, scoreEvents, r2, isNum, weekday };
})();
if (typeof module !== "undefined" && module.exports) module.exports = Engine;

/* 台指期多空判斷 — 歷史回測引擎（與即時訊號共用 Engine.factorsAt 與 Strategies.evaluate）
 *
 * 成交與出場規則（每個交易日依序執行）：
 *  1. 轉倉：持倉跨過換月（連續序列的合約改變）時，於換月日計入轉倉成本（舊約平倉＋新約建倉的手續費、交易稅、滑價）。
 *  2. 前一日收盤產生的「收盤型出場」→ 今日開盤價 − 滑價 成交。
 *  3. 前一日收盤產生的進場訊號 → 今日開盤價 + 滑價 成交；評分策略的進場資格（覆蓋率、完整性）與即時建議共用 entryEligibility()。
 *  4. 盤中出場（持倉中；進場當天從開盤後起算）：
 *     a. 開盤即低於停損 → 以開盤價 − 滑價 出場（跳空停損，不假設能在停損價成交）
 *     b. 開盤即高於目標 → 以開盤價 − 滑價 出場
 *     c. 同一根 K 同時觸及停損與目標 → 無更細週期資料，保守採停損
 *     d. 觸及停損 → 停損價 − 滑價；e. 觸及目標 → 目標價 − 滑價
 *  5. 收盤：ATR 移動停損只往上調；收盤跌破指定均線、評分跌破門檻、結構失效、超過最大持倉天數 → 隔日開盤出場。
 *  6. 收盤空手時才評估新訊號；同時只持有一筆部位，不加碼。
 *  7. 逐日盯市：資產淨值 = 現金（含已實現損益與成本）＋ 未實現損益；最大回撤以此計算。
 * 價格基準：技術指標與損益點數用回溯調整的連續序列；顯示的進出場價格換回當時合約的原始價格。 */
const Backtest = (() => {
  const isNum = v => typeof v === "number" && isFinite(v);
  const r2 = v => (v == null || !isFinite(v) ? null : Math.round(v * 100) / 100);
  const MULT = { TXF: 200, MXF: 50, TMF: 10 };
  const DEFAULTS = {
    product: "TMF", capital: 300000, lots: 1, riskPct: 2, margin: { TXF: 340000, MXF: 85000, TMF: 17000 },
    commission: 20, taxRate: 0.00002, slip: 1, keys: ["A", "B", "C"], mode: "strategy",
    exits: { target: 1, trailATR: 0, maExit: 0, scoreExit: null, structureExit: false, maxHold: 20, sarStop: false },
    scoreEntry: 20, scoreExitThr: 0, minRR: null,
  };

  /** 共用進場資格（即時建議與回測都用這一個函式）：評分達標之外，還要資料覆蓋率、新鮮度、完整性與來源品質都合格。
   * o：{ score, entry, coverage（undefined＝呼叫端未提供，不檢查；null＝未知→阻擋）, minCoverage, stale, dataState("ok"|"unknown"), complete, basis("close"|"live"), sourceVerified } */
  function entryEligibility(o) {
    const blocks = [], scoreOk = isNum(o.score) && o.score >= o.entry;
    if (!isNum(o.score)) blocks.push("沒有評分");
    if (o.coverage !== undefined) { if (!isNum(o.coverage)) blocks.push("資料覆蓋率未知"); else if (o.coverage < (o.minCoverage ?? 80)) blocks.push(`資料覆蓋率 ${o.coverage}% 低於 ${o.minCoverage ?? 80}%`); }
    if (o.stale) blocks.push("資料過期");
    if (o.dataState === "unknown") blocks.push("資料狀態未知（無法確認是休市還是資料中斷）");
    if (o.complete === false) blocks.push("歷史資料不完整");
    if (o.basis === "live" && o.sourceVerified === false) blocks.push("即時評分來自未經驗證的非官方報價");
    if (Array.isArray(o.extraBlocks)) blocks.push(...o.extraBlocks.filter(Boolean));
    // v4 P0：重要因子缺失、或只因缺資料（正規化放大）才跨過門檻 → 不產生正式進場
    if (o.keyMissing && o.keyMissing.length) blocks.push("重要因子缺資料：" + o.keyMissing.join("、"));
    if (isNum(o.entry) && isFinite(o.entry) && isNum(o.score) && o.score >= o.entry && isNum(o.rawScore) && o.rawScore < o.entry) blocks.push(`缺資料使分數跨過門檻（未放大分數 ${o.rawScore} < ${o.entry}）`);
    return { ok: scoreOk && blocks.length === 0, scoreOk, blocks };
  }
  /** 共用：每口預估停損損失（元）＝(進場價 − 停損)×每點價值 ＋ 滑價（進出各一次；進場價已含滑價時只算出場）＋ 來回手續費 ＋ 交易稅。
   *  跳空或成交偏差時實際損失可能更大，這不是保證的最大虧損。即時交易計畫與回測共用。 */
  function perLotRisk(o) {
    if (!isNum(o.entry) || !isNum(o.stop)) return null;
    const pts = (o.entry - o.stop) * (o.side === -1 ? -1 : 1); if (!(pts > 0)) return null;
    const slipN = o.entryHasSlip ? 1 : 2;
    return pts * o.mult + slipN * (o.slip || 0) * o.mult + 2 * (o.commission || 0) + (o.taxRate || 0) * o.mult * (Math.abs(o.rawEntry ?? o.entry) + Math.abs(o.rawStop ?? o.stop));
  }
  /** 共用：依單筆最大虧損計算允許口數；未設定預算回傳 null（不是「通過」） */
  const lotsByLoss = (maxLoss, perLot) => (isNum(maxLoss) && maxLoss > 0 ? (isNum(perLot) && perLot > 0 ? Math.floor(maxLoss / perLot) : 0) : null);
  /** 共用「評分負轉正」觸發（即時建議與回測共用）：前一個收盤評分 < 0、這次評分 > 0，且還沒到一般進場門檻（到門檻就算一般進場） */
  const crossTrigger = (prev, cur, entry) => isNum(prev) && isNum(cur) && prev < 0 && cur > 0 && cur < entry;
  /* ---------- v4.3 共用交易計畫核心（即時計畫、K 線圖、交易規劃、回測都用同一套數學） ---------- */
  const TICK = 1;   // 台指期（大台／小台／微台）最小跳動 1 點
  /** 價格取到跳動單位，一律往「保守」方向：多單停損往下、空單停損往上；多單目標往下、空單目標往上 */
  function roundPx(px, side, role) {
    if (!isNum(px)) return null;
    const down = side > 0;   // 多單：停損與目標都往下取；空單：都往上取（role 保留給日後不同規則）
    const v = px / TICK; return (down ? Math.floor(v + 1e-9) : Math.ceil(v - 1e-9)) * TICK;
  }
  /** 淨風報比：（目標毛利 − 來回成本）÷（停損損失＋來回成本），都用每口元計。報酬扣完成本 ≤ 0 → 0；缺值 → null */
  function netRR(o) {
    // v4.3.1：完整精度（只在畫面顯示時四捨五入）；entryHasSlip＝進場價已含滑價（回測隔日開盤成交）→ 只再扣出場滑價；
    // 期交稅用實際（未還原）合約價格：rawEntry／rawStop／rawTarget（沒給就用 entry／stop／target）
    if (!isNum(o.entry) || !isNum(o.stop) || !isNum(o.target)) return null;
    const side = o.side === -1 ? -1 : 1, mult = o.mult || 10, slipN = o.entryHasSlip ? 1 : 2;
    const risk = perLotRisk({ side, entry: o.entry, stop: o.stop, rawEntry: o.rawEntry, rawStop: o.rawStop, mult, slip: o.slip, commission: o.commission, taxRate: o.taxRate, entryHasSlip: o.entryHasSlip });
    if (!(risk > 0)) return null;
    const gross = (o.target - o.entry) * side * mult, cost = slipN * (o.slip || 0) * mult + 2 * (o.commission || 0) + (o.taxRate || 0) * mult * (Math.abs(o.rawEntry ?? o.entry) + Math.abs(o.rawTarget ?? o.target));
    const rw = gross - cost; return rw <= 0 ? 0 : rw / risk;
  }
  /** 交易計畫核心：輸入已挑好的有效支撐／壓力價位，輸出取整後的停損、目標、毛／淨風報比與來源。
   *  o：{ side, entry, support, resistance, atr, bufATR, fallbackATR(預設 2), targetATR(預設 3), noTarget:"trend"|"atr", minTargetATR(0.5), costs:{slipPts,commission,taxRate}, mult }
   *  - 沒有有效支撐 → 停損用 ATR 推估（stopSource "atr"，只是備援）
   *  - 沒有有效壓力 → noTarget="trend"：不設目標（順勢模式，風報比改看停損距離）；"atr"：ATR 推估目標（targetSource "atr"，不是實際壓力） */
  function planCore(o) {
    const side = o.side === -1 ? -1 : 1, A = o.atr, E = o.entry;
    if (!isNum(E) || !isNum(A) || !(A > 0)) return { ok: false, why: "缺參考價或 ATR" };
    const buf = (o.bufATR ?? 0.5) * A, fb = (o.fallbackATR ?? 2) * A;
    let stop, stopSource;
    if (isNum(o.support) && (E - o.support) * side > 0) { stop = o.support - side * buf; stopSource = "level"; } else { stop = E - side * fb; stopSource = "atr"; }
    let target = null, targetSource = null;
    if (isNum(o.resistance) && (o.resistance - E) * side >= (o.minTargetATR ?? 0.5) * A) { target = o.resistance; targetSource = "level"; }
    else if (isNum(o.resistance) && (o.resistance - E) * side > 0) targetSource = "near";   // 有壓力但太近：不當目標，也不算順勢
    else if (o.noTarget === "atr") { target = E + side * (o.targetATR ?? 3) * A; targetSource = "atr"; }
    else targetSource = "trend";
    stop = roundPx(stop, side, "stop"); target = roundPx(target, side, "target");
    const risk = (E - stop) * side, c = o.costs || {}, mult = o.mult || 10;
    const rr = target != null && risk > 0 && (target - E) * side > 0 ? (target - E) * side / risk : target != null && risk > 0 ? 0 : null;
    const rrNet = target != null ? netRR({ side, entry: E, stop, target, mult, slip: c.slipPts, commission: c.commission, taxRate: c.taxRate }) : null;
    return { ok: risk > 0, side, entry: r2(E), stop, target, stopSource, targetSource, risk: r2(risk), stopATR: r2(risk / A), rr, rrNet,
      stopNote: stopSource === "atr" ? `沒有有效${side > 0 ? "支撐" : "壓力"}，以 ${o.fallbackATR ?? 2}×ATR 推估（備援）` : null,
      targetNote: targetSource === "atr" ? `ATR 推估目標（${o.targetATR ?? 3}×ATR），不是實際${side > 0 ? "壓力" : "支撐"}` : targetSource === "trend" ? "沒有有效目標：順勢模式，不設目標價" : targetSource === "near" ? `${side > 0 ? "壓力" : "支撐"} ${o.resistance} 距離不到 ${o.minTargetATR ?? 0.5}×ATR，空間有限` : null };
  }
  /** v4.3 加碼風險檢查（回測與「我的部位」共用，只做多單）。任一硬性規則不符 → ok:false（取消加碼，不自動減少口數）。
   *  o：{ lots, avg, stop, addLots, px, newStop, mult, slip, commission, taxRate, maxLossNT, equity, riskPct, marginPerLot }
   *  - 停損只能收緊：採用 max(原停損, 新停損)，絕不放寬
   *  - 成交價（含跳空）必須高於加碼後停損
   *  - 加碼後「整筆部位」在停損出場的預估損失（含成本）≤ 單筆最大虧損、≤ 權益 × 風險 %
   *  - 加碼後總口數的保證金 ≤ 權益 */
  /** v4.3.1 持倉的兩種風險（多單；空單鏡像）：
   *  - 成本風險 costRiskNT：在停損出場時，相對整體持倉成本的淨損益（含進出手續費、期交稅、出場滑價；負數＝虧損）
   *  - 權益回吐 giveBackNT：從目前市價到停損，帳戶權益可能回吐的金額（含出場成本；市價已低於停損時＝出場成本）
   *  另回傳保證金需求。只計算、不阻擋；是否阻擋由呼叫端依使用者設定的上限決定。 */
  function positionRisk(o) {
    if (!isNum(o.avg) || !Number.isInteger(o.lots) || o.lots < 1 || !isNum(o.stop)) return null;
    const side = o.side === -1 ? -1 : 1, mult = o.mult || 10, L = o.lots, tr = o.taxRate || 0;
    const exitCost = L * ((o.commission || 0) + (o.slip || 0) * mult + tr * mult * Math.abs(o.stop)), entryCost = L * ((o.commission || 0) + tr * mult * Math.abs(o.avg));
    const costRisk = (o.stop - o.avg) * side * mult * L - entryCost - exitCost;
    const mark = isNum(o.mark) ? o.mark : null, giveBack = mark == null ? null : Math.max(0, (mark - o.stop) * side * mult * L) + exitCost;
    const out = { lots: L, costRiskNT: costRisk, giveBackNT: giveBack, marginNeedNT: isNum(o.marginPerLot) && o.marginPerLot > 0 ? L * o.marginPerLot : null };
    if (giveBack != null && isNum(o.equity) && o.equity > 0) out.giveBackPct = 100 * giveBack / o.equity;
    return out;
  }
  function addOnCheck(o) {
    const fails = [], notes = [], mult = o.mult || 10, total = (o.lots || 0) + (o.addLots || 0);
    if (!Number.isInteger(o.addLots) || o.addLots < 1) fails.push("加碼口數必須是 1 以上的整數");
    if (!isNum(o.px) || !(o.px > 0)) fails.push("加碼價格無效");
    if (!isNum(o.avg) || !Number.isInteger(o.lots) || o.lots < 1) fails.push("原持倉資料不完整");
    if (fails.length) return { ok: false, fails, notes };
    const avg = (o.avg * o.lots + o.px * o.addLots) / total;
    const cand = [o.stop, o.newStop].filter(isNum), stop = cand.length ? roundPx(Math.max(...cand), 1, "stop") : null;
    if (isNum(o.newStop) && isNum(o.stop) && o.newStop < o.stop) notes.push(`建議停損 ${r2(o.newStop)} 低於原停損 ${r2(o.stop)}：停損不放寬，沿用 ${r2(o.stop)}`);
    if (stop == null) fails.push("沒有停損：無法計算加碼後風險");
    else if (!(o.px > stop)) fails.push(`加碼價 ${r2(o.px)} 不高於停損 ${r2(stop)}（跳空），取消加碼`);
    let risk = null;
    if (stop != null) {
      const cost = total * (2 * (o.commission || 0) + 2 * (o.slip || 0) * mult + (o.taxRate || 0) * mult * (Math.abs(avg) + Math.abs(stop)));
      risk = Math.max(0, (avg - stop) * mult * total) + cost;
      if (isNum(o.maxLossNT) && o.maxLossNT > 0 && risk > o.maxLossNT) fails.push(`加碼後整筆停損損失約 ${Math.round(risk)} 元，超過單筆最大虧損 ${o.maxLossNT} 元`);
      if (isNum(o.equity) && o.equity > 0 && isNum(o.riskPct) && o.riskPct > 0 && risk > o.equity * o.riskPct / 100) fails.push(`加碼後整筆停損損失約 ${Math.round(risk)} 元，超過權益的 ${o.riskPct}%`);
    }
    if (isNum(o.marginPerLot) && o.marginPerLot > 0 && isNum(o.equity) && total * o.marginPerLot > o.equity) fails.push(`加碼後 ${total} 口保證金 ${total * o.marginPerLot} 元超過權益 ${Math.round(o.equity)} 元`);
    // v4.3.1：加碼後重新計算成本風險、權益回吐與保證金；權益回吐只有在使用者設定上限（giveBackMaxNT）時才阻擋
    const pr = stop == null ? null : positionRisk({ side: 1, lots: total, avg, stop, mark: isNum(o.mark) ? o.mark : o.px, mult, slip: o.slip, commission: o.commission, taxRate: o.taxRate, equity: o.equity, marginPerLot: o.marginPerLot });
    if (pr && isNum(o.giveBackMaxNT) && o.giveBackMaxNT > 0 && pr.giveBackNT > o.giveBackMaxNT) fails.push(`加碼後權益回吐約 ${Math.round(pr.giveBackNT)} 元，超過你設定的上限 ${o.giveBackMaxNT} 元`);
    return { ok: fails.length === 0, fails, notes, totalLots: total, newAvg: avg, stop, riskNT: risk, costRiskNT: pr ? pr.costRiskNT : null, giveBackNT: pr ? pr.giveBackNT : null, giveBackPct: pr ? pr.giveBackPct ?? null : null, marginNeedNT: pr ? pr.marginNeedNT : null };
  }
  /** 淨風報比是否過正式門檻；順勢模式（沒有目標）改看停損距離 ≤ maxStopATR */
  const rrGate = (pc, min, maxStopATR = 3) => !!pc && pc.ok && (pc.targetSource === "trend" ? isNum(pc.stopATR) && pc.stopATR <= maxStopATR : isNum(pc.rrNet) && pc.rrNet >= min);
  /** 共用移動停損：多單只往上收緊。stop＝目前停損；k＝ATR 倍數（0＝不移動） */
  const trailStop = (stop, close, atr, k) => (stop == null || !(k > 0) || !isNum(close) || !isNum(atr) ? stop : Math.max(stop, roundPx(close - k * atr, 1, "stop")));   // v4.3：取到跳動單位（往下）

  /** 逐日評分＋因子（一次算完整段歷史；每天只用當天以前的資料）。 */
  function series(E, ctx) {
    const n = ctx.n, SC = Array(n).fill(null), COV = Array(n).fill(null), FS = Array(n).fill(null), RAW = Array(n).fill(null), KEY = Array(n).fill(null);
    for (let i = 0; i <= ctx.last; i++) { const fa = E.factorsAt(ctx, i, { tc: i }); SC[i] = fa.score; COV[i] = fa.coverage; FS[i] = fa.F; RAW[i] = fa.rawScore; KEY[i] = fa.keyMissing; }
    return { SC, COV, FS, RAW, KEY, paramsVersion: E.paramsVersion(ctx.s) };
  }
  /** 逐日策略訊號（收盤確認）。只記錄「符合進場條件」的日子。 */
  function simulate(ctx, sig, SC, cfgIn) {
    const cfg = { ...DEFAULTS, ...cfgIn, exits: { ...DEFAULTS.exits, ...(cfgIn.exits || {}) } };
    const bars = ctx.bars, C = ctx.C, mult = cfg.mult || MULT[cfg.product] || 10, margin = isNum(cfg.marginPerLot) ? cfg.marginPerLot : (cfg.margin || {})[cfg.product];
    const raw = (i, px) => px - (bars[i].adj || 0);
    const i0 = Math.max(cfg.from || 0, 1), i1 = Math.min(cfg.to == null ? ctx.last : cfg.to, ctx.last);
    const warn = [];
    // 設定檢查：負成本、非法資金或口數直接拒絕，不默默修正
    for (const [k, v] of [["capital", cfg.capital], ["lots", cfg.lots]]) if (!isNum(v) || v <= 0) return { error: `回測設定 ${k} 必須大於 0`, warnings: warn };
    for (const [k, v] of [["commission", cfg.commission], ["taxRate", cfg.taxRate], ["slip", cfg.slip], ["riskPct", cfg.riskPct]]) if (!isNum(v) || v < 0) return { error: `回測設定 ${k} 不可為負數或非數字`, warnings: warn };
    if (!bars || !bars.length) return { error: "沒有歷史資料", warnings: warn };
    if (cfg.from != null && cfg.from > ctx.last) return { error: "回測起始日超出資料範圍", warnings: warn };
    if (cfg.product && cfg.product !== "TXF") warn.push(`價格序列是大台（TX）近月，損益以 ${cfg.product} 的每點價值換算：屬近似績效，不是該商品實際成交紀錄`);
    if (cfg.scoreStopATR > 0 || cfg.mode === "strategy") warn.push("單筆風險上限以停損價計算；開盤跳空越過停損時，實際虧損可能超過上限");
    if (i1 - i0 < 20) return { error: "回測期間太短", warnings: warn };
    let cash = cfg.capital, pos = null, pendEntry = null, pendExit = null, pendScale = null, peak = cfg.capital;
    const SR = cfg.scale || null;   // 加碼／減碼（v4.2，使用者定義的規則 B／B）：{ add: bool, reduce: bool, ADDBRK[], SUPLO[], dropPts, profitATR, bufATR }
    const trades = [], equity = [], stats = { canceled: 0, marginFail: 0, cancelLog: [] };
    const fees = (i, px, lots) => ({ commission: lots * cfg.commission, tax: cfg.taxRate * raw(i, px) * mult * lots });   // 期交稅用未還原的實際合約價格
    const tradeCost = (i, px, lots) => { const f = fees(i, px, lots); return f.commission + f.tax; };
    /* 成交帳本（v4.3.1）：每筆成交記錄實際成交價、基準價（開盤價／停損價等）、滑價（元）、手續費、期交稅、已實現損益，全部保留完整精度。
     * 進出場與加減碼的滑價已反映在成交價（slipInPrice:true），不再從成本扣；轉倉沒有模擬成交價，滑價另列在成本（slipInPrice:false）。
     * 交易淨損益＝全部已實現毛損益 − 全部成本（手續費＋期交稅＋轉倉滑價），與資金變化一致。 */
    const led = (type, i, lots, px, cost, gross = 0, x = {}) => { pos.fills.push({ type, date: bars[i].d, lots, price: px == null ? null : raw(i, px), base: x.base == null ? null : raw(i, x.base),
      slipNT: x.slipNT ?? 0, slipInPrice: x.slipInPrice !== false, commission: x.commission ?? null, tax: x.tax ?? null, cost, gross }); };
    const slipOf = lots => cfg.slip * mult * lots;
    const exit = (i, px, reason) => {
      const pts = px - pos.entryPx, f = fees(i, px, pos.lots), cost = f.commission + f.tax, g = pts * mult * pos.lots;
      cash += g - cost; pos.cost += cost; pos.grossR = (pos.grossR || 0) + g; led("exit", i, pos.lots, px, cost, g, { base: px + cfg.slip, slipNT: slipOf(pos.lots), ...f });
      const lotsAll = pos.lots + (pos.reducedLots || 0);
      trades.push({ strategy: pos.name, key: pos.key, signalDate: bars[pos.signalIdx].d, entryDate: bars[pos.entryIdx].d, entryPrice: r2(raw(pos.entryIdx, pos.entryPx)),
        exitDate: bars[i].d, exitPrice: r2(raw(i, px)), lots: pos.lots, rule: pos.rule || null, scoreAtEntry: SC[pos.signalIdx], atrAtEntry: r2(ctx.atr[pos.signalIdx]),
        stop0: pos.stop0 == null ? null : r2(raw(pos.signalIdx, pos.stop0)), target0: pos.target0 == null ? null : r2(raw(pos.signalIdx, pos.target0)), rrEst: pos.rrEst,
        lots0: pos.lots0, lotsMax: pos.lotsMax || pos.lots0, added: !!pos.added, reduced: pos.reduced || 0, scaleRealized: Math.round(pos.realized || 0),
        points: r2(pts), gross: pos.grossR, cost: pos.cost, net: pos.grossR - pos.cost, lastLegNet: g - cost, fills: pos.fills, lotsTraded: lotsAll,
        slippageCost: pos.fills.reduce((a, x) => a + (x.slipNT || 0), 0), /* v4.3.1：逐筆加總（含加碼、減碼、轉倉） */ holdDays: i - pos.entryIdx + 1, rolls: pos.rolls, reason });
      pos = null;
    };
    for (let i = i0; i <= i1; i++) {
      const b = bars[i];
      // 1. 轉倉
      if (pos && i > pos.entryIdx && b.contract && bars[i - 1].contract && b.contract !== bars[i - 1].contract) {
        const fc = 2 * cfg.commission * pos.lots, ft = cfg.taxRate * mult * (raw(i - 1, C[i - 1]) + raw(i, b.o)) * pos.lots, fs = 2 * slipOf(pos.lots), c = fc + ft + fs;
        cash -= c; pos.cost += c; pos.rolls++; led("roll", i, pos.lots, b.o, c, 0, { base: b.o, slipNT: fs, slipInPrice: false, commission: fc, tax: ft });
      }
      // 2. 收盤型出場 → 今日開盤
      if (pos && pendExit) { exit(i, b.o - cfg.slip, pendExit); pendExit = null; }
      // 2b. 加碼／減碼 → 今日開盤（前一日收盤的訊號）
      if (pos && pendScale) {
        const g = pendScale; pendScale = null;
        if (g.type === "reduce" && pos.lots >= 2) { if (g.tp) pos.tpDone = true;
          const n = Math.floor(pos.lots / 2), px = b.o - cfg.slip, pts = px - pos.entryPx, rf = fees(i, px, n), cost = rf.commission + rf.tax;
          cash += pts * mult * n - cost; pos.realized = (pos.realized || 0) + pts * mult * n - cost; pos.grossR = (pos.grossR || 0) + pts * mult * n; pos.cost += cost;
          pos.lots -= n; pos.reduced = (pos.reduced || 0) + 1; pos.reducedLots = (pos.reducedLots || 0) + n; led("reduce", i, n, px, cost, pts * mult * n, { base: b.o, slipNT: slipOf(n), ...rf });
          stats.scaleLog = stats.scaleLog || []; stats.scaleLog.push({ date: b.d, type: "減碼", lots: n, price: r2(raw(i, px)), why: g.why });
        } else if (g.type === "add" && !pos.added) {
          // v4.3：共用 addOnCheck；停損只收緊；保證金、風險 %、單筆最大虧損任一不符 → 取消加碼（不自動減口數）
          const px = b.o + cfg.slip, A = ctx.atr[g.signalIdx] || 0, add = pos.lots0 || cfg.lots, sup = SR.SUPLO ? SR.SUPLO[g.signalIdx] : null;
          const avg0 = (pos.entryPx * pos.lots + px * add) / (pos.lots + add), eqNow = cash + (b.o - pos.entryPx) * mult * pos.lots;
          const chk = addOnCheck({ lots: pos.lots, avg: pos.entryPx, stop: pos.stop, addLots: add, px, newStop: Math.max(avg0, isNum(sup) ? sup - (SR.bufATR ?? 0.5) * A : -Infinity), mult,
            slip: cfg.slip, commission: cfg.commission, taxRate: cfg.taxRate, maxLossNT: cfg.maxLossNT, equity: eqNow, riskPct: cfg.riskPct, marginPerLot: margin, mark: b.o, giveBackMaxNT: cfg.giveBackMaxNT });
          stats.scaleLog = stats.scaleLog || [];
          if (!chk.ok) stats.scaleLog.push({ date: b.d, type: "加碼取消", why: chk.fails.join("；") });
          else { const af = fees(i, px, add), cst = af.commission + af.tax; cash -= cst; pos.cost += cst;
            pos.entryPx = avg0; pos.lots += add; pos.added = true; pos.lotsMax = Math.max(pos.lotsMax || pos.lots0, pos.lots); led("add", i, add, px, cst, 0, { base: b.o, slipNT: slipOf(add), ...af }); pos.stop = Math.max(pos.stop ?? -Infinity, chk.stop);
            stats.scaleLog.push({ date: b.d, type: "加碼", lots: add, price: r2(raw(i, px)), stop: r2(raw(i, pos.stop)), riskNT: chk.riskNT, costRiskNT: chk.costRiskNT, giveBackNT: chk.giveBackNT, marginNeedNT: chk.marginNeedNT, why: g.why }); }
        }
      }
      // 3. 進場 → 今日開盤
      if (!pos && pendEntry) {
        const g = pendEntry; pendEntry = null; const px = b.o + cfg.slip, eqPrev = equity.length ? equity[equity.length - 1].eq : cfg.capital;
        if (g.stopATR > 0 && isNum(ctx.atr[g.signalIdx])) g.stop = roundPx(px - g.stopATR * ctx.atr[g.signalIdx], 1, "stop");   // 評分策略：停損＝實際進場價 − N×ATR（訊號日 ATR）
        let cancel = null;
        if (g.stop != null && px <= g.stop) cancel = "開盤跳空低於停損";
        else if (g.stop != null && g.target != null && isNum(g.minRR)) {   // v4.3.1：跳空後用淨風報比（成交價已含滑價；期交稅用未還原價格）
          const nr = netRR({ entry: px, stop: g.stop, target: g.target, rawEntry: raw(i, px), rawStop: raw(i, g.stop), rawTarget: raw(i, g.target), mult, slip: cfg.slip, commission: cfg.commission, taxRate: cfg.taxRate, entryHasSlip: true });
          if (!(g.target > px) || !(isNum(nr) && nr >= g.minRR)) cancel = `跳空後淨風報比 ${nr == null ? "—" : r2(nr)} 不足 ${g.minRR}`;
        }
        if (cancel) { stats.canceled++; stats.cancelLog.push({ date: b.d, strategy: g.name, reason: cancel }); }
        else {
          let lots = cfg.lots;
          // 每口風險＝(進場價 − 停損)×每點價值 ＋ 停損滑價 ＋ 來回手續費與交易稅；跳空時實際虧損仍可能超過此上限
          const perLot = g.stop != null ? perLotRisk({ entry: px, stop: g.stop, rawEntry: raw(i, px), rawStop: raw(i, g.stop), mult, slip: cfg.slip, commission: cfg.commission, taxRate: cfg.taxRate, entryHasSlip: true }) : null;
          if (perLot != null && cfg.riskPct > 0) lots = Math.min(lots, Math.floor(eqPrev * cfg.riskPct / 100 / perLot));
          const lossCap = lotsByLoss(cfg.maxLossNT, perLot);   // 與即時交易計畫相同：單筆最大虧損不足 1 口 → 不進場
          if (lossCap != null) lots = Math.min(lots, lossCap);
          if (isNum(margin) && margin > 0) lots = Math.min(lots, Math.floor(eqPrev / margin));
          if (lots < 1) { stats.marginFail++; stats.cancelLog.push({ date: b.d, strategy: g.name, reason: lossCap === 0 ? (perLot == null ? "沒有停損，無法依單筆最大虧損計算口數" : "單筆最大虧損不足以建立 1 口") : "保證金或單筆風險上限不足以建立 1 口" }); }
          else { const ef = fees(i, px, lots), cst = ef.commission + ef.tax; cash -= cst;
            pos = { ...g, entryIdx: i, entryPx: px, lots, lots0: lots, cost: cst, rolls: 0, stop0: g.stop, target0: g.target, grossR: 0, fills: [] }; led("entry", i, lots, px, cst, 0, { base: b.o, slipNT: slipOf(lots), ...ef }); }
        }
      }
      // 4. 盤中出場
      if (pos) {
        const first = pos.entryIdx === i, st = pos.stop, tg = pos.target;
        const useTg = tg != null && pos.holdTarget !== false;   // 綜合決策的目標價只用來算進場風報比，不是出場條件（即時持倉規則沒有停利）
        if (!first && st != null && b.o <= st) exit(i, b.o - cfg.slip, "開盤跳空跌破停損");
        else if (!first && useTg && b.o >= tg) exit(i, b.o - cfg.slip, "開盤跳空達到目標");
        else if (st != null && b.l <= st && useTg && b.h >= tg) exit(i, st - cfg.slip, "同日觸及停損與目標（保守採停損）");
        else if (st != null && b.l <= st) exit(i, st - cfg.slip, pos.trailed ? "觸及移動停損" : "觸及停損");
        else if (tg != null && b.h >= tg && pos.holdTarget !== false) exit(i, tg - cfg.slip, "達到目標");
      }
      // 5. 收盤判斷
      if (pos) {
        const X = cfg.exits, hold = i - pos.entryIdx + 1;
        if (X.trailATR > 0 && pos.stop != null && !(X.trailMask && !X.trailMask[i])) { /* trailMask（研究用）：只在指定日子移動停損 */ const ns = trailStop(pos.stop, C[i], ctx.atr[i], X.trailATR); if (ns > pos.stop) { pos.stop = ns; pos.trailed = true; } }
        if (X.sarStop && ctx.X && ctx.X.sar.dir[i] === 1 && isNum(ctx.X.sar.sar[i]) && pos.stop != null && ctx.X.sar.sar[i] > pos.stop && ctx.X.sar.sar[i] < C[i]) { pos.stop = ctx.X.sar.sar[i]; pos.trailed = true; }   // SAR 只收緊停損
        let why = null;
        if (X.maExit > 0 && ctx.mas[X.maExit] && isNum(ctx.mas[X.maExit][i]) && C[i] < ctx.mas[X.maExit][i]) why = `收盤跌破 MA${X.maExit}`;
        else if (isNum(X.scoreExit) && isNum(SC[i]) && SC[i] < X.scoreExit) why = `評分 ${SC[i]} 跌破 ${X.scoreExit}`;
        else if (X.structureExit) { const sl = ctx.piv.ls.filter(p => p.confirmAt <= i).slice(-1)[0]; if (sl && C[i] < sl.p) why = `結構失效：收盤跌破前低 ${r2(raw(i, sl.p))}`; }
        if (!why && cfg.mode === "score" && pos.rule === "cross" && !pos.reached && isNum(SC[i])) {
          // 負轉正進場：分數回到出場門檻以上之前，改用「進場分數 − 容忍」當出場線；回到門檻以上後改回一般出場規則
          if (SC[i] >= cfg.scoreExitThr) pos.reached = true;
          else if (SC[i] < pos.entryScore - pos.crossTol) why = `負轉正進場：收盤評分 ${SC[i]} 跌破進場分數 ${pos.entryScore} − ${pos.crossTol}`;
        } else if (!why && cfg.mode === "score" && isNum(SC[i]) && SC[i] < cfg.scoreExitThr) why = `收盤評分 ${SC[i]} 低於出場門檻 ${cfg.scoreExitThr}`;
        if (!why && X.maxHold > 0 && cfg.mode !== "buyhold" && hold >= X.maxHold) why = `持倉滿 ${X.maxHold} 個交易日`;
        if (i === i1 && !cfg.noForceClose) exit(i, C[i] - cfg.slip, "回測結束平倉");
        else if (why) pendExit = why;
        else if (SR && cfg.mode === "score" && isNum(SC[i]) && i < i1) {
          const drop = isNum(SC[i - 1]) ? SC[i - 1] - SC[i] : 0;
          const tpHit = SR.tpATR > 0 && !pos.tpDone && pos.lots >= 2 && isNum(ctx.atr[i]) && C[i] - pos.entryPx >= SR.tpATR * ctx.atr[i];   // 研究用：浮盈達 N×ATR 先減碼一半（一次）
          if (tpHit) pendScale = { type: "reduce", tp: true, signalIdx: i, why: `浮盈 ≥ ${SR.tpATR}×ATR，先減碼一半` };
          else if (SR.reduce && pos.lots >= 2 && ((SC[i] >= cfg.scoreExitThr && SC[i] < cfg.scoreEntry) || drop >= (SR.dropPts ?? 20)))
            pendScale = { type: "reduce", signalIdx: i, why: drop >= (SR.dropPts ?? 20) ? `評分單日下跌 ${r2(drop)}` : `評分 ${SC[i]} 介於 ${cfg.scoreExitThr}～${cfg.scoreEntry}` };
          else if (SR.add && !pos.added && SC[i] >= cfg.scoreEntry && SR.ADDBRK && SR.ADDBRK[i] && isNum(ctx.atr[i]) && C[i] - pos.entryPx >= (SR.profitATR ?? 1) * ctx.atr[i])
            pendScale = { type: "add", signalIdx: i, why: `浮盈 ≥ ${SR.profitATR ?? 1}×ATR、評分 ${SC[i]}、收盤突破有效壓力區` };
        }
      }
      // 6. 新訊號（收盤空手）
      if (!pos && !pendEntry && i < i1) {
        if (cfg.mode === "strategy" && sig[i]) {
          const g = sig[i], tgt = cfg.exits.target === 2 ? (g.target2 ?? g.target1) : cfg.exits.target === 0 ? null : g.target1;
          pendEntry = { key: g.key, name: g.name, signalIdx: i, stop: g.stop, target: tgt, rrEst: g.rr, minRR: isNum(cfg.minRR) ? cfg.minRR : 0 };
        } else if (cfg.mode === "score" && isNum(SC[i]) && (cfg.GATE ? cfg.GATE[i] === true : SC[i] >= cfg.scoreEntry)) {   // GATE：v4 綜合決策（與即時決策同一個 Eval4.decideFlat）
          const el = entryEligibility({ score: SC[i], entry: cfg.scoreEntry, coverage: cfg.COV ? cfg.COV[i] : undefined, minCoverage: cfg.minCoverage, complete: cfg.OK ? cfg.OK[i] !== false : undefined, rawScore: cfg.RAW ? cfg.RAW[i] : undefined, keyMissing: cfg.KEY ? cfg.KEY[i] : undefined });
          if (el.ok && cfg.GATE) {   // 綜合決策：停損＝訊號日的技術停損（支撐 − 緩衝），目標＝訊號日的有效壓力；隔日開盤跳空跌破停損或風報比不足就取消（與即時決策相同條件）
            const st = cfg.GSTOP ? cfg.GSTOP[i] : null, tg = cfg.GTGT ? cfg.GTGT[i] : null;
            pendEntry = { key: "V", name: "綜合決策", rule: "v4", signalIdx: i, stop: isNum(st) ? st : null, stopATR: 0, target: isNum(tg) ? tg : null, rrEst: null, minRR: isNum(tg) && isNum(cfg.GMINRR) ? cfg.GMINRR : 0, holdTarget: false };
          }
          else if (el.ok) pendEntry = { key: "S", name: "評分策略", rule: "score", signalIdx: i, stop: null, stopATR: cfg.scoreStopATR || 0, target: null, rrEst: null, minRR: 0 };
          else { stats.ineligible = (stats.ineligible || 0) + 1; if (stats.cancelLog.length < 500) stats.cancelLog.push({ date: b.d, strategy: "評分策略", reason: "評分達標但不符進場資格：" + el.blocks.join("、") }); }
        }
        else if (cfg.mode === "score" && cfg.scoreCross && !cfg.GATE && crossTrigger(SC[i - 1], SC[i], cfg.scoreEntry)) {
          const el = entryEligibility({ score: SC[i], entry: -Infinity, coverage: cfg.COV ? cfg.COV[i] : undefined, minCoverage: cfg.minCoverage, complete: cfg.OK ? cfg.OK[i] !== false : undefined, rawScore: cfg.RAW ? cfg.RAW[i] : undefined, keyMissing: cfg.KEY ? cfg.KEY[i] : undefined });
          if (el.ok) pendEntry = { key: "X", name: "評分負轉正", rule: "cross", entryScore: SC[i], crossTol: isNum(cfg.scoreCrossTol) ? cfg.scoreCrossTol : 20, reached: SC[i] >= cfg.scoreExitThr,
            signalIdx: i, stop: null, stopATR: cfg.scoreStopATR || 0, target: null, rrEst: null, minRR: 0 };
          else { stats.ineligible = (stats.ineligible || 0) + 1; if (stats.cancelLog.length < 500) stats.cancelLog.push({ date: b.d, strategy: "評分負轉正", reason: "負轉正但不符進場資格：" + el.blocks.join("、") }); }
        }
        else if (cfg.mode === "buyhold" && i === i0) pendEntry = { key: "H", name: "持續持有", signalIdx: i, stop: null, target: null, rrEst: null, minRR: 0 };
      }
      // 7. 逐日盯市
      const eq = cash + (pos ? (C[i] - pos.entryPx) * mult * pos.lots : 0);
      peak = Math.max(peak, eq);
      equity.push({ d: b.d, eq: Math.round(eq), dd: Math.round(peak - eq), ddPct: r2((peak - eq) / peak * 100), inPos: !!pos, close: C[i], raw: r2(raw(i, C[i])) });
    }
    const unreal = pos ? (C[i1] - pos.entryPx) * mult * pos.lots : 0;
    const openPosition = pos ? { unrealizedGross: unreal, realizedGross: pos.grossR || 0, costsPaid: pos.cost, netSoFar: (pos.grossR || 0) + unreal - pos.cost, slippageSoFar: pos.fills.reduce((a, x) => a + (x.slipNT || 0), 0), lots: pos.lots, fills: pos.fills, signalDate: bars[pos.signalIdx].d, entryDate: bars[pos.entryIdx].d, entryPrice: r2(raw(pos.entryIdx, pos.entryPx)), entryPxAdj: pos.entryPx, entryIdx: pos.entryIdx,
      stop: pos.stop == null ? null : r2(raw(i1, pos.stop)), stopAdj: pos.stop, stop0: pos.stop0 == null ? null : r2(raw(pos.entryIdx, pos.stop0)), atrAtSignal: r2(ctx.atr[pos.signalIdx]), trailed: !!pos.trailed,
      rule: pos.rule || null, entryScore: pos.rule === "cross" ? pos.entryScore : null, reached: pos.rule === "cross" ? !!pos.reached : null } : null;
    const pending = pendExit ? { type: "exit", reason: pendExit, signalDate: bars[i1].d } : pendEntry ? { type: "entry", rule: pendEntry.rule || null, signalDate: bars[pendEntry.signalIdx].d, score: SC[pendEntry.signalIdx] } : null;
    // 帳務核對：已平倉交易淨損益加總 ＋ 未平倉部位（已實現－已付成本＋未實現）＝ 期末資金 − 期初資金
    // v4.3.1：用完整精度的期末權益核對（equity 陣列是顯示用的取整值）
    const endEq = cash + unreal, tradeSum = trades.reduce((a, t) => a + t.net, 0), openNet = openPosition ? openPosition.netSoFar : 0;
    const ledger = { tradeNetSum: tradeSum, openNet, equityChange: endEq - cfg.capital, diff: r2(endEq - cfg.capital - tradeSum - openNet), slippageTotal: trades.reduce((a, t) => a + t.slippageCost, 0) + (openPosition ? openPosition.slippageSoFar : 0) };
    if (Math.abs(ledger.diff) > 0.01) warn.push(`帳務核對差額 ${ledger.diff} 元（交易淨損益加總與資金變化不一致）`);
    return { openPosition, pending, ledger, cfg: { ...cfg, COV: undefined, OK: undefined, RAW: undefined, KEY: undefined, GATE: undefined, mult, marginPerLot: margin }, trades, equity, stats, metrics: metrics(cfg.capital, trades, equity, stats), monthly: monthly(cfg.capital, equity), warnings: warn };
  }

  /** 加碼／減碼用的序列：ADDBRK[i]＝收盤突破「前一日」最近有效壓力區的上緣；SUPLO[i]＝當日最近有效支撐區下緣（加碼後停損用）。
   *  支撐壓力用 Levels（與 K 線圖、即時畫面同一套有效區），只用到當日以前的資料。 */
  function scaleSeries(ctx, s, LV, IND, from, to) {
    const n = ctx.bars.length, ADDBRK = Array(n).fill(false), SUPLO = Array(n).fill(null), ok = z => z && (z.strength >= 35 || z.effectiveTests >= 1);
    let prevRes = null;
    for (let i = Math.max(1, from - 1); i <= to; i++) {
      const avwap = IND && ctx.X ? IND.anchorsAt(ctx, ctx.X, i, i).map(a => IND.avwapInfo(ctx, ctx.X, i, i, a)) : [];
      const Z = LV.analyze(ctx, i, ctx.C[i], s, { avwap });
      if (prevRes && ctx.C[i] > prevRes.hi) ADDBRK[i] = true;
      if (Z && Z.available) {
        const all = [...Z.supports, ...Z.resistances, ...(Z.current ? [Z.current] : [])].filter(ok), P = ctx.C[i];
        prevRes = all.filter(z => z.lo > P).sort((a, b) => a.lo - b.lo)[0] || null;
        const sp = all.filter(z => z.lo < P).sort((a, b) => b.lo - a.lo)[0]; SUPLO[i] = sp ? sp.lo : null;
      } else prevRes = null;
    }
    return { ADDBRK, SUPLO };
  }
  function metrics(capital, trades, equity, stats) {
    const n = trades.length, wins = trades.filter(t => t.net > 0), losses = trades.filter(t => t.net <= 0);
    const sum = a => a.reduce((x, y) => x + y, 0);
    const gw = sum(wins.map(t => t.net)), gl = sum(losses.map(t => t.net));
    const avgW = wins.length ? gw / wins.length : 0, avgL = losses.length ? gl / losses.length : 0, wr = n ? wins.length / n : 0;
    const final = equity.length ? equity[equity.length - 1].eq : capital;
    const days = equity.length > 1 ? (Date.parse(equity[equity.length - 1].d) - Date.parse(equity[0].d)) / 864e5 : 0, years = days / 365.25;
    let maxDD = 0, maxDDPct = 0, peak = capital; for (const e of equity) { peak = Math.max(peak, e.eq); maxDD = Math.max(maxDD, peak - e.eq); maxDDPct = Math.max(maxDDPct, (peak - e.eq) / peak * 100); }
    let streak = 0, maxStreak = 0; for (const t of trades) { if (t.net <= 0) { streak++; maxStreak = Math.max(maxStreak, streak); } else streak = 0; }
    return {
      capital, final, netPnL: final - capital, points: r2(sum(trades.map(t => t.points))), totalReturn: r2((final / capital - 1) * 100),
      annualReturn: years > 0 && final > 0 ? r2((Math.pow(final / capital, 1 / years) - 1) * 100) : null, years: r2(years),
      trades: n, winRate: r2(wr * 100), avgWin: Math.round(avgW), avgLoss: Math.round(avgL), payoff: avgL ? r2(avgW / Math.abs(avgL)) : null,
      profitFactor: gl ? r2(gw / Math.abs(gl)) : (gw > 0 ? Infinity : null), expectancy: Math.round(wr * avgW - (1 - wr) * Math.abs(avgL)),
      maxDD: Math.round(maxDD), maxDDPct: r2(maxDDPct), maxConsecLosses: maxStreak, avgHold: n ? r2(sum(trades.map(t => t.holdDays)) / n) : null,
      exposure: equity.length ? r2(equity.filter(e => e.inPos).length / equity.length * 100) : 0, costs: Math.round(sum(trades.map(t => t.cost))),
      canceled: stats.canceled, marginFail: stats.marginFail, ineligible: stats.ineligible || 0,
    };
  }
  function monthly(capital, equity) {
    const out = []; let prev = capital, cur = null, last = null;
    for (const e of equity) { const m = e.d.slice(0, 7); if (cur !== null && m !== cur) { out.push({ month: cur, pnl: last - prev }); prev = last; } cur = m; last = e.eq; }
    if (cur !== null) out.push({ month: cur, pnl: last - prev });
    return out;
  }

  /* ---------- 多空評分有效性（事件統計，非可成交績效） ---------- */
  function scorePerformance(ctx, SC, opts = {}) {
    const T = opts.thresholds || { strongBull: 50, bull: 20, bear: -20, strongBear: -50 }, H = opts.horizons || [5, 10, 20];
    const from = Math.max(opts.from || 0, 1), to = Math.min(opts.to == null ? ctx.last : opts.to, ctx.last), C = ctx.C, bars = ctx.bars;
    const raw = i => C[i] - (bars[i].adj || 0);
    const bucketOf = s => (s <= T.strongBear ? "strongBear" : s <= T.bear ? "bear" : s < T.bull ? "neutral" : s < T.strongBull ? "bull" : "strongBull");
    const NAMES = { strongBear: `強空（≤ ${T.strongBear}）`, bear: `偏空（${T.strongBear} ~ ${T.bear}）`, neutral: `中性（${T.bear} ~ ${T.bull}）`, bull: `偏多（${T.bull} ~ ${T.strongBull}）`, strongBull: `強多（≥ ${T.strongBull}）`, all: "全部交易日（基準）",
      neg2pos: "評分由負轉正", pos2neg: "評分由正轉負", imp20: "5 日評分改善 ≥ 20", dec20: "5 日評分下降 ≥ 20" };
    const groups = {}; const push = (g, i) => (groups[g] = groups[g] || []).push(i);
    for (let i = from; i <= to; i++) {
      if (!isNum(SC[i])) continue;
      push(bucketOf(SC[i]), i); push("all", i);
      if (isNum(SC[i - 1]) && SC[i - 1] < 0 && SC[i] >= 0) push("neg2pos", i);
      if (isNum(SC[i - 1]) && SC[i - 1] >= 0 && SC[i] < 0) push("pos2neg", i);
      if (isNum(SC[i - 5]) && SC[i] - SC[i - 5] >= 20) push("imp20", i);
      if (isNum(SC[i - 5]) && SC[i] - SC[i - 5] <= -20) push("dec20", i);
    }
    const st = a => { if (!a.length) return null; const m = a.reduce((x, y) => x + y, 0) / a.length, srt = a.slice().sort((x, y) => x - y), med = srt.length % 2 ? srt[srt.length >> 1] : (srt[srt.length / 2 - 1] + srt[srt.length / 2]) / 2;
      return { mean: r2(m), median: r2(med), std: r2(Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length)), up: r2(a.filter(x => x > 0).length / a.length * 100), n: a.length }; };
    const rows = [];
    for (const g of ["strongBear", "bear", "neutral", "bull", "strongBull", "all", "neg2pos", "pos2neg", "imp20", "dec20"]) {
      const idx = groups[g] || [], row = { group: g, name: NAMES[g], samples: idx.length, h: {} };
      for (const h of H) {
        const rs = [], mfe = [], mae = [];
        for (const i of idx) { if (i + h > to) continue;   // 標籤視窗（N 日後報酬）不超出評估期間結束日 rs.push((C[i + h] - C[i]) / raw(i) * 100);
          let hi = -Infinity, lo = Infinity; for (let j = i + 1; j <= i + h; j++) { hi = Math.max(hi, bars[j].h); lo = Math.min(lo, bars[j].l); }
          mfe.push((hi - C[i]) / raw(i) * 100); mae.push((lo - C[i]) / raw(i) * 100); }
        const s1 = st(rs); row.h[h] = s1 ? { ...s1, mfe: r2(mfe.reduce((x, y) => x + y, 0) / mfe.length), mae: r2(mae.reduce((x, y) => x + y, 0) / mae.length), indepApprox: Math.floor(s1.n / h) } : null;
      }
      rows.push(row);
    }
    return { rows, horizons: H, from: bars[from].d, to: bars[to].d,
      note: "事件統計，不等於可成交的策略績效。相鄰交易日的觀察期間重疊，樣本彼此相關，不能當成獨立樣本；「約略獨立樣本」= 樣本數 ÷ 觀察天數。" };
  }

  /* ---------- 參數敏感度、樣本外、Walk-forward ---------- */
  const MAX_COMBOS = 30;
  function setPath(s, path, v) { for (const p of path.split("+")) { const ks = p.split("."), last = ks.pop(); ks.reduce((a, k) => a[k], s)[last] = v; } return s; }
  function grid(p1, v1, p2, v2) {
    const out = [];
    for (const a of v1) { if (p2 && v2 && v2.length) for (const b of v2) out.push({ [p1]: a, [p2]: b }); else out.push({ [p1]: a }); }
    if (out.length > MAX_COMBOS) throw new Error(`參數組合 ${out.length} 組，超過上限 ${MAX_COMBOS} 組`);
    return out;
  }
  /** 依時間切分（不打亂）：前 70% 訓練、後 30% 樣本外。 */
  function split(i0, i1, ratio = 0.7) { const cut = i0 + Math.floor((i1 - i0) * ratio); return { train: [i0, cut], test: [cut + 1, i1] }; }
  /** 參數挑選目標：交易 ≥ minTrades 才計分，取 淨損益 ÷ 最大回撤（同時考慮報酬與回撤），不看樣本外。 */
  function objective(m, minTrades = 10) { if (!m || m.trades < minTrades) return -Infinity; return m.netPnL / Math.max(m.maxDD, 1); }
  /** Walk-forward 視窗（月）：訓練 trainM 個月、測試 testM 個月、每次前進 testM 個月。 */
  /** Walk-forward：每個候選用「自己的」設定與交易配置（cand.cfg）在訓練段挑選，再用同一組配置跑測試段。
   * 全部候選都未達最低交易數 → 該段不挑參數（不會把第一組當成最佳）。最低交易數只是篩選，不代表統計顯著。 */
  function walkForward(cands, wins, minTrades = 5) {
    return wins.map(W => {
      let best = null;
      for (const x of cands) { const m = simulate(x.ctx, x.sig || null, x.ser.SC, { ...x.cfg, from: W.train[0], to: W.train[1] }).metrics, o = objective(m, minTrades); if (isFinite(o) && (!best || o > best.o)) best = { x, o, train: m }; }
      const test = best ? simulate(best.x.ctx, best.x.sig || null, best.x.ser.SC, { ...best.x.cfg, from: W.test[0], to: W.test[1] }).metrics : null;
      return { win: W, best: best ? best.x : null, objective: best ? best.o : null, train: best ? best.train : null, test,
        used: best ? { scoreEntry: best.x.cfg.scoreEntry, scoreExitThr: best.x.cfg.scoreExitThr, scoreStopATR: best.x.cfg.scoreStopATR } : null };
    });
  }
  function wfWindows(bars, i0, i1, trainM = 24, testM = 6) {
    const idxOfMonth = (d, add) => { const x = new Date(d + "T00:00:00Z"); x.setUTCMonth(x.getUTCMonth() + add); return x.toISOString().slice(0, 10); };
    const find = d => { let k = i0; while (k <= i1 && bars[k].d < d) k++; return k; };
    const out = []; let s0 = bars[i0].d;
    for (;;) { const tr0 = find(s0), te0 = find(idxOfMonth(s0, trainM)), te1 = find(idxOfMonth(s0, trainM + testM)) - 1;
      if (te0 > i1 || te1 - te0 < 40) break; out.push({ train: [tr0, te0 - 1], test: [te0, Math.min(te1, i1)] }); s0 = idxOfMonth(s0, testM); if (out.length > 20) break; }
    return out;
  }
  const SENS_PARAMS = [
    ["scoreStrategy.entry", "評分策略：進場門檻", "10,15,20,25,30"],
    ["scoreStrategy.exit", "評分策略：出場門檻", "-10,-5,0,5,10,15"],
    ["scoreStrategy.stopATR", "評分策略：ATR 停損倍數（0＝不設）", "0,1,1.5,2,3"],
    ["scoreStrategy.crossTol", "負轉正：出場容忍分數（需開啟負轉正）", "10,15,20,25,30"],
    ["scoreStrategy.trailATR", "評分策略：ATR 移動停損倍數（0＝不用）", "0,2,3,4"],
    ["weights.structure", "權重：高低點結構", "10,20,30"],
    ["weights.weekly", "權重：週線趨勢", "5,15,25"],
    ["weights.macd", "權重：MACD 動能", "5,15,25"],
    ["weights.volume", "權重：量價關係", "5,15,25"],
    ["weights.align", "權重：均線排列", "5,10,15,20"],
    ["weights.slope", "權重：斜率扣抵", "0,5,10,15"],
    ["weights.boll", "權重：布林通道", "0,5,10"],
    ["weights.bias", "權重：均線乖離", "0,5,10"],
    ["pivot.lookback", "高低點：Pivot 左右根數", "2,3,4,5,6,8"],
    ["pivot.zoneATR", "支撐壓力區寬度（×ATR）", "0.1,0.25,0.5"],
  ];
  /** 參數穩健度：同時看訓練與樣本外是否都賺、相鄰數值的樣本外結果是否相近（避免挑到孤峰） */
  function robustness(rows, getNeighbors) {
    return rows.map((x, k) => {
      if (!x || x.error) return null;
      const nb = getNeighbors(k).filter(y => y && !y.error), te = x.te.netPnL, tr = x.tr.netPnL;
      const nm = nb.length ? nb.reduce((a, y) => a + y.te.netPnL, 0) / nb.length : null, nbPos = nb.filter(y => y.te.netPnL > 0 && y.tr.netPnL > 0).length;
      let label = "普通";
      if (tr <= 0 || te <= 0) label = "不穩（訓練或樣本外虧損）";
      else if (isNum(x.te.trades) && x.te.trades < 10) label = "樣本不足（樣本外少於 10 筆）";
      else if (nb.length && nbPos === nb.length && nm >= 0.5 * te) label = "穩健";
      else if (nb.length && (nm == null || nm < 0.3 * te)) label = "孤峰（相鄰數值差很多）";
      return { label, neighborTestMean: nm == null ? null : Math.round(nm), neighbors: nb.length };
    });
  }
  const affectsScore = path => path.split("+").some(p => /^(weights|volume|macd|boll|pivot|deduction|pctDays|enabled)/.test(p));
  return { DEFAULTS, MULT, scaleSeries, entryEligibility, perLotRisk, lotsByLoss, TICK, roundPx, netRR, planCore, rrGate, addOnCheck, positionRisk, crossTrigger, trailStop, series, simulate, metrics, monthly, scorePerformance, grid, split, objective, wfWindows, setPath, walkForward, SENS_PARAMS, robustness, affectsScore, MAX_COMBOS };
})();
if (typeof module !== "undefined" && module.exports) module.exports = Backtest;

/* 多維度市場資料（第三期 2～4 階段）：法人籌碼、未平倉量、基差、市場廣度（漲跌家數、站上 MA20／MA60 比例）、外部市場（Yahoo，非官方）、事件日曆、PCR。
 * 全部是純函式：輸入已下載的原始資料，輸出指標與獨立評分（-100～+100）。
 * 這些評分「不加入」原本 8 因子多空總分；所有權重與門檻都是待驗證的初始值，不代表勝率。
 * 缺資料的因子不以 0 分計，而是排除後揭露覆蓋率。 */
const Market = (() => {
  const VERSION = "1.0.0";
  const num = v => { if (v == null) return null; const s = String(v).replace(/[,\s"]/g, ""); if (s === "" || s === "-" || s === "--") return null; const x = parseFloat(s); return isFinite(x) ? x : null; };
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const r1 = x => x == null || !isFinite(x) ? null : Math.round(x * 10) / 10, r2 = x => x == null || !isFinite(x) ? null : Math.round(x * 100) / 100;
  const isoOf = s => { const m = String(s).trim().match(/^(\d{3,4})[\/-](\d{1,2})[\/-](\d{1,2})$/); if (!m) return null; let y = +m[1]; if (y < 1911) y += 1911; return `${y}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`; };
  function splitCsv(line) { const out = []; let cur = "", q = false; for (const ch of line) { if (ch === '"') q = !q; else if (ch === "," && !q) { out.push(cur.trim()); cur = ""; } else cur += ch; } out.push(cur.trim()); return out; }
  function csv(text) {
    if (/<html/i.test(String(text).slice(0, 800))) { if (String(text).includes("查無資料")) return { head: [], rows: [] }; throw new Error("回傳網頁而不是 CSV（端點或參數可能已變更）"); }
    const lines = String(text).replace(/^﻿/, "").split(/\r?\n/).filter(l => l.trim()); if (!lines.length) return { head: [], rows: [] };
    return { head: splitCsv(lines[0]), rows: lines.slice(1).map(splitCsv) };
  }
  const colOf = (head, ...tests) => head.findIndex(h => tests.every(t => (t instanceof RegExp ? t.test(h) : h.includes(t))));

  /* ---------- 統計工具 ---------- */
  function stats(vals, i, n = 252) {   // 只用到 i（含）為止的資料
    const w = []; for (let k = Math.max(0, i - n + 1); k <= i; k++) if (vals[k] != null) w.push(vals[k]);
    const x = vals[i]; if (x == null || w.length < 20) return { n: w.length, pct: null, z: null };
    const m = w.reduce((a, b) => a + b, 0) / w.length, sd = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / w.length);
    return { n: w.length, pct: r1(100 * w.filter(v => v <= x).length / w.length), z: sd > 0 ? r2((x - m) / sd) : 0, mean: m, sd };
  }
  const ma = (vals, i, n) => { if (i - n + 1 < 0) return null; let s = 0; for (let k = i - n + 1; k <= i; k++) { if (vals[k] == null) return null; s += vals[k]; } return s / n; };
  const chg = (vals, i, n) => (i - n >= 0 && vals[i] != null && vals[i - n] != null ? vals[i] - vals[i - n] : null);
  const zScore = z => (z == null ? null : Math.round(clamp(z / 2, -1, 1) * 100));
  function combine(items) {   // items: [{key,label,w,score|null,reason}]
    const av = items.filter(x => x.score != null), tw = items.reduce((a, b) => a + b.w, 0), aw = av.reduce((a, b) => a + b.w, 0);
    const score = aw ? Math.round(av.reduce((a, b) => a + b.score * b.w, 0) / aw) : null;
    const coverage = tw ? Math.round(100 * aw / tw) : 0;
    return { score, coverage, formal: coverage >= 80, items, label: score == null ? "無資料" : score >= 30 ? "偏多" : score <= -30 ? "偏空" : "中性" };
  }

  /* ---------- 結算日 ---------- */
  function thirdWed(ym) { const y = +String(ym).slice(0, 4), m = +String(ym).slice(4, 6); const d1 = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(); const day = 1 + ((3 - d1 + 7) % 7) + 14; return `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`; }
  function weekdaysBetween(a, b) { let n = 0; const t0 = Date.parse(a + "T00:00:00Z"), t1 = Date.parse(b + "T00:00:00Z"); for (let t = t0 + 864e5; t <= t1; t += 864e5) { const w = new Date(t).getUTCDay(); if (w && w < 6) n++; } return n; }
  function settleInfo(date, ym) { const s = thirdWed(ym); return { settle: s, calDays: Math.round((Date.parse(s) - Date.parse(date)) / 864e5), tradeDaysApprox: weekdaysBetween(date, s) }; }

  /* ---------- 未平倉量與基差（期交所每日行情 CSV，已由 Engine.parseDailyCsv 解析） ----------
   * raw[d] = [[月份,開,高,低,收,量,"D"|"N",該月未平倉,結算價,全部月份未平倉合計], ...] */
  function oiSeries(raw, bars) {
    const dates = Object.keys(raw || {}).sort(), out = [];
    const closeOf = {}; (bars || []).forEach(b => { closeOf[b.d] = b.c; });
    for (const d of dates) {
      const D = (raw[d] || []).filter(r => r[6] !== "N"); if (!D.length) continue;
      const tot = D.find(r => r[9] != null), byM = [...D].sort((a, b) => (a[0] < b[0] ? -1 : 1));
      const vol = D.reduce((a, r) => a + (r[5] || 0), 0);
      out.push({ d, oi: tot ? tot[9] : null, vol, near: byM[0] ? { m: byM[0][0], c: byM[0][4], oi: byM[0][7] ?? null } : null, next: byM[1] ? { m: byM[1][0], c: byM[1][4], oi: byM[1][7] ?? null } : null, adjClose: closeOf[d] ?? null });
    }
    return out;
  }
  function priceOiClass(dp, doi, nearSettle) {
    if (dp == null || doi == null || dp === 0 || doi === 0) return { key: "none", text: "價格或 OI 無變化", s: 0 };
    const base = dp > 0 ? (doi > 0 ? { key: "upUp", text: "價格上漲、OI 增加：新部位增加，多方可能較積極", s: 1 } : { key: "upDn", text: "價格上漲、OI 減少：可能有空單回補", s: 0.5 })
      : (doi > 0 ? { key: "dnUp", text: "價格下跌、OI 增加：新部位增加，空方可能較積極", s: -1 } : { key: "dnDn", text: "價格下跌、OI 減少：可能有多單平倉", s: -0.5 });
    if (nearSettle) { base.text += "（結算週前後 OI 會自然下降，參考性低）"; base.s *= 0.5; base.lowConfidence = true; }
    return base;
  }
  function oiAnalysis(raw, bars) {
    const S = oiSeries(raw, bars); if (!S.length) return { available: false, reason: "沒有每日行情資料" };
    const oi = S.map(x => x.oi), i = S.length - 1, last = S[i];
    if (last.oi == null) return { available: false, reason: "快取的日 K 沒有未平倉欄位（舊版快取），請到後台按「清除快取」後重新下載" };
    const settle = last.near ? settleInfo(last.d, last.near.m) : null;
    const dp = i > 0 && S[i - 1].adjClose != null && last.adjClose != null ? last.adjClose - S[i - 1].adjClose : null;
    const doi = chg(oi, i, 1), st = stats(oi, i);
    const cls = priceOiClass(dp, doi, settle && settle.calDays <= 2 && settle.calDays >= -1);
    return { available: true, date: last.d, oi: last.oi, change1: doi, change5: chg(oi, i, 5), change20: chg(oi, i, 20), changePct1: doi != null && oi[i - 1] ? r2(100 * doi / oi[i - 1]) : null,
      ma5: r1(ma(oi, i, 5)), ma20: r1(ma(oi, i, 20)), pct252: st.pct, z252: st.z, samples: st.n, volOiRatio: last.oi ? r2(last.vol / last.oi) : null, priceChange: dp, classify: cls, settle,
      series: S.slice(-260).map(x => ({ d: x.d, oi: x.oi, close: x.adjClose })), note: "全市場 OI 為一般時段各月份合計；價格變化用近月連續序列" };
  }
  /** 基差 = 期貨近月（實際合約，不是回溯調整後）收盤 − 加權指數收盤。spot: {date: close} */
  function basisAnalysis(raw, spot, quote) {
    const S = oiSeries(raw, null).filter(x => x.near && spot && spot[x.d] != null);
    if (!S.length) return { available: false, reason: "沒有同日的期貨與加權指數收盤資料" };
    const b = S.map(x => x.near.c - spot[x.d]), bp = S.map((x, k) => 100 * b[k] / spot[x.d]), i = S.length - 1, st = stats(bp, i);
    const last = S[i], si = settleInfo(last.d, last.near.m);
    // 相近剩餘天數的歷史基差（±2 個日曆天）
    const similar = []; S.forEach((x, k) => { if (k === i) return; const s2 = settleInfo(x.d, x.near.m).calDays; if (Math.abs(s2 - si.calDays) <= 2) similar.push(bp[k]); });
    const simAvg = similar.length ? similar.reduce((a, c) => a + c, 0) / similar.length : null;
    let live = null;
    if (quote && quote.price != null && quote.spot != null) live = { basis: r2(quote.price - quote.spot), basisPct: r2(100 * (quote.price - quote.spot) / quote.spot), estimated: !!quote.spotStale,
      note: quote.spotStale ? "夜盤或現貨休市：相對最近一次現貨收盤的估算，不是同步即時基差" : "期貨與現貨報價時間可能不同步，僅供參考" };
    const alerts = [];
    if (st.z != null && Math.abs(st.z) >= 2) alerts.push(`基差百分比 Z-score ${st.z}，偏離近一年常態`);
    if (simAvg != null && Math.abs(bp[i] - simAvg) > 0.5) alerts.push(`與剩餘天數相近時的平均基差（${r2(simAvg)}%）差距超過 0.5 個百分點`);
    return { available: true, date: last.d, contract: last.near.m, futures: last.near.c, spot: spot[last.d], basis: r2(b[i]), basisPct: r2(bp[i]), ma5: r2(ma(b, i, 5)), ma20: r2(ma(b, i, 20)),
      chg5: r2(chg(b, i, 5)), chg10: r2(chg(b, i, 10)), chg20: r2(chg(b, i, 20)), pct252: st.pct, z252: st.z, samples: st.n, settle: si, similarAvgPct: r2(simAvg), similarN: similar.length,
      nextSpread: last.next ? { contract: last.next.m, spread: r2(last.next.c - last.near.c) } : null, live, alerts,
      series: S.slice(-260).map((x, k, arr) => ({ d: x.d, basis: r2(x.near.c - spot[x.d]) })), note: "收盤基差使用同一交易日的期貨日盤收盤（13:45）與加權指數收盤（13:30），兩者收盤時間差 15 分鐘" };
  }

  /* ---------- 三大法人（期貨，依日期）：期交所 futContractsDateDown ---------- */
  const PRODS = [["TMF", /微型臺指|微型台指/], ["MTX", /小型臺指|小型台指/], ["TX", /^臺股期貨$|^台股期貨$/]];
  const IDS = [["dealer", /自營/], ["sitc", /投信/], ["fini", /外資/]];
  const MULTS = { TX: 200, MTX: 50, TMF: 10 };
  function parseFutInst(text) {
    const { head, rows } = csv(text); if (!head.length) return {};
    const C = { d: colOf(head, "日期"), p: colOf(head, "商品"), id: colOf(head, "身份"),
      lo: colOf(head, "多方", "未平倉", "口數"), so: colOf(head, "空方", "未平倉", "口數"), no: colOf(head, "未平倉", "淨額", "口數"), na: colOf(head, "未平倉", "淨額", "金額"), nt: colOf(head, "交易", "淨額", "口數") };
    if (C.d < 0 || C.p < 0 || C.id < 0 || C.no < 0) throw new Error("三大法人 CSV 欄位跟預期不同：" + head.slice(0, 6).join(","));
    const out = {};
    for (const r of rows) {
      const d = isoOf(r[C.d]); if (!d) continue;
      const pn = (r[C.p] || "").trim(), p = (PRODS.find(([, re]) => re.test(pn)) || [])[0]; if (!p) continue;
      const id = (IDS.find(([, re]) => re.test(r[C.id] || "")) || [])[0]; if (!id) continue;
      ((out[d] = out[d] || {})[p] = out[d][p] || {})[id] = { longOI: C.lo >= 0 ? num(r[C.lo]) : null, shortOI: C.so >= 0 ? num(r[C.so]) : null, netOI: num(r[C.no]), netAmt: C.na >= 0 ? num(r[C.na]) : null, netTrade: C.nt >= 0 ? num(r[C.nt]) : null };
    }
    return out;
  }
  /** 依契約乘數換算成「大台約當口數」：大台 + 小台/4 + 微台/20（不直接加總不同商品口數）。
   * 任一「當日應有」的商品缺資料 → 回傳 null（不用部分商品冒充完整數值）；微台 2024-07-29 才上市，之前不列入。 */
  const TMF_LISTED = "2024-07-29";
  const expectedProds = d => (d && d < TMF_LISTED ? ["TX", "MTX"] : ["TX", "MTX", "TMF"]);
  const txEq = (day, id, d) => { if (!day) return null; let s = 0;
    for (const p of expectedProds(d)) { const v = day[p] && day[p][id] && day[p][id].netOI; if (v == null) return null; s += v * MULTS[p] / 200; }
    return Math.round(s); };

  /* ---------- 證交所三大法人買賣金額 BFI82U（JSON） ---------- */
  function tablesOf(j) {
    if (!j) return [];
    if (Array.isArray(j.tables)) return j.tables.filter(t => t && t.fields && t.data);
    const t = []; if (j.fields && j.data) t.push({ title: j.title || "", fields: j.fields, data: j.data });
    for (let k = 1; k <= 12; k++) if (j["fields" + k] && j["data" + k]) t.push({ title: j["subtitle" + k] || "", fields: j["fields" + k], data: j["data" + k] });
    return t;
  }
  function parseBFI82U(j) {
    if (!j || (j.stat && j.stat !== "OK")) return null;
    const t = tablesOf(j).find(x => x.fields.some(f => String(f).includes("差額"))); if (!t) throw new Error("BFI82U 格式跟預期不同");
    const fi = t.fields.findIndex(f => String(f).includes("差額")), out = { fini: 0, sitc: null, dealer: 0, total: null };
    let fAny = false, dAny = false;
    for (const r of t.data) {
      const name = String(r[0]), v = num(r[fi]); if (v == null) continue;
      if (/外資/.test(name)) { out.fini += v; fAny = true; } else if (/投信/.test(name)) out.sitc = v; else if (/自營/.test(name)) { out.dealer += v; dAny = true; } else if (/合計/.test(name)) out.total = v;
    }
    if (!fAny) out.fini = null; if (!dAny) out.dealer = null;
    return out;   // 單位：元
  }

  /* ---------- 證交所 MI_INDEX 漲跌證券數合計（JSON） ---------- */
  function parseBreadth(j) {
    if (!j || (j.stat && j.stat !== "OK")) return null;
    const t = tablesOf(j).find(x => /漲跌證券數/.test(x.title || "") || (x.data || []).some(r => /^上漲/.test(String(r[0])))); if (!t) throw new Error("MI_INDEX 找不到漲跌證券數合計");
    let ci = t.fields.findIndex(f => String(f).includes("股票")); if (ci < 0) ci = t.fields.findIndex(f => String(f).includes("整體")); if (ci < 0) ci = 1;
    const pick = re => { const r = t.data.find(x => re.test(String(x[0]))); if (!r) return [null, null]; const m = String(r[ci]).replace(/,/g, "").match(/(\d+)(?:\((\d+)\))?/); return m ? [+m[1], m[2] != null ? +m[2] : null] : [null, null]; };
    const [up, lu] = pick(/^上漲/), [dn, ld] = pick(/^下跌/), [flat] = pick(/^持平/), [none] = pick(/^未成交/), [nop] = pick(/^無比價/);
    if (up == null || dn == null) return null;
    return { up, down: dn, flat, limitUp: lu, limitDown: ld, noTrade: none, noPrice: nop, column: t.fields[ci] };
  }
  /* ---------- 證交所 MI_INDEX type=ALLBUT0999 每日收盤行情（個股），2026-12 實際查核欄位：
   * 證券代號、證券名稱、…、收盤價、漲跌(+/-)（HTML，如 <p style= color:red>+</p>；X＝不比價）、漲跌價差 …
   * 只保留一般股票（4 碼、首碼非 0，不含 ETF／特別股／權證），每檔存 [收盤價, 參考價]；參考價＝收盤 −（帶正負號的漲跌價差），
   * 用來偵測除權息／減資：參考價 ≠ 前一個交易日收盤 → 該日前的價格依比例還原。不比價（X）→ 參考價記 null。 */
  function parseStocks(j) {
    if (!j || (j.stat && j.stat !== "OK")) return null;
    const t = tablesOf(j).find(x => (x.fields || []).some(f => String(f).includes("證券代號")) && (x.fields || []).some(f => String(f).includes("收盤價")));
    if (!t) throw new Error("MI_INDEX 找不到每日收盤行情（個股）表");
    const F = t.fields.map(String), ic = F.indexOf("證券代號"), icl = F.indexOf("收盤價"), isg = F.findIndex(f => f.startsWith("漲跌(")), idf = F.indexOf("漲跌價差");
    if (ic < 0 || icl < 0 || isg < 0 || idf < 0) throw new Error("MI_INDEX 個股欄位跟預期不同");
    const out = {}; let n = 0;
    for (const r of t.data || []) {
      const code = String(r[ic]).trim(); if (!/^[1-9]\d{3}$/.test(code)) continue;
      const c = num(r[icl]); if (c == null || c <= 0) { out[code] = null; continue; }
      const sg = String(r[isg]).replace(/<[^>]*>/g, "").trim(), df = num(r[idf]);
      let ref = null;
      if (sg === "X") ref = null; else if (sg === "+" && df != null) ref = c - df; else if (sg === "-" && df != null) ref = c + df; else if (sg === "" && (df == null || df === 0)) ref = c;
      out[code] = [c, ref == null ? null : Math.round(ref * 1e4) / 1e4]; n++;
    }
    return n ? out : null;
  }
  /* 站上 MA20／MA60 的股票比例。stockDays: {date: parseStocks()}；gaps＝下載期間缺的交易日數（>0 時不計分）。
   * 價格依參考價還原除權息；最新一天沒成交、窗口內有缺值或不比價的個股排除並揭露檔數。 */
  function stockMA(stockDays, gaps) {
    const ds = Object.keys(stockDays || {}).filter(d => stockDays[d]).sort(), L = ds.length;
    const res = { days: L, date: L ? ds[L - 1] : null, gaps: gaps || 0, ma20: null, ma60: null };
    if (!L) return res;
    const last = stockDays[ds[L - 1]], codes = Object.keys(last).filter(k => last[k]);
    const acc = { 20: { above: 0, n: 0, skip: 0 }, 60: { above: 0, n: 0, skip: 0 } }; let adjusted = 0; const hl = { nh: 0, nl: 0, n: 0 };
    for (const code of codes) {
      const cl = []; let f = 1, laterRef, adj = false;   // 由新到舊
      for (let k = L - 1; k >= Math.max(0, L - 60); k--) {
        const x = stockDays[ds[k]][code];
        if (!x) { cl.push(null); continue; }
        if (laterRef === null) break;   // 較新一天不比價：更早的價格無法銜接，窗口到此為止
        if (laterRef !== undefined && Math.abs(laterRef / x[0] - 1) > 0.0005) { f *= laterRef / x[0]; adj = true; }
        cl.push(x[0] * f); laterRef = x[1];
      }
      if (adj) adjusted++;
      for (const n of [20, 60]) {
        if (L < n) continue;
        const w = cl.slice(0, n);
        if (w.length < n || w.some(v => v == null)) { acc[n].skip++; continue; }
        if (n === 60) { const pr = w.slice(1), hi = Math.max(...pr), lo = Math.min(...pr); hl.n++; if (w[0] > hi * (1 + 1e-9)) hl.nh++; else if (w[0] < lo * (1 - 1e-9)) hl.nl++; }
        const m = w.reduce((a, b) => a + b, 0) / n; acc[n].n++; if (w[0] > m * (1 + 1e-9)) acc[n].above++;   // 容許還原計算的浮點誤差
      }
    }
    for (const n of [20, 60]) if (L >= n && acc[n].n) res["ma" + n] = { pct: r1(100 * acc[n].above / acc[n].n), above: acc[n].above, n: acc[n].n, skip: acc[n].skip };
    if (L >= 60 && hl.n) res.nhnl = hl;   // 60 日新高／新低：最新收盤（還原後）高於／低於前 59 個交易日的所有收盤
    res.adjusted = adjusted; res.stocks = codes.length;
    return res;
  }
  const maScore = p => Math.round(clamp((p - 50) * 2, -100, 100));   // 線性：50%＝0、100%＝+100、0%＝−100（待驗證初始值）
  function maItem(key, label, w, SM, n) {
    if (!SM) return { key, label, w, score: null, reason: "尚未下載個股收盤資料（只在市場頁下載時計算）" };
    if (SM.gaps) return { key, label, w, score: null, reason: `個股資料缺 ${SM.gaps} 個交易日，請重新下載` };
    const x = SM["ma" + n];
    if (!x) return { key, label, w, score: null, reason: `個股資料只有 ${SM.days} 日，至少需要 ${n} 日` };
    return { key, label, w, score: maScore(x.pct), reason: `${SM.date} 上市股票 ${x.n} 檔中 ${x.above} 檔收盤在 MA${n} 之上（${x.pct}%）${x.skip ? `；${x.skip} 檔因停牌、新上市或不比價排除` : ""}` };
  }
  function nhnlItem(SM) {
    const key = "nhnl", label = "60 日新高／新低家數差異", w = 15;
    if (!SM) return { key, label, w, score: null, reason: "尚未下載個股收盤資料（只在市場頁下載時計算）" };
    if (SM.gaps) return { key, label, w, score: null, reason: `個股資料缺 ${SM.gaps} 個交易日，請重新下載` };
    const x = SM.nhnl; if (!x) return { key, label, w, score: null, reason: `個股資料只有 ${SM.days} 日，至少需要 60 日` };
    const t = x.nh + x.nl, score = t ? Math.round(100 * (x.nh - x.nl) / t * Math.min(1, t / 10)) : 0;   // 新高新低合計少於 10 檔時按比例縮小（待驗證初始值）
    return { key, label, w, score, reason: `${SM.date} 收盤創 60 日新高 ${x.nh} 檔、新低 ${x.nl} 檔（共 ${x.n} 檔可比）` };
  }
  function breadthAnalysis(days, bars, SM) {   // days: {date: parseBreadth()}；SM: stockMA() 結果（選填）
    const ds = Object.keys(days || {}).filter(d => days[d]).sort(); if (!ds.length) return { available: false, reason: "沒有漲跌家數資料" };
    let ad = 0; const S = ds.map(d => { const x = days[d], valid = x.up + x.down + (x.flat || 0); ad += x.up - x.down; return { d, ...x, ratio: valid ? x.up / valid : null, adl: ad }; });
    const i = S.length - 1, ratio = S.map(x => x.ratio), adl = S.map(x => x.adl), last = S[i];
    const r5 = ma(ratio, i, Math.min(5, S.length)), r20 = S.length >= 20 ? ma(ratio, i, 20) : null;
    const items = [
      { key: "ratio", label: "上漲股票比例及其趨勢", w: 20, score: r5 == null ? null : Math.round(clamp((r5 - 0.5) * 400, -100, 100) * (r20 == null ? 1 : 1) ), reason: r5 == null ? "資料不足" : `近 ${Math.min(5, S.length)} 日平均上漲比例 ${r1(r5 * 100)}%${r20 != null ? `，20 日 ${r1(r20 * 100)}%` : ""}` },
      { key: "adl", label: "騰落線趨勢", w: 25, score: S.length >= 10 ? (() => { const sl = adl[i] - adl[i - 9]; return Math.round(clamp(sl / (10 * 300), -1, 1) * 100); })() : null, reason: S.length >= 10 ? `近 10 日騰落線變化 ${adl[i] - adl[i - 9]}` : `只有 ${S.length} 日資料，至少需要 10 日` },
      maItem("ma20", "站上 MA20 股票比例", 25, SM, 20),
      maItem("ma60", "站上 MA60 股票比例", 15, SM, 60),
      nhnlItem(SM),
    ];
    // 廣度背離（只用騰落線 vs 指數 10 日方向）
    let divergence = null;
    if (bars && S.length >= 10) { const cl = {}; bars.forEach(b => { cl[b.d] = b.c; }); const a = cl[S[i - 9].d], b = cl[last.d];
      if (a != null && b != null) { const dpx = b - a, dad = adl[i] - adl[i - 9]; if (dpx > 0 && dad < 0) divergence = "指數上漲但騰落線下降：上漲集中在少數股票"; else if (dpx < 0 && dad > 0) divergence = "指數下跌但騰落線上升：市場廣度率先改善"; } }
    return { available: true, date: last.d, last, days: S.length, stockMA: SM || null, ma5Ratio: r2(r5 && r5 * 100), ma20Ratio: r2(r20 && r20 * 100), divergence, ...combine(items),
      series: S.map(x => ({ d: x.d, ratio: r1(x.ratio * 100), adl: x.adl, up: x.up, down: x.down })), note: "騰落線以已下載的第一天為 0 起算（相對值）；只含上市股票（證交所），未含上櫃" };
  }

  /* ---------- 籌碼評分 ---------- */
  function chipAnalysis(inst, bfi, oiA, bars) {
    const ds = Object.keys(inst || {}).sort(); if (!ds.length) return { available: false, reason: "沒有三大法人期貨資料" };
    const fini = ds.map(d => txEq(inst[d], "fini", d)), i = ds.length - 1, d = ds[i];
    const missingDays = ds.filter((x, k) => fini[k] == null);
    const c5 = chg(fini, i, 5), c10 = chg(fini, i, 10), c20 = chg(fini, i, 20);
    const ch5 = fini.map((_, k) => chg(fini, k, 5)), stC = stats(ch5, i), stL = stats(fini, i);
    // 共同截止日：期貨法人最新日期 d；現貨法人只取 ≤ d 的資料，且最後一筆必須就是 d，否則不納入評分
    const bd = Object.keys(bfi || {}).filter(x => x <= d && bfi[x] && bfi[x].fini != null).sort(), bv = bd.map(x => bfi[x].fini);
    const spotAligned = bd.length && bd[bd.length - 1] === d;
    const sumN = n => (bv.length >= n ? bv.slice(-n).reduce((a, c) => a + c, 0) : null);
    const s5 = sumN(5), s10 = sumN(10), s20 = sumN(20);
    const absAvg = bv.length >= 5 ? bv.reduce((a, c) => a + Math.abs(c), 0) / bv.length : null;
    const items = [
      { key: "futChange", label: "外資期貨淨部位變化", w: 35, score: fini[i] == null ? null : zScore(stC.z), reason: c5 == null ? "資料不足" : `近 5 日淨部位（大台約當）${c5 > 0 ? "+" : ""}${c5} 口，相對近一年 5 日變化的 Z-score ${stC.z ?? "—"}` },
      { key: "spotTrend", label: "外資現貨買賣超趨勢", w: 30, score: s5 == null || !absAvg || !spotAligned ? null : Math.round(clamp(s5 / (5 * absAvg), -1, 1) * 100),
        reason: s5 == null ? `只有 ${bv.length} 日證交所法人資料，至少需要 5 日` : !spotAligned ? `現貨法人最新日期 ${bd[bd.length - 1]} 與期貨法人 ${d} 不同，日期不一致不納入` : `近 5 日累計 ${r1(s5 / 1e8)} 億元（樣本 ${bv.length} 日，截至 ${d}）` },
      { key: "priceOi", label: "價格與 OI 關係", w: 20, score: oiA && oiA.available && oiA.date === d ? Math.round(oiA.classify.s * 100) : null,
        reason: !(oiA && oiA.available) ? "沒有未平倉資料" : oiA.date !== d ? `OI 日期 ${oiA.date} 與期貨法人 ${d} 不同，日期不一致不納入` : oiA.classify.text },
      { key: "level", label: "外資淨部位歷史位置", w: 15, score: stL.pct == null ? null : Math.round((stL.pct - 50) * 2), reason: stL.pct == null ? "資料不足 20 日" : `近 ${stL.n} 日百分位 ${stL.pct}%` },
    ];
    const day = inst[d], row = (p, id) => (day[p] && day[p][id]) || null;
    const mktOI = oiA && oiA.available ? oiA.oi : null, txFini = row("TX", "fini");
    return { available: true, date: d, ...combine(items),
      fini: { netTxEq: fini[i], chg1: chg(fini, i, 1), chg5: c5, chg10: c10, chg20: c20, ma5: r1(ma(fini, i, 5)), ma20: r1(ma(fini, i, 20)), pct252: stL.pct, z252: stL.z, samples: stL.n,
        txLongOI: txFini && txFini.longOI, txShortOI: txFini && txFini.shortOI, shareOfOI: mktOI && txFini && txFini.netOI != null ? r2(100 * txFini.netOI / mktOI) : null },
      byProduct: ["TX", "MTX", "TMF"].map(p => ({ product: p, mult: MULTS[p], dealer: row(p, "dealer"), sitc: row(p, "sitc"), fini: row(p, "fini") })),
      sitcTxEq: txEq(day, "sitc", d), dealerTxEq: txEq(day, "dealer", d),
      dates: { futInst: d, spotInst: bd.length ? bd[bd.length - 1] : null, oi: oiA && oiA.available ? oiA.date : null, cutoff: d },
      completeness: { expectedProducts: expectedProds(d), missingDays: missingDays.slice(-10), note: missingDays.length ? `有 ${missingDays.length} 天缺少部分商品，這些天的大台約當部位不計算（不是 0）` : null },
      spot: bd.length ? { date: bd[bd.length - 1], ...bfi[bd[bd.length - 1]], sum5: s5, sum10: s10, sum20: s20, days: bv.length } : null,
      series: ds.slice(-260).map((x, k, a) => ({ d: x, fini: fini[ds.length - a.length + k] })),
      note: "評分優先看外資淨部位「變化方向」，不單憑淨空單絕對數量判斷空頭；小台、微台依契約乘數換算為大台約當口數" };
  }

  /* ---------- 選擇權 PCR：期交所 pcRatioDown ---------- */
  function parsePcr(text) {
    const { head, rows } = csv(text); if (!head.length) return {};
    const C = { d: colOf(head, "日期"), pv: colOf(head, "賣權成交量"), cv: colOf(head, "買權成交量"), vr: colOf(head, "成交量比率"), po: colOf(head, "賣權未平倉"), co: colOf(head, "買權未平倉"), or: colOf(head, "未平倉量比率") };
    if (C.d < 0 || C.vr < 0 || C.or < 0) throw new Error("PCR CSV 欄位跟預期不同：" + head.join(","));
    const out = {}; for (const r of rows) { const d = isoOf(r[C.d]); if (d) out[d] = { putVol: num(r[C.pv]), callVol: num(r[C.cv]), volPcr: num(r[C.vr]), putOI: num(r[C.po]), callOI: num(r[C.co]), oiPcr: num(r[C.or]) }; }
    return out;
  }
  function pcrAnalysis(pcr) {
    const ds = Object.keys(pcr || {}).sort(); if (!ds.length) return { available: false, reason: "沒有 PCR 資料" };
    const o = ds.map(d => pcr[d].oiPcr), v = ds.map(d => pcr[d].volPcr), i = ds.length - 1, so = stats(o, i), sv = stats(v, i);
    return { available: true, date: ds[i], ...pcr[ds[i]], oiPcrPct252: so.pct, volPcrPct252: sv.pct, oiPcrMa5: r2(ma(o, i, 5)), samples: so.n,
      series: ds.slice(-260).map(d => ({ d, oiPcr: pcr[d].oiPcr, volPcr: pcr[d].volPcr })), note: "PCR（%）= 賣權 ÷ 買權；成交量 PCR 與未平倉量 PCR 分開呈現，不推定造市商 Gamma 或參與者方向" };
  }

  /* ---------- 外部市場（Yahoo Finance，非官方） ---------- */
  const EXT = [
    { sym: "^SOX", name: "費城半導體", group: "sox", dir: 1 }, { sym: "^NDX", name: "NASDAQ 100", group: "ndx", dir: 1 }, { sym: "TSM", name: "台積電 ADR", group: "tsm", dir: 1 },
    { sym: "^GSPC", name: "S&P 500", group: "spx", dir: 1 }, { sym: "^VIX", name: "美國 VIX", group: "vix", dir: -1 }, { sym: "DX-Y.NYB", name: "美元指數 DXY", group: "fx", dir: -1, neutralBand: true },
    { sym: "TWD=X", name: "USD/TWD", group: "fx", dir: -1, neutralBand: true }, { sym: "^TNX", name: "美 10 年期殖利率", group: "yield", dir: -1, neutralBand: true },
    { sym: "NVDA", name: "NVIDIA", group: null, dir: 1 }, { sym: "NQ=F", name: "NASDAQ 100 期貨", group: null, dir: 1 }, { sym: "ES=F", name: "S&P 500 期貨", group: null, dir: 1 },
  ];
  const EXT_W = { sox: 25, ndx: 15, tsm: 20, spx: 10, vix: 15, fx: 10, yield: 5 };
  const EXT_LABEL = { sox: "費城半導體指數", ndx: "NASDAQ 100", tsm: "台積電 ADR", spx: "S&P 500", vix: "VIX", fx: "美元及台幣匯率", yield: "美國公債殖利率" };
  /** y: Yahoo chart 結果簡化後 {meta:{regularMarketTime, currentTradingPeriod, exchangeTimezoneName, currency}, t:[秒], c:[收盤]}；nowMs：現在時間 */
  function extItem(def, y, nowMs) {
    if (!y || !y.t || !y.t.length) return { ...def, available: false };
    const pts = y.t.map((t, k) => [t, y.c[k]]).filter(p => p[1] != null); if (!pts.length) return { ...def, available: false };
    const per = y.meta && y.meta.currentTradingPeriod && y.meta.currentTradingPeriod.regular, nowS = nowMs / 1000;
    const open = !!(per && nowS >= per.start && nowS < per.end);
    // 時間對齊：盤中尚未收盤的那一根不納入評分
    const closed = open ? pts.slice(0, -1) : pts, c = closed.map(p => p[1]), i = c.length - 1;
    const pc = n => (i - n >= 0 ? r2(100 * (c[i] / c[i - n] - 1)) : null);
    const m20 = ma(c, i, 20), m20p = ma(c, i - 5, 20);
    const rets = []; for (let k = Math.max(1, i - 19); k <= i; k++) rets.push(Math.log(c[k] / c[k - 1]));
    const hv = rets.length >= 10 ? r1(100 * Math.sqrt(252 * rets.reduce((a, b) => a + b * b, 0) / rets.length)) : null;
    const lastT = (y.meta && y.meta.regularMarketTime) || pts[pts.length - 1][0];
    const sd = rets.length >= 10 ? Math.sqrt(rets.reduce((a, b) => a + b * b, 0) / rets.length) : null;
    let score = null, why = "";
    if (i >= 20) {
      const s1 = Math.sign(pc(1) || 0), s5 = Math.sign(pc(5) || 0), sT = m20p != null ? (c[i] > m20 && m20 > m20p ? 1 : c[i] < m20 && m20 < m20p ? -1 : 0) : 0;
      let raw = 0.4 * s1 + 0.3 * s5 + 0.3 * sT;
      if (def.neutralBand && sd) { const z5 = Math.log(c[i] / c[i - 5]) / (sd * Math.sqrt(5)); if (Math.abs(z5) < 1) { raw = 0; why = "5 日變動未超過 1 個標準差，判定中性"; } }
      score = Math.round(raw * def.dir * 100);
    }
    return { ...def, available: true, price: r2(open ? pts[pts.length - 1][1] : c[i]), closePrice: r2(c[i]), lastTime: lastT ? new Date(lastT * 1000).toISOString() : null, delayMin: lastT ? Math.round((nowS - lastT) / 60) : null,
      marketOpen: open, chg1: pc(1), chg5: pc(5), chg20: pc(20), ma20: r2(m20), ma20Dir: m20 == null || m20p == null ? null : m20 > m20p ? "上升" : m20 < m20p ? "下降" : "持平", hv20: hv, score, scoreNote: why,
      currency: y.meta && y.meta.currency, tz: y.meta && y.meta.exchangeTimezoneName };
  }
  function extAnalysis(list, nowMs) {
    // 組內來源缺漏 → 依可用比例降低該組有效權重；最後收盤距今超過 4 天（約一個長週末）視為過期，不納入正式評分
    const nowMs2 = nowMs || Date.now(), fresh = x => !x.lastTime || nowMs2 - Date.parse(x.lastTime) <= 4 * 864e5;
    const items = Object.keys(EXT_W).map(g => { const all = list.filter(x => x.group === g), its = all.filter(x => x.available && x.score != null && fresh(x)), stale = all.filter(x => x.available && !fresh(x));
      const w = all.length ? EXT_W[g] * its.length / all.length : EXT_W[g];
      return { key: g, label: EXT_LABEL[g], w: Math.round(w * 10) / 10, wFull: EXT_W[g], score: its.length ? Math.round(its.reduce((a, b) => a + b.score, 0) / its.length) : null,
        reason: (its.length ? its.map(x => `${x.name} ${x.score > 0 ? "+" : ""}${x.score}`).join("、") : "無資料") + (its.length < all.length ? `（組內 ${all.length} 項只用到 ${its.length} 項${stale.length ? "，" + stale.map(x => x.name).join("、") + " 資料過期" : ""}）` : "") }; });
    const R = combine(items); { const tw = items.reduce((a, b) => a + b.wFull, 0), aw = items.filter(x => x.score != null).reduce((a, b) => a + b.w, 0); R.coverage = tw ? Math.round(100 * aw / tw) : 0; R.formal = R.coverage >= 80; }
    R.items.find(x => x.key === "yield").reason += "（2 年期殖利率：Yahoo 沒有穩定代號，暫缺）";
    return { available: list.some(x => x.available), ...R, list, source: "Yahoo Finance（非官方、可能延遲，僅供參考）",
      note: "只採用已收盤的 K 棒計分（盤中未收盤的一根只顯示不計分）；費半、NASDAQ、台積電 ADR 高度相關，可能重複計分，待回測檢查；匯率與殖利率在變動不大時判定中性" };
  }

  /* ---------- 事件日曆 ---------- */
  // FOMC：聯準會 2026-11-12 公布的暫定時程（第二天美東 14:00 公布利率決策＝台灣隔日凌晨）；2027-10-26～27 會議不做利率決策
  const FOMC = [["2026-12-09", "FOMC 利率決策"], ["2027-01-27", "FOMC 利率決策"], ["2027-03-17", "FOMC 利率決策"], ["2027-04-28", "FOMC 利率決策"], ["2027-06-09", "FOMC 利率決策"],
    ["2027-07-28", "FOMC 利率決策"], ["2027-09-15", "FOMC 利率決策"], ["2027-10-27", "FOMC 策略會議（不做利率決策）"], ["2027-11-17", "FOMC 利率決策"], ["2028-01-26", "FOMC 利率決策"]];
  function parseUserEvents(text) { return String(text || "").split(/[;\n；]/).map(s => s.trim()).map(s => { const m = s.match(/^(\d{4}-\d{2}-\d{2})\s+(.+)$/); return m ? { date: m[1], name: m[2].trim(), source: "使用者自訂" } : null; }).filter(Boolean); }
  function events(today, userText, horizon = 60) {
    const out = [], end = new Date(Date.parse(today) + horizon * 864e5).toISOString().slice(0, 10);
    for (let k = 0; k < 4; k++) { const dt = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1 + k, 1)), ym = dt.toISOString().slice(0, 7).replace("-", ""), s = thirdWed(ym);
      if (s >= today && s <= end) out.push({ date: s, name: `台指期 ${ym} 月合約結算`, source: "依每月第三個星期三計算（遇休市順延，請以期交所公告為準）" }); }
    FOMC.forEach(([d, n]) => { if (d >= today && d <= end) out.push({ date: d, name: n, source: "聯準會暫定時程（美東 14:00 公布，約台灣隔日 03:00，夏令 02:00）" }); });
    parseUserEvents(userText).forEach(e => { if (e.date >= today && e.date <= end) out.push(e); });
    return out.sort((a, b) => (a.date < b.date ? -1 : 1)).map(e => ({ ...e, daysLeft: Math.round((Date.parse(e.date) - Date.parse(today)) / 864e5), risk: Math.round((Date.parse(e.date) - Date.parse(today)) / 864e5) <= 2 ? "事件臨近：波動可能放大，留意部位大小" : null }));
  }

  return { VERSION, num, isoOf, csv, stats, thirdWed, settleInfo, oiSeries, oiAnalysis, priceOiClass, basisAnalysis, parseFutInst, txEq, parseBFI82U, parseBreadth, breadthAnalysis, parseStocks, stockMA,
    chipAnalysis, parsePcr, pcrAnalysis, EXT, EXT_W, extItem, extAnalysis, FOMC, parseUserEvents, events, combine };
})();
if (typeof module !== "undefined" && module.exports) module.exports = Market;

/* 實際持倉（使用者手動確認的成交）— 純函式：驗證、遷移、新增、修改、加碼、減碼、平倉、匯出匯入。
 * 這個模組只處理資料；讀寫瀏覽器儲存在網頁端做（含寫入後讀回驗證）。
 * 任何評價或建議都不會呼叫這裡的函式改動成交紀錄：只有使用者在畫面上按「確認」才會。 */
const Positions = (() => {
  const SCHEMA = 1, PRODUCTS = { TXF: 200, MXF: 50, TMF: 10 }, isNum = v => typeof v === "number" && isFinite(v);
  const r2 = v => Math.round(v * 100) / 100;
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const empty = () => ({ schema: SCHEMA, positions: [], history: [], updatedAt: null });

  /** 驗證一筆持倉；回傳錯誤訊息陣列（空陣列＝合格） */
  function validate(p) {
    const e = [];
    if (!p || typeof p !== "object") return ["持倉資料格式錯誤"];
    if (!PRODUCTS[p.product]) e.push("商品必須是 TXF、MXF 或 TMF");
    if (p.contract != null && p.contract !== "" && !/^\d{6}$/.test(String(p.contract))) e.push("合約月份要寫成 6 位數，例如 202612");
    if (p.side !== "long" && p.side !== "short") e.push("方向必須是多單或空單");
    if (!Number.isInteger(p.lots) || p.lots < 1) e.push("口數必須是 1 以上的整數");
    if (!isNum(p.avg) || p.avg <= 0) e.push("成交均價必須是正數");
    if (!p.openedAt || isNaN(Date.parse(p.openedAt))) e.push("進場時間格式錯誤");
    const st = p.stop || {};
    for (const k of ["initial", "current"]) if (st[k] != null && (!isNum(st[k]) || st[k] <= 0)) e.push(`停損（${k === "initial" ? "初始" : "目前"}）必須是正數或空白`);
    if (st.currentSince != null && isNaN(Date.parse(st.currentSince))) e.push("停損生效時間格式錯誤");
    if (st.log != null && (!Array.isArray(st.log) || st.log.some(x => !x || !isNum(x.price) || x.price <= 0 || isNaN(Date.parse(x.since)) || (x.until != null && isNaN(Date.parse(x.until)))))) e.push("停損異動紀錄格式錯誤");
    if (st.method === "atr" && (!isNum(st.atr) || st.atr <= 0 || !isNum(st.atrMult) || st.atrMult <= 0)) e.push("ATR 停損需要保存當時採用的 ATR 與倍數");
    if (p.entryRule != null && !["score", "cross", "manual"].includes(p.entryRule)) e.push("進場依據必須是評分達標、評分負轉正或自行判斷");
    if (p.entryRule === "cross" && p.entryScore != null && !isNum(p.entryScore)) e.push("負轉正的進場評分必須是數字");
    if (p.side === "long" && isNum(st.initial) && st.initial >= p.avg) e.push("多單的初始停損應低於成交均價");
    if (p.side === "short" && isNum(st.initial) && st.initial <= p.avg) e.push("空單的初始停損應高於成交均價");
    return e;
  }
  function validateStore(s) {
    if (!s || typeof s !== "object" || !Array.isArray(s.positions) || !Array.isArray(s.history)) return ["備份檔格式錯誤"];
    const e = []; s.positions.forEach((p, k) => validate(p).forEach(x => e.push(`第 ${k + 1} 筆持倉：${x}`))); return e;
  }
  /** 版本遷移：v3.5 以前只存 {side, avg, lots, date, atr, contract}（taifex_pos）；沒有的欄位保留空白並標示，不推測 */
  function migrate(raw, oldPos, ctx = {}) {
    if (raw && raw.schema === SCHEMA) return { store: raw, migrated: false };
    const st = empty();
    if (oldPos && (oldPos.side === "long" || oldPos.side === "short") && isNum(+oldPos.avg)) {
      st.positions.push({ id: uid(), product: ctx.product || "TMF", contract: oldPos.contract || null, side: oldPos.side, lots: Math.max(1, Math.round(+oldPos.lots || 1)), avg: +oldPos.avg,
        openedAt: oldPos.date ? oldPos.date + "T00:00:00+08:00" : new Date().toISOString(), openedAtKnown: !!oldPos.date,
        stop: { initial: null, current: null, method: isNum(+oldPos.atr) && +oldPos.atr > 0 ? "atr" : "none", atr: isNum(+oldPos.atr) && +oldPos.atr > 0 ? +oldPos.atr : null, atrMult: null, atrSource: oldPos.atr ? "舊版補登" : null },
        fills: [], updatedAt: new Date().toISOString(), migratedFrom: "v3.5 taifex_pos", needsReview: "從舊版轉入：請確認商品、進場時間與停損" });
    }
    return { store: st, migrated: true };
  }
  /** 停損異動紀錄（v4.3）：[{ price, since, until, reason, at }]，until＝null 表示目前生效。
   *  舊資料沒有紀錄時，用 current＋currentSince 組成一筆（legacy），不改寫已保存的資料。 */
  function stopLog(p) {
    const st = p && p.stop || {};
    if (Array.isArray(st.log) && st.log.length) return st.log;
    return isNum(st.current) && st.currentSince ? [{ price: st.current, since: st.currentSince, until: null, reason: "舊資料（只有目前停損與生效時間）", legacy: true }] : [];
  }
  /** 停損改變時：結束目前生效的紀錄、加入新紀錄（最多保留 200 筆） */
  function logStop(stop, oldLog, now, reason) {
    const log = (oldLog || []).map(x => ({ ...x })).filter(x => !x.legacy || isNum(x.price));
    const cur = log.length ? log[log.length - 1] : null, since = stop.currentSince || now;
    if (cur && cur.until == null && (cur.price !== stop.current || cur.since !== since)) cur.until = since;
    if (isNum(stop.current) && (!cur || cur.until != null)) log.push({ price: stop.current, since, until: null, reason: reason || "修改停損", at: now });
    for (const x of log) delete x.legacy;
    return log.slice(-200);
  }
  const touch = (st, now) => { st.updatedAt = now || new Date().toISOString(); return st; };
  const clone = o => JSON.parse(JSON.stringify(o));

  /** 新增持倉（使用者確認實際成交後）。stop：{method, initial, atr, atrMult, atrSource}；current 預設等於 initial */
  function open(store, p, meta = {}) {
    const st = clone(store), now = meta.now || new Date().toISOString();
    const pos = { id: uid(), product: p.product, contract: p.contract || null, side: p.side, lots: p.lots, avg: p.avg, openedAt: p.openedAt, openedAtKnown: true,
      stop: { method: p.stop && p.stop.method || "none", initial: p.stop && isNum(p.stop.initial) ? p.stop.initial : null, current: p.stop && isNum(p.stop.current) ? p.stop.current : (p.stop && isNum(p.stop.initial) ? p.stop.initial : null),
        atr: p.stop && isNum(p.stop.atr) ? p.stop.atr : null, atrMult: p.stop && isNum(p.stop.atrMult) ? p.stop.atrMult : null, atrSource: p.stop && p.stop.atrSource || null },
      entryRule: p.entryRule || null, entryScore: isNum(p.entryScore) ? p.entryScore : null,
      fills: [{ type: "open", time: p.openedAt, lots: p.lots, price: p.avg }], updatedAt: now, paramsVersion: meta.paramsVersion || null, strategyVersion: meta.strategyVersion || null };
    // 停損生效時間（v4.2）：開倉時設定的停損從成交時間起生效
    pos.stop.currentSince = isNum(pos.stop.current) ? (p.stop && p.stop.currentSince) || p.openedAt : null;
    pos.stop.log = isNum(pos.stop.current) ? [{ price: pos.stop.current, since: pos.stop.currentSince, until: null, reason: "建立持倉", at: now }] : [];
    const err = validate(pos); if (err.length) return { error: err };
    if (meta.single !== false && st.positions.length) return { error: ["目前已有一筆持倉；同時保存多筆持倉的規則還沒確定，請先平倉或修改現有持倉"] };
    st.positions.push(pos); return { store: touch(st, now), position: pos };
  }
  /** 修改（更正輸入錯誤）：直接覆寫欄位，保留成交明細並記下修改時間 */
  function edit(store, id, changes, meta = {}) {
    const st = clone(store), k = st.positions.findIndex(x => x.id === id); if (k < 0) return { error: ["找不到這筆持倉"] };
    const now = meta.now || new Date().toISOString(), p = { ...st.positions[k], ...changes, stop: { ...st.positions[k].stop, ...(changes.stop || {}) }, updatedAt: now };
    // 停損價格改變時記錄生效時間（未指定就用現在）；停損只檢查生效之後，不追溯套用
    const oldCur = st.positions[k].stop ? st.positions[k].stop.current : null;
    if (changes.stop && changes.stop.currentSince) p.stop.currentSince = changes.stop.currentSince;   // 使用者指定生效時間
    else if (changes.stop && "current" in changes.stop && changes.stop.current !== oldCur) p.stop.currentSince = isNum(p.stop.current) ? now : null;
    if (!isNum(p.stop.current)) p.stop.currentSince = null;
    // 停損價格或生效時間有變動 → 寫入異動紀錄（舊資料第一次修改時，把原本的停損補成一筆紀錄）
    const old = st.positions[k], oldLog = stopLog(old);
    if ((old.stop || {}).current !== p.stop.current || (old.stop || {}).currentSince !== p.stop.currentSince) p.stop.log = logStop(p.stop, oldLog, now, meta.stopReason);
    else if (!Array.isArray(p.stop.log)) p.stop.log = oldLog.map(x => { const y = { ...x }; delete y.legacy; return y; });
    delete p.needsReview;
    const err = validate(p); if (err.length) return { error: err };
    st.positions[k] = p; return { store: touch(st, now), position: p };
  }
  /** 加碼：口數相加、均價按口數加權；停損不自動調整（規則未定），標示需要確認 */
  function add(store, id, lots, price, time, meta = {}) {
    const st = clone(store), k = st.positions.findIndex(x => x.id === id); if (k < 0) return { error: ["找不到這筆持倉"] };
    if (!Number.isInteger(lots) || lots < 1) return { error: ["加碼口數必須是 1 以上的整數"] }; if (!isNum(price) || price <= 0) return { error: ["加碼成交價必須是正數"] };
    const p = st.positions[k], now = meta.now || new Date().toISOString();
    p.avg = r2((p.avg * p.lots + price * lots) / (p.lots + lots)); p.lots += lots; p.fills.push({ type: "add", time: time || now, lots, price }); p.updatedAt = now;
    p.stopReview = "加碼後停損沒有自動調整（規則尚未確定），請確認是否沿用原停損";
    return { store: touch(st, now), position: p };
  }
  /** 減碼／平倉：均價不變，已實現損益寫入紀錄；口數歸零即平倉並移出持倉清單 */
  function reduce(store, id, lots, price, time, meta = {}) {
    const st = clone(store), k = st.positions.findIndex(x => x.id === id); if (k < 0) return { error: ["找不到這筆持倉"] };
    const p = st.positions[k]; if (!Number.isInteger(lots) || lots < 1 || lots > p.lots) return { error: [`減碼口數必須是 1～${p.lots} 的整數`] };
    if (!isNum(price) || price <= 0) return { error: ["成交價必須是正數"] };
    const now = meta.now || new Date().toISOString(), side = p.side === "long" ? 1 : -1, pts = r2((price - p.avg) * side), before = clone(p);
    const rec = { id: uid(), posId: p.id, type: lots === p.lots ? "平倉" : "減碼", product: p.product, contract: p.contract, side: p.side, lots, entryAvg: p.avg, exitPrice: price,
      openedAt: p.openedAt, time: time || now, pnlPts: pts, pnlNT: Math.round(pts * PRODUCTS[p.product] * lots), note: meta.note || "", costNote: "未扣手續費與交易稅", before };   // before：操作前的持倉快照，供「復原」用
    p.fills.push({ type: "reduce", time: time || now, lots, price }); p.lots -= lots; p.updatedAt = now;
    if (p.lots === 0) { st.positions.splice(k, 1); rec.fills = p.fills; rec.stop = p.stop; }
    st.history.push(rec); return { store: touch(st, now), record: rec, closed: p.lots === 0 };
  }
  /** 復原一筆減碼／平倉紀錄（使用者按了才執行）：持倉回到操作前的狀態，並刪除這筆紀錄。
   *  只能復原該持倉「最後一筆」紀錄；平倉復原時不能已有其他持倉。舊紀錄沒有快照時，用紀錄裡的成交明細與停損重建，缺的欄位標示需要確認，不推測。 */
  function undoRecord(store, recId, meta = {}) {
    const st = clone(store), k = st.history.findIndex(r => r.id === recId); if (k < 0) return { error: ["找不到這筆紀錄"] };
    const rec = st.history[k], now = meta.now || new Date().toISOString();
    if (st.history.slice(k + 1).some(r => r.posId === rec.posId)) return { error: ["這筆持倉之後還有其他紀錄，請從最新的一筆開始復原"] };
    const pi = st.positions.findIndex(x => x.id === rec.posId);
    let pos;
    if (pi >= 0) {   // 減碼：持倉還在 → 口數加回、移除那筆成交
      if (rec.before) pos = clone(rec.before);
      else { pos = clone(st.positions[pi]); pos.lots += rec.lots; const f = pos.fills.map(x => x.type === "reduce" && x.lots === rec.lots && x.price === rec.exitPrice).lastIndexOf(true); if (f >= 0) pos.fills.splice(f, 1); }
      pos.updatedAt = now; st.positions[pi] = pos;
    } else {        // 平倉：重新建立持倉
      if (st.positions.length) return { error: ["目前已有一筆持倉，無法同時復原另一筆；請先處理現有持倉"] };
      if (rec.before) pos = clone(rec.before);
      else {
        const fills = Array.isArray(rec.fills) ? clone(rec.fills) : [{ type: "open", time: rec.openedAt, lots: rec.lots, price: rec.entryAvg }];
        const f = fills.map(x => x.type === "reduce").lastIndexOf(true); if (f >= 0) fills.splice(f, 1);
        pos = { id: rec.posId || uid(), product: rec.product, contract: rec.contract || null, side: rec.side, lots: rec.lots, avg: rec.entryAvg, openedAt: rec.openedAt, openedAtKnown: true,
          stop: rec.stop ? clone(rec.stop) : { method: "none", initial: null, current: null, atr: null, atrMult: null, atrSource: null, currentSince: null },
          entryRule: null, entryScore: null, fills, needsReview: "由平倉紀錄復原：舊紀錄沒有保存進場依據，請按「修改」確認進場依據與停損" };
      }
      pos.updatedAt = now; st.positions.push(pos);
    }
    const err = validate(pos); if (err.length) return { error: err };
    st.history.splice(k, 1); return { store: touch(st, now), position: pos };
  }
  /** 刪除一筆紀錄（只刪紀錄，不改持倉；例如重複或輸入錯誤的紀錄） */
  function deleteRecord(store, recId, meta = {}) {
    const st = clone(store), k = st.history.findIndex(r => r.id === recId); if (k < 0) return { error: ["找不到這筆紀錄"] };
    const rec = st.history.splice(k, 1)[0]; return { store: touch(st, meta.now), record: rec };
  }
  function exportJSON(store) { return JSON.stringify({ app: "taifex", kind: "positions-backup", exportedAt: new Date().toISOString(), ...store }, null, 1); }
  function importJSON(text) {
    let o; try { o = JSON.parse(text); } catch (e) { return { error: ["不是有效的 JSON"] }; }
    if (o.kind && o.kind !== "positions-backup") return { error: ["這不是持倉備份檔"] };
    const st = { schema: o.schema, positions: o.positions, history: o.history, updatedAt: o.updatedAt };
    if (st.schema !== SCHEMA) return { error: [`備份版本 ${st.schema} 與目前版本 ${SCHEMA} 不同`] };
    const err = validateStore(st); if (err.length) return { error: err };
    return { store: st };
  }
  /** 給評價引擎的持倉輸入（唯讀轉換） */
  function toEngine(p) {
    if (!p) return null;
    return { side: p.side, avg: p.avg, lots: p.lots, date: p.openedAtKnown === false ? null : String(p.openedAt).slice(0, 10), atr: p.stop && p.stop.atr, contract: p.contract,
      stopInitial: p.stop && p.stop.initial, stopCurrent: p.stop && p.stop.current, stopSince: p.stop && p.stop.currentSince || null, stopLog: stopLog(p), product: p.product, entryRule: p.entryRule || null, entryScore: isNum(p.entryScore) ? p.entryScore : null };
  }
  return { SCHEMA, PRODUCTS, empty, validate, validateStore, migrate, open, edit, add, reduce, undoRecord, deleteRecord, exportJSON, importJSON, toEngine, stopLog };
})();
if (typeof module !== "undefined" && module.exports) module.exports = Positions;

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


return { Engine, Backtest, Indicators, Market, Levels, Positions, Eval4, Research };
}
const { Engine, Backtest, Indicators, Market, Levels, Positions, Eval4, Research } = __core();
const CORE_JS = "const { Engine, Backtest, Indicators, Market, Levels, Positions, Eval4, Research } = (" + __core.toString() + ")();";

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const MULT = { TXF: 200, MXF: 50, TMF: 10 };
const NAME = { TXF: "台指期（大台）", MXF: "小型台指（小台）", TMF: "微型台指（微台）" };
const DAILY_ID = { TXF: "TX", MXF: "MTX", TMF: "TMF" };
const SRC_QUOTE = "臺灣期貨交易所 mis.taifex.com.tw 即時行情";
const SRC_DAILY = "臺灣期貨交易所每日交易行情（近月合約回溯調整）";

const num = v => {
  if (v === null || v === undefined || v === "" || v === "-" || v === "--") return null;
  const x = parseFloat(String(v).replace(/,/g, ""));
  return isNaN(x) ? null : x;
};
const tpe = () => new Date(Date.now() + 8 * 3600e3);
const json = (o, status = 200) => new Response(JSON.stringify(o, null, 1), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" } });

/* ---------- 即時報價 ---------- */
async function taifexQuoteRaw(product, session) {
  const r = await fetch("https://mis.taifex.com.tw/futures/api/getQuoteList", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": UA, "accept": "application/json, text/plain, */*",
      "origin": "https://mis.taifex.com.tw", "referer": "https://mis.taifex.com.tw/futures/" },
    body: JSON.stringify({ MarketType: session === "night" ? "1" : "0", SymbolType: "F", KindID: "1", CID: product,
      ExpireMonth: "", RowSize: "全部", PageNo: "", SortColumn: "", AscDesc: "A" }) });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}
function parseQuote(raw, product) {
  const rows = ((raw || {}).RtData || {}).QuoteList || [];
  let spot = null; const futs = [];
  for (const r of rows) {
    const sid = String(r.SymbolID || "");
    if (sid.endsWith("-S")) { spot = num(r.CLastPrice); continue; }
    if (sid.includes("/") || !sid.startsWith(product)) continue;
    const last = num(r.CLastPrice); if (last === null) continue;
    futs.push({ symbol: sid, name: r.DispCName || sid, price: last, ref: num(r.CRefPrice), open: num(r.COpenPrice),
      high: num(r.CHighPrice), low: num(r.CLowPrice), bid: num(r.CBestBidPrice), ask: num(r.CBestAskPrice),
      volume: num(r.CTotalVolume) || 0, time: r.CTime || "", date: r.CDate || "" });
  }
  if (!futs.length) return [null, spot];
  return [futs.reduce((a, b) => (b.volume > a.volume ? b : a)), spot];
}
/**
 * 加權指數：1) 證交所盤中即時（有成交價才用）2) 證交所「每日市場成交資訊」最近交易日收盤（月初遇假日往前查上月）3) Yahoo ^TWII。
 * 回傳 { price, date: "YYYY-MM-DD", time, kind: "即時"|"收盤", source }。
 */
async function twseSpot() {
  const errs = [];
  try {
    const r = await fetch("https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=tse_t00.tw&json=1&delay=0", {
      headers: { "user-agent": UA, "referer": "https://mis.twse.com.tw/stock/index.jsp" } });
    const a = ((await r.json()).msgArray || [])[0] || {}, z = num(a.z), d = /^\d{8}$/.test(a.d || "") ? `${a.d.slice(0, 4)}-${a.d.slice(4, 6)}-${a.d.slice(6)}` : null;
    if (z !== null && d) return { price: z, date: d, time: a.t || null, kind: Engine.marketState(Date.now()) === "day_open" ? "即時" : "收盤", source: "證交所即時行情" };
  } catch (e) { errs.push("即時：" + e.message); }
  try {
    const now = tpe();
    for (let k = 0; k < 2; k++) {
      const m = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1)), ym = m.toISOString().slice(0, 7).replace("-", "");
      const r = await fetch(`https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date=${ym}01&response=json`, { headers: { "user-agent": UA } });
      const d = await r.json(), fi = (d.fields || []).findIndex(f => String(f).includes("加權")), rows = d.data || [];
      if (d.stat && d.stat !== "OK" && !rows.length) continue;
      if (fi >= 0 && rows.length) {
        const last = rows[rows.length - 1], [y, mo, da] = String(last[0]).split("/").map(x => parseInt(x, 10));
        const price = num(last[fi]);
        if (price !== null) return { price, date: `${y + 1911}-${String(mo).padStart(2, "0")}-${String(da).padStart(2, "0")}`, time: null, kind: "收盤", source: "證交所每日市場成交資訊" };
      }
    }
    errs.push("每日市場成交資訊：沒有資料");
  } catch (e) { errs.push("每日市場成交資訊：" + e.message); }
  try {
    const r = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?interval=1d&range=5d", { headers: { "user-agent": UA } });
    const res = (await r.json()).chart.result[0], cl = res.indicators.quote[0].close;
    for (let i = cl.length - 1; i >= 0; i--) if (cl[i] != null)
      return { price: Math.round(cl[i] * 100) / 100, date: new Date(res.timestamp[i] * 1000 + 8 * 3600e3).toISOString().slice(0, 10), time: null, kind: "收盤", source: "Yahoo（備援）" };
  } catch (e) { errs.push("Yahoo：" + e.message); }
  throw new Error(errs.join("；"));
}
const productOf = url => (MULT[url.searchParams.get("product")] ? url.searchParams.get("product") : "TXF");
const YCACHE = { at: 0, html: null, cool: 0 };
async function getQuote(product, sessionPref, primary) {
  const now = Date.now(), session = Engine.pickSession(sessionPref, now), yFirst = primary !== "taifex";
  const out = { product, productName: NAME[product], multiplier: MULT[product], session, marketState: Engine.marketState(now),
    timezone: Engine.TZ, source: SRC_QUOTE, fetchedAt: tpe().toISOString().slice(11, 19), fetchedAtISO: new Date(now).toISOString(),
    errors: [], quote: null, spot: null, primary: yFirst ? "yahoo" : "taifex" };
  // Yahoo 股市「台指期近一」網頁（使用者指定為主要即時報價；只有大台近月，依它自己的資料時間歸到日盤或夜盤）
  const tryYahoo = async () => {
    try {
      // 同一個 Worker 執行個體 3 秒內共用同一份 Yahoo 網頁（多台裝置同時更新時不重複抓）；被 Yahoo 限流（429／403）時暫停 60 秒改用期交所
      if (YCACHE.cool > Date.now()) throw new Error(`Yahoo 暫時限流，${Math.ceil((YCACHE.cool - Date.now()) / 1000)} 秒後再試`);
      let html = YCACHE.at > Date.now() - 3000 ? YCACHE.html : null;
      if (!html) { const r = await fetch("https://tw.stock.yahoo.com/future/WTX%26", { headers: { "user-agent": UA, "accept-language": "zh-TW" } });
        if (r.status === 429 || r.status === 403) { YCACHE.cool = Date.now() + 60e3; throw new Error("HTTP " + r.status + "（被限流，暫停 60 秒）"); }
        if (!r.ok) throw new Error("HTTP " + r.status); html = await r.text(); YCACHE.html = html; YCACHE.at = Date.now(); }
      const y = Engine.parseYahooFut(html, product);
      if (!y) throw new Error("頁面格式無法解析");
      out.quote = y; out.fallback = !yFirst;
      if (!yFirst) out.errors.push(`期交所即時行情連不上，改用 Yahoo 股市台指期近一（資料時間 ${y.date.slice(4, 6)}/${y.date.slice(6)} ${y.time.slice(0, 2)}:${y.time.slice(2, 4)}${y.yahooState ? "，" + y.yahooState : ""}）`);
    } catch (e) { out.errors.push(`Yahoo 股市報價失敗：${e.message}${yFirst ? "，改用期交所" : ""}`); }
  };
  // 期交所即時行情（mis.taifex.com.tw）
  const tryTaifex = async () => {
    try {
      const [q, spot] = parseQuote(await taifexQuoteRaw(product, session), product);
      if (q) { out.quote = q; out.fallback = yFirst; } out.spot = spot;
      if (!q) out.errors.push("期交所沒有回傳可用報價（可能尚未開盤或休市）");
    } catch (e) { out.errors.push("期交所即時行情連線失敗：" + e.message); }
  };
  if (yFirst) { await tryYahoo(); if (!out.quote) await tryTaifex(); }
  else { await tryTaifex(); if (!out.quote) await tryYahoo(); }
  // 另一個時段的報價（全日 K 需要同時知道日盤與夜盤）：只在期交所連得上時才問，避免浪費請求
  const other = session === "day" ? "night" : "day";
  if (out.quote && !out.quote.yahoo) {
    try { out.other = { session: other, quote: parseQuote(await taifexQuoteRaw(product, other), product)[0] }; }
    catch (e) { out.other = { session: other, quote: null, error: e.message }; }
  } else out.other = { session: other, quote: null };
  // 備援 2：期交所每日行情（www.taifex.com.tw）最近一筆已公布的收盤（夜盤比日盤新就用夜盤）
  if (!out.quote || !(out.other && out.other.quote)) {
    try {   // 備援 2
      const today = tpe().toISOString().slice(0, 10), raw = {};
      for (const [a, b] of Engine.monthRanges(Engine.addDays(today, -20), today)) Object.assign(raw, Engine.parseDailyCsv(decodeBig5(await dailyRaw(DAILY_ID[product], a.replace(/-/g, "/"), b.replace(/-/g, "/")))));
      const fb = Engine.quoteFromDaily(raw, product);
      if (fb) {
        if (!out.quote) { out.quote = fb.latest; out.fallback = true; out.errors.push(`已改用備援：期交所每日行情最近一筆${out.quote.time === "050000" ? "夜盤" : "日盤"}收盤價（${out.quote.date.slice(4, 6)}/${out.quote.date.slice(6)}），不是即時價`); }
        if (out.other && !out.other.quote) out.other.quote = out.other.session === "night" ? fb.night || null : fb.day;
      }
    } catch (e) { out.errors.push("備援（每日行情）也失敗：" + e.message); }
  }
  // 加權指數以證交所為準（期交所報價列裡的現貨價只在都抓不到時備用）
  const taifexSpot = out.spot;
  try { out.spotInfo = await twseSpot(); out.spot = out.spotInfo.price; }
  catch (e) {
    if (taifexSpot !== null) out.spotInfo = { price: taifexSpot, date: null, time: null, kind: "即時", source: "期交所行情" };
    else out.errors.push("加權指數抓取失敗：" + e.message);
  }
  if (out.quote) { const t = String(out.quote.time).padStart(6, "0"), d = String(out.quote.date);
    out.dataTime = /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}+08:00` : null; }
  return out;
}

/* ---------- 日 K ---------- */
async function dailyRaw(cid, start, end) {
  const body = new URLSearchParams({ down_type: "1", commodity_id: cid, commodity_id2: "", queryStartDate: start, queryEndDate: end });
  const r = await fetch("https://www.taifex.com.tw/cht/3/futDataDown", { method: "POST", body,
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": UA, "referer": "https://www.taifex.com.tw/cht/3/futDailyMarketView" } });
  if (!r.ok) throw new Error("期交所 HTTP " + r.status);
  return r.arrayBuffer();
}
// Big5 解碼：執行環境不支援 big5 時，以位元組比對把需要的欄位名稱換回中文
const B5 = [["\xa5\xe6\xa9\xf6\xa4\xe9\xb4\xc1", "交易日期"], ["\xa8\xec\xb4\xc1\xa4\xeb\xa5\xf7", "到期月份"], ["\xb6\x7d\xbd\x4c\xbb\xf9", "開盤價"],
  ["\xb3\xcc\xb0\xaa\xbb\xf9", "最高價"], ["\xb3\xcc\xa7\x43\xbb\xf9", "最低價"], ["\xa6\xac\xbd\x4c\xbb\xf9", "收盤價"], ["\xa6\xa8\xa5\xe6\xb6\x71", "成交量"],
  ["\xa5\xe6\xa9\xf6\xae\xc9\xac\x71", "交易時段"], ["\xbd\x4c\xab\xe1", "盤後"], ["\xa4\x40\xaf\xeb", "一般"], ["\xac\x64\xb5\x4c\xb8\xea\xae\xc6", "查無資料"],
  ["\xa5\xbc\xa8\x52\xbe\x50\xab\xb4\xac\xf9\xbc\xc6", "未沖銷契約數"], ["\xb5\xb2\xba\xe2\xbb\xf9", "結算價"]];
function decodeBig5(buf, forceFallback) {
  if (!forceFallback) { try { return new TextDecoder("big5").decode(buf); } catch (e) { /* fall through */ } }
  const u8 = new Uint8Array(buf); let s = "";
  for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192));
  for (const [b, w] of B5) s = s.split(b).join(w);
  return s;
}

/* ---------- 多維度市場資料來源（白名單；不是開放代理） ---------- */
const T3 = {   // 期交所「依日期」下載：POST queryStartDate/queryEndDate（yyyy/mm/dd）
  fut: { url: "https://www.taifex.com.tw/cht/3/futContractsDateDown", extra: { commodityId: "" }, ref: "https://www.taifex.com.tw/cht/3/futContractsDate", verified: false },
  opt: { url: "https://www.taifex.com.tw/cht/3/callsAndPutsDateDown", extra: { commodityId: "TXO" }, ref: "https://www.taifex.com.tw/cht/3/callsAndPutsDate", verified: true },
  pcr: { url: "https://www.taifex.com.tw/cht/3/pcRatioDown", extra: {}, ref: "https://www.taifex.com.tw/cht/3/pcRatio", verified: true },
};
async function taifex3Raw(kind, start, end) {
  const t = T3[kind]; const body = new URLSearchParams({ queryStartDate: start, queryEndDate: end, ...t.extra });
  const r = await fetch(t.url, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": UA, "referer": t.ref } });
  if (!r.ok) throw new Error("期交所 HTTP " + r.status);
  return r.arrayBuffer();
}
function twseUrl(r, date) {   // date: yyyymmdd
  if (r === "FMTQIK") return `https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date=${date}&response=json`;
  if (r === "MI_INDEX") return `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${date}&type=MS&response=json`;
  if (r === "MI_5MINS_HIST") return `https://www.twse.com.tw/rwd/zh/TAIEX/MI_5MINS_HIST?date=${date}&response=json`;   // 加權指數每日開高低收（2026-12 實際查核欄位：日期、開盤指數、最高指數、最低指數、收盤指數）
  if (r === "STOCKS") return `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${date}&type=ALLBUT0999&response=json`;   // 個股收盤行情（2026-12 實際查核），回傳前在 Worker 端精簡
  if (r === "BFI82U") return `https://www.twse.com.tw/rwd/zh/fund/BFI82U?type=day&dayDate=${date}&response=json`;
  return null;
}
async function twseJson(r, date) { const u = twseUrl(r, date); const x = await fetch(u, { headers: { "user-agent": UA } }); if (!x.ok) throw new Error("證交所 HTTP " + x.status); return x.json(); }
const EXT_SYMS = Market.EXT.map(x => x.sym);
async function yahooChart(sym, range) {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=${range}`, { headers: { "user-agent": UA } });
  if (!r.ok) throw new Error("Yahoo HTTP " + r.status);
  const res = ((await r.json()).chart || {}).result; if (!res || !res[0]) throw new Error("Yahoo 沒有資料");
  const m = res[0].meta || {}, q = ((res[0].indicators || {}).quote || [])[0] || {};
  return { meta: { regularMarketTime: m.regularMarketTime, currentTradingPeriod: m.currentTradingPeriod, exchangeTimezoneName: m.exchangeTimezoneName, currency: m.currency }, t: res[0].timestamp || [], c: (q.close || []).map(v => (v == null ? null : Math.round(v * 1e4) / 1e4)) };
}
const ymd = d => d.replace(/-/g, "");
const recentWeekdays = (today, n) => { const out = []; for (let k = 0; out.length < n && k < n * 2 + 7; k++) { const d = Engine.addDays(today, -k), w = new Date(d + "T00:00:00Z").getUTCDay(); if (w && w < 6) out.push(d); } return out.reverse(); };
async function fmtqikMonths(today, months) {
  const spot = {};
  for (let k = months - 1; k >= 0; k--) {
    const m = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1 - k, 1)).toISOString().slice(0, 7).replace("-", "");
    try { const d = await twseJson("FMTQIK", m + "01"), fi = (d.fields || []).findIndex(f => String(f).includes("加權"));
      (d.data || []).forEach(r => { const iso = Market.isoOf(r[0]), v = num(r[fi]); if (iso && v != null) spot[iso] = v; }); } catch (e) { /* 缺月以覆蓋率呈現 */ }
  }
  return spot;
}
async function dailyRawMonths(cid, today, days) {
  const raw = {}, warn = [];
  for (const [a, b] of Engine.monthRanges(Engine.addDays(today, -days), today)) {
    try { Object.assign(raw, Engine.parseDailyCsv(decodeBig5(await dailyRaw(cid, a.replace(/-/g, "/"), b.replace(/-/g, "/"))))); } catch (e) { warn.push(`${a}~${b}：${e.message}`); }
  }
  return { raw, warn };
}
async function marketApi(path, url) {
  const today = tpe().toISOString().slice(0, 10), product = productOf(url), warnings = [];
  const meta = { timezone: Engine.TZ, engine: Engine.VERSION, market: Market.VERSION, inTotalScore: false, generatedAt: new Date().toISOString(),
    disclaimer: "獨立評分，不加入原本的多空總分；權重與門檻為待驗證初始值，不代表勝率。伺服器端只抓短期資料以符合 Workers 限制，完整歷史請用網頁「市場」頁（瀏覽器快取）。" };
  if (path === "/api/events") return { meta, events: Market.events(today, url.searchParams.get("user") || "", 90) };
  if (path === "/api/global-market") {
    const list = await Promise.all(Market.EXT.map(async d => { try { return Market.extItem(d, await yahooChart(d.sym, "3mo"), Date.now()); } catch (e) { return { ...d, available: false, error: e.message }; } }));
    return { meta: { ...meta, source: "Yahoo Finance（非官方）" }, ...Market.extAnalysis(list, Date.now()) };
  }
  if (path === "/api/breadth") {
    const days = recentWeekdays(today, 12), out = {};
    await Promise.all(days.map(async d => { try { const j = await twseJson("MI_INDEX", ymd(d)); const b = Market.parseBreadth(j); if (b) out[d] = b; } catch (e) { warnings.push(d + "：" + e.message); } }));
    return { meta: { ...meta, source: "證交所 MI_INDEX 漲跌證券數合計（上市）" }, warnings, ...Market.breadthAnalysis(out) };
  }
  const { raw, warn } = await dailyRawMonths(DAILY_ID[product], today, path === "/api/chip" ? 45 : 70); warnings.push(...warn);
  const bars = Engine.buildContinuous(raw, "day").bars, oiA = Market.oiAnalysis(raw, bars);
  if (path === "/api/oi") return { meta: { ...meta, product, source: SRC_DAILY }, warnings, ...oiA };
  if (path === "/api/basis") {
    const spot = await fmtqikMonths(today, 3);
    let q = null; try { const Q = await getQuote(product, "auto"); if (Q.quote && Q.spot != null) q = { price: Q.quote.price, spot: Q.spot, spotStale: Q.session === "night" || (Q.spotInfo && Q.spotInfo.kind !== "即時") }; } catch (e) { warnings.push("即時報價：" + e.message); }
    return { meta: { ...meta, product, source: "期交所每日行情＋證交所每日市場成交資訊" }, warnings, ...Market.basisAnalysis(raw, spot, q) };
  }
  if (path === "/api/options") {
    let pcr = {}; for (const [a, b] of Engine.monthRanges(Engine.addDays(today, -62), today)) { try { Object.assign(pcr, Market.parsePcr(decodeBig5(await taifex3Raw("pcr", a.replace(/-/g, "/"), b.replace(/-/g, "/"))))); } catch (e) { warnings.push(`PCR ${a}~${b}：${e.message}`); } }
    return { meta: { ...meta, source: "期交所臺指選擇權 Put/Call Ratio（pcRatioDown）" }, warnings, pcr: Market.pcrAnalysis(pcr), taiwanVix: { available: false, reason: "尚未找到可驗證的官方下載端點，暫不提供" } };
  }
  if (path === "/api/chip") {
    let inst = {}; for (const [a, b] of Engine.monthRanges(Engine.addDays(today, -45), today)) { try { Object.assign(inst, Market.parseFutInst(decodeBig5(await taifex3Raw("fut", a.replace(/-/g, "/"), b.replace(/-/g, "/"))))); } catch (e) { warnings.push(`三大法人 ${a}~${b}：${e.message}`); } }
    const bfi = {}; await Promise.all(recentWeekdays(today, 7).map(async d => { try { const x = Market.parseBFI82U(await twseJson("BFI82U", ymd(d))); if (x) bfi[d] = x; } catch (e) { warnings.push(`BFI82U ${d}：${e.message}`); } }));
    return { meta: { ...meta, product, source: "期交所三大法人（依日期，端點待驗證）＋證交所 BFI82U" }, warnings, ...Market.chipAnalysis(inst, bfi, oiA, bars) };
  }
  return null;
}
const HCACHE = new Map();   // 同一個執行個體內快取 10 分鐘
async function serverHistory(product, days, mode) {
  const key = product + ":" + days + ":" + mode, hit = HCACHE.get(key);
  if (hit && Date.now() - hit.t < 10 * 60e3) return hit.v;
  const today = tpe().toISOString().slice(0, 10), want = Engine.addDays(today, -days), ranges = Engine.monthRanges(want, today);
  const raw = {}, warnings = [];
  for (let i = 0; i < ranges.length; i += 6) {
    const part = await Promise.allSettled(ranges.slice(i, i + 6).map(([a, b]) => dailyRaw(DAILY_ID[product], a.replace(/-/g, "/"), b.replace(/-/g, "/"))));
    part.forEach((p, j) => {
      const [a, b] = ranges[i + j];
      if (p.status === "fulfilled") { try { Object.assign(raw, Engine.parseDailyCsv(decodeBig5(p.value))); } catch (e) { warnings.push(`${a}~${b} 解析失敗：${e.message}`); } }
      else warnings.push(`${a}~${b} 下載失敗：${p.reason && p.reason.message}`);
    });
  }
  const cont = Engine.buildContinuous(raw, mode), v = { ...cont, source: SRC_DAILY, warnings, complete: !warnings.length };
  if (!warnings.length) HCACHE.set(key, { t: Date.now(), v });
  return v;
}

/* ---------- 分析 API ---------- */
function settingsFrom(url, bodySettings) {
  const p = url.searchParams.get("settings");
  let s = Engine.clone(Engine.DEFAULTS);
  if (bodySettings) s = Engine.migrate(bodySettings);
  else if (p) {
    try { const txt = new TextDecoder().decode(Uint8Array.from(atob(p.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0))); s = Engine.migrate(JSON.parse(txt)); }
    catch (e) { return { error: "settings 參數必須是 base64url 編碼的 JSON：" + e.message }; }
  }
  if (MULT[url.searchParams.get("product")]) s.product = url.searchParams.get("product");
  if (/^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("avwapDate") || "")) s.indicators.avwap.custom = url.searchParams.get("avwapDate");
  if (["auto", "day", "night"].includes(url.searchParams.get("session"))) s.session = url.searchParams.get("session");
  const errors = Engine.validate(s); if (errors.length) return { error: "參數不合法", errors };
  return { s };
}
/* 簡易限流（同一個 Worker 執行個體內、依 IP；Cloudflare 沒有共享狀態時屬盡力而為） */
const RL = new Map();
function limited(req, bucket, max, winMs) {
  const ip = req.headers.get("cf-connecting-ip") || "x", k = bucket + ":" + ip, now = Date.now(), a = (RL.get(k) || []).filter(t => now - t < winMs);
  if (a.length >= max) return true; a.push(now); RL.set(k, a); if (RL.size > 5000) RL.clear(); return false;
}
/* 加權指數成交金額（證交所 FMTQIK）：免費方案每次請求最多 50 個子請求，Worker 端只抓最近幾個月；完整歷史由網頁端逐月下載並快取在瀏覽器 */
const SACACHE = new Map();
async function spotAmountRecent(months) {
  const today = tpe().toISOString().slice(0, 10), out = {}, warn = [];
  for (let k = months - 1; k >= 0; k--) {
    const ym = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1 - k, 1)).toISOString().slice(0, 7), hit = SACACHE.get(ym);
    if (hit && (k > 0 || Date.now() - hit.t < 20 * 60e3)) { Object.assign(out, hit.v); continue; }
    try { const v = Engine.parseFmtqikAmount(await twseJson("FMTQIK", ym.replace("-", "") + "01")); SACACHE.set(ym, { t: Date.now(), v }); Object.assign(out, v); }
    catch (e) { warn.push(`加權指數成交金額 ${ym} 下載失敗：${e.message}`); }
  }
  return { map: out, warn };
}
async function attachSpot(s, bars, months) {
  if (s.volume.source !== "spot") return [];
  const r = await spotAmountRecent(months), n = Engine.attachSpotAmount(bars, r.map);
  return [...r.warn, ...(n < bars.length ? [`Worker 端只下載最近 ${months} 個月的加權指數成交金額（免費方案請求數限制）：更早的 ${bars.length - n} 天量價因子不計分；完整歷史請用網頁版`] : [])];
}
async function analysis(url, extra = {}) {
  const st = settingsFrom(url, extra.body); if (st.error) return { error: st };
  const s = st.s, days = Math.min(s.history_days, 1000);
  const [Q, Hs] = await Promise.all([getQuote(s.product, s.session, s.quotePrimary), serverHistory(s.product, days, s.kline)]);
  const spotWarn = await attachSpot(s, Hs.bars, 4);
  const future = (url.searchParams.get("future") || "").split(",").map(parseFloat).filter(isFinite);
  const quotes = Engine.quotesMap(Q);
  const R = Engine.analyze({ bars: Hs.bars, rollovers: Hs.rollovers, source: Hs.source, historyComplete: Hs.complete, replayBars: 0, v4Days: 60, quote: Q.quote, quotes, session: Q.session, now: Date.now(), settings: s, future: future.length ? future : null, historyDays: extra.historyDays || 40 });
  const meta = { ...R.meta, productName: NAME[s.product], quoteSource: SRC_QUOTE, dailySource: Hs.source, quoteTime: Q.dataTime || null,
    kline: s.kline === "full" ? "日盤＋夜盤全日 K" : "日盤 K", nightConvention: Hs.nightConvention, nightMerged: Hs.nightMerged,
    quoteErrors: Q.errors, historyComplete: Hs.complete, historyWarnings: [...Hs.warnings, ...spotWarn], volumeSource: s.volume.source === "spot" ? "證交所加權指數成交金額（FMTQIK）" : "台指期全部月份成交量", bars: Hs.bars.length, coverage: R.coverage,
    provisional: R.provisional, warnings: R.warnings, disclaimer: "條件式推演與規則評分，不構成投資建議；權重與門檻為待回測驗證參數。" };
  return { R, Q, Hs, meta, s };
}
/** 回測／評分統計用：只抓日 K（大台近月連續序列），最多 2 年＋暖機，避免超過 Workers 子請求與 CPU 限制。 */
async function historyFor(s, years) {
  const y = Math.max(0.5, Math.min(2, years || 2)), days = Math.round(y * 365.25 + 470);
  const Hs0 = await serverHistory("TXF", days, s.kline), Hs = { ...Hs0, bars: Hs0.bars.map(b => ({ ...b })) };
  const spotWarn = await attachSpot(s, Hs.bars, 3); Hs.warnings = [...Hs0.warnings, ...spotWarn];
  const ctx = Engine.prepare(Hs.bars, s), ser = Backtest.series(Engine, ctx), warm = Math.min(ctx.last, s.pctDays + 70);
  return { Hs, ctx, ser, warm, years: y };
}
const MKT_API = ["/api/chip", "/api/oi", "/api/basis", "/api/breadth", "/api/options", "/api/global-market", "/api/events"];
const COST_NOTE = "手續費、期貨交易稅、滑價與轉倉成本依 config 計算；保證金為假設值，未模擬追繳。";
const API_DOC = {
  description: "交易評價（台指期多空判斷）唯讀 JSON API（時區 Asia/Taipei）。所有分析端點可加 ?product=TXF|MXF|TMF&session=auto|day|night&settings=<base64url JSON>&future=價1,價2,…",
  endpoints: {
    "/api/quote": "最新報價、更新時間、日夜盤狀態",
    "/api/history": "近月回溯調整日 K（預設日盤＋夜盤全日 K，可用 settings 的 kline: \"day\" 改成只含日盤）、週 K、換月紀錄",
    "/api/indicators": "均線、乖離與百分位、MACD、布林、ATR、均線扣抵預測",
    "/api/signals": "八項因子評分與理由、總分、覆蓋率、趨勢、進場條件、交易風險、綜合建議",
    "/api/levels": "支撐、壓力、前高、前低、突破狀態、ATR；zones：整合支撐壓力區（來源、測試次數、強度）；zonePlan：整合版停損、第一／第二目標與扣成本風報比",
    "/api/raw": "期交所即時行情原始回應（除錯用）",
    "/api/scores/history": "歷史多空評分（?days=20~252，含評分動能與轉折日）",
    "/api/strategies": "評分策略的最新判斷：收盤評分、進出場門檻、依規則推演的部位、建議停損（A／B／C 三種策略已移除）",
    "POST /api/backtest": "執行回測：body {settings?, config?, years?(≤2), from?, to?}；同一 IP 每 10 分鐘最多 5 次",
    "/api/backtest/results": "未設定持久化儲存，請在網頁回測頁匯出 CSV／JSON",
    "/api/analysis/score-performance": "多空評分有效性統計（?years=0.5~2）；同一 IP 每 10 分鐘最多 5 次",
    "/api/daily": "期交所日 K CSV 原始位元組（網頁內部使用）",
    "/api/indicators/trend": "ADX／DMI 日線與週線、DI 交叉（不加入多空總分）",
    "/api/indicators/momentum": "RSI、KD、CCI、Williams %R、SAR、OBV 與背離",
    "/api/indicators/volatility": "波動風險（目前只含 ATR 與布林帶寬百分位，並列出缺少的資料）",
    "/api/indicators/avwap": "多條錨定 VWAP（?avwapDate=YYYY-MM-DD 自訂錨定）",
    "/api/data-status": "各資料來源的狀態、用途、是否需要金鑰或付費",
    "/api/chip": "法人籌碼評分（-100～+100，獨立，不加入總分）：外資期貨淨部位（大台約當）、現貨買賣超、價格與 OI",
    "/api/oi": "全市場未平倉量、變化、百分位、價格與 OI 關係",
    "/api/basis": "期現貨基差（收盤基差＋即時估算，標示是否同步）",
    "/api/breadth": "市場廣度（此端點只算漲跌家數與騰落線；站上 MA20／MA60 比例與 60 日新高新低需 60 日個股資料，只在 App 市場頁計算）",
    "/api/options": "臺指選擇權 PCR（成交量與未平倉量分開）",
    "/api/global-market": "外部市場（Yahoo，非官方）與外部市場評分",
    "/api/events": "事件日曆（結算日、FOMC；?user=YYYY-MM-DD 名稱;… 加自訂事件）",
  },
};

async function handle(url, req) {
  // 限流依用途區分：網頁下載日 K（回測一次可能要 90 個月份）額度寬；需要伺服器計算的分析端點較嚴
  const p0 = url.pathname;
  if (p0 === "/api/daily" && limited(req, "daily", 600, 600e3)) return json({ error: "下載太頻繁，請稍後再試" }, 429);
  if (["/api/quote", "/api/raw", "/api/yahoo"].includes(p0) && limited(req, "quote", 120, 60e3)) return json({ error: "請求太頻繁，請稍後再試" }, 429);
  if (["/api/twse", "/api/taifex3", "/api/ext"].includes(p0) && limited(req, "mkt", 400, 600e3)) return json({ error: "市場資料下載太頻繁，請稍後再試" }, 429);
  if (MKT_API.includes(p0) && limited(req, "mktcalc", 10, 60e3)) return json({ error: "請求太頻繁（市場分析端點每分鐘最多 10 次）" }, 429);
  if ((["/api/history", "/api/indicators", "/api/signals", "/api/levels", "/api/scores/history", "/api/strategies", "/api/data-status"].includes(p0) || p0.startsWith("/api/indicators/")) && limited(req, "calc", 30, 60e3))
    return json({ error: "請求太頻繁（分析端點每分鐘最多 30 次）" }, 429);
  switch (url.pathname) {
    case "/api/scores/history": {
      const n = Math.max(20, Math.min(252, parseInt(url.searchParams.get("days")) || 120));
      const A = await analysis(url, { historyDays: n }); if (A.error) return json(A.error, 400);
      const { R, meta } = A; if (R.error) return json({ meta, error: R.error }, 503);
      const pts = R.scoreHistory.points.slice(-n);
      return json({ meta, paramsVersion: R.scoreHistory.paramsVersion, thresholds: A.s.thresholds, momentum: R.momentum,
        events: Engine.scoreEvents(pts, A.s.thresholds), points: pts.map(p => ({ date: p.d, score: p.score, coverage: p.coverage, close: p.close, provisional: !!p.provisional })) });
    }
    case "/api/strategies": {
      const A = await analysis(url); if (A.error) return json(A.error, 400);
      const { R, meta } = A; if (R.error) return json({ meta, error: R.error }, 503);
      return json({ meta: { ...meta, strategyVersion: R.meta.strategyVersion }, price: R.price, score: R.score, coverage: R.coverage, advice: R.advice, scoreStrategy: R.scoreStrategy });
    }
    case "/api/backtest": {
      if (req.method !== "POST") return json({ error: "請用 POST，body 為 JSON：{settings?, config?, years?, from?, to?}" }, 405);
      if (limited(req, "bt", 5, 600e3)) return json({ error: "回測請求太頻繁（每 10 分鐘最多 5 次）" }, 429);
      let body; try { body = await req.json(); } catch (e) { return json({ error: "body 必須是 JSON" }, 400); }
      const st = settingsFrom(url, body.settings); if (st.error) return json(st, 400);
      const s = st.s, D = await historyFor(s, body.years), cfgIn = body.config || {};
      const prod = ["TXF", "MXF", "TMF"].includes(cfgIn.product) ? cfgIn.product : "TMF";
      let i0 = D.warm, i1 = D.ctx.last;
      if (body.from) { const k = D.Hs.bars.findIndex(b => b.d >= body.from); if (k > i0) i0 = k; }
      if (body.to) { let k = D.ctx.last; while (k > 0 && D.Hs.bars[k].d > body.to) k--; if (k < i1) i1 = k; }
      const SS = s.scoreStrategy, mode = cfgIn.mode === "buyhold" ? "buyhold" : "score";
      const cfg = { ...Backtest.DEFAULTS, ...cfgIn, product: prod, mult: { TXF: 200, MXF: 50, TMF: 10 }[prod], mode, scoreEntry: SS.entry, scoreExitThr: SS.exit, scoreStopATR: SS.stopATR, scoreCross: !!SS.cross, scoreCrossTol: SS.crossTol,
        exits: { target: 0, trailATR: 0, maExit: 0, scoreExit: null, structureExit: false, maxHold: 0, ...(cfgIn.exits || {}) }, from: i0, to: i1 };
      const r = Backtest.simulate(D.ctx, null, D.ser.SC, cfg);
      if (r.error) return json({ error: r.error }, 400);
      const warnings = [...D.Hs.warnings]; if (r.metrics.trades < 30) warnings.push(`只有 ${r.metrics.trades} 筆交易，樣本數不足，不能宣稱具有統計優勢`);
      return json({ meta: { source: D.Hs.source, timezone: Engine.TZ, contractBasis: "大台近月連續序列（回溯調整）；損益依所選商品每點價值", range: [D.Hs.bars[i0].d, D.Hs.bars[i1].d],
        warmupBars: i0, paramsVersion: Engine.paramsVersion(s), strategyVersion: Engine.strategyVersion(s), historyComplete: D.Hs.complete, years: D.years, costNote: COST_NOTE, warnings },
        config: r.cfg, metrics: r.metrics, monthly: r.monthly, trades: r.trades, equity: r.equity.map(e => ({ date: e.d, equity: e.eq, drawdown: e.dd })) });
    }
    case "/api/indicators/trend": case "/api/indicators/momentum": case "/api/indicators/volatility": case "/api/indicators/avwap": {
      const A = await analysis(url); if (A.error) return json(A.error, 400);
      const { R, meta } = A; if (R.error || !R.tech) return json({ meta, error: R.error || "指標無法計算" }, 503);
      const m2 = { ...meta, strategyVersion: R.meta.strategyVersion, dimension: url.pathname.split("/").pop(), inTotalScore: false };
      if (url.pathname.endsWith("trend")) return json({ meta: m2, daily: R.tech.trend, weekly: R.tech.weekly, params: A.s.indicators.adx });
      if (url.pathname.endsWith("momentum")) return json({ meta: m2, ...R.tech.momentum, divergences: R.tech.divergences, params: { rsi: A.s.indicators.rsi, kd: A.s.indicators.kd, cci: A.s.indicators.cci, wr: A.s.indicators.wr, sar: A.s.indicators.sar, obv: A.s.indicators.obv } });
      if (url.pathname.endsWith("volatility")) return json({ meta: m2, ...R.tech.volatility, atr: R.indicators.atr, bollinger: R.indicators.boll });
      return json({ meta: m2, price: R.price, ...R.tech.avwap });
    }
    case "/api/data-status": {
      const t0 = Date.now(), Q = await getQuote(productOf(url), url.searchParams.get("session"), url.searchParams.get("primary"));
      const ok = (cond, note) => ({ status: cond ? "ok" : "error", note });
      return json({ timezone: Engine.TZ, checkedAt: new Date().toISOString(), engine: Engine.VERSION, sources: [
        { name: "期交所即時行情", url: "https://mis.taifex.com.tw", used: "即時報價備援（Yahoo 失敗時）；可在設定改為主要來源", ...ok(Q.quote && !Q.quote.yahoo && !Q.quote.fallback, Q.quote && Q.quote.yahoo ? "未使用（Yahoo 為主要來源）" : (Q.errors[0] || "")), delay: "即時（非官方 API 文件）", key: false, paid: false },
        { name: "期交所每日交易行情", url: "https://www.taifex.com.tw/cht/3/futDataDown", used: "日 K（近月連續）、夜盤、備援報價", status: "ok-on-demand", note: "每次查詢最多 1 個月；網頁端快取於瀏覽器", delay: "收盤後公布", key: false, paid: false },
        { name: "證交所即時／每日市場成交資訊", url: "https://mis.twse.com.tw、https://www.twse.com.tw", used: "加權指數（基差）", ...ok(Q.spot != null, Q.spotInfo ? Q.spotInfo.source : ""), key: false, paid: false },
        { name: "Yahoo 股市 台指期近一網頁（非官方）", url: "https://tw.stock.yahoo.com/future/WTX%26", used: "主要即時報價（使用者指定；設定 quotePrimary 可改回期交所優先）", status: "user-trusted", note: "從網頁擷取成交價與更新時間，尚未在 Worker 上實測；格式變更時會自動改用期交所每日收盤", key: false, paid: false },
        { name: "Yahoo Finance（非官方）", used: "加權指數最後備援", status: "fallback-only", note: "非官方來源，只在其他來源都失敗時使用", key: false, paid: false },
        { name: "期交所三大法人（期貨，依日期）", url: T3.fut.url, used: "法人籌碼", status: "unverified", note: "POST 參數依同站其他下載端點推定，尚未實測；若格式不符會在市場頁顯示錯誤與欄位", key: false, paid: false },
        { name: "期交所臺指選擇權 Put/Call Ratio", url: T3.pcr.url, used: "PCR（成交量、未平倉量）", status: "ok-on-demand", key: false, paid: false },
        { name: "期交所選擇權三大法人（依日期）", url: T3.opt.url, used: "保留（第四階段延伸）", status: "proxy-only", key: false, paid: false },
        { name: "證交所三大法人買賣金額（BFI82U）", url: "https://www.twse.com.tw/rwd/zh/fund/BFI82U", used: "外資／投信／自營現貨買賣超", status: "ok-on-demand", note: "每次一天；網頁只抓最近 20 個交易日並快取", key: false, paid: false },
        { name: "證交所每日收盤行情 MI_INDEX（漲跌證券數）", url: "https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX", used: "市場廣度（漲跌家數）", status: "ok-on-demand", note: "", key: false, paid: false },
        { name: "證交所每日收盤行情 MI_INDEX type=ALLBUT0999（個股）", url: "https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX", used: "市場廣度：站上 MA20／MA60 股票比例、60 日新高新低家數（App 市場頁下載 60 個交易日，依參考價還原除權息）", status: "ok-on-demand", note: "", key: false, paid: false },
        { name: "證交所 FMTQIK", url: "https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK", used: "加權指數收盤歷史（基差）、成交金額（量價因子，v3.9 起預設）", status: "ok-on-demand", key: false, paid: false },
        { name: "Yahoo Finance（非官方）", used: "外部市場：費半、NASDAQ 100、S&P 500、台積電 ADR、NVIDIA、美股期貨、VIX、DXY、USD/TWD、10 年期殖利率", status: "unofficial", note: "非官方、可能延遲或變更；2 年期殖利率沒有穩定代號暫缺", key: false, paid: false },
        { name: "臺指選擇權波動率指數", used: "波動風險", status: "unavailable", note: "尚未找到可驗證的官方下載端點" },
        { name: "逐筆／分 K 成交資料", used: "Volume Profile", status: "unavailable", note: "期交所需另行申請" },
      ], quoteMs: Date.now() - t0 });
    }
    case "/api/backtest/results":
      return json({ error: "這個部署沒有設定持久化儲存（例如 Cloudflare KV），不保存回測結果。請在網頁「回測」頁匯出 CSV／JSON。" }, 501);
    case "/api/analysis/score-performance": {
      if (limited(req, "perf", 5, 600e3)) return json({ error: "請求太頻繁（每 10 分鐘最多 5 次）" }, 429);
      const st = settingsFrom(url); if (st.error) return json(st, 400);
      const D = await historyFor(st.s, parseFloat(url.searchParams.get("years")) || 2);
      const p = Backtest.scorePerformance(D.ctx, D.ser.SC, { from: D.warm, thresholds: { strongBull: 50, bull: 20, bear: -20, strongBear: -50 } });
      return json({ meta: { source: D.Hs.source, timezone: Engine.TZ, range: [p.from, p.to], paramsVersion: Engine.paramsVersion(st.s), historyComplete: D.Hs.complete, warnings: D.Hs.warnings }, ...p });
    }
    case "/": return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    case "/icon-32.png": case "/icon-180.png": case "/apple-touch-icon.png": case "/icon-192.png": case "/icon-512.png": case "/favicon.ico": {   // 網站圖示（使用者提供的圖，build.py 從 icons/ 內嵌）
      const p0 = url.pathname, n = p0 === "/favicon.ico" ? 32 : p0 === "/apple-touch-icon.png" ? 180 : +p0.match(/\d+/)[0];
      return new Response(Uint8Array.from(atob(ICONS[n]), c => c.charCodeAt(0)), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
    }
    case "/manifest.webmanifest": return new Response(JSON.stringify({ name: "交易評價", short_name: "交易評價", start_url: "/", display: "standalone", background_color: "#121314", theme_color: "#18191a",
      icons: [{ src: "/icon-192.png?v=37bb4a6e", sizes: "192x192", type: "image/png" }, { src: "/icon-512.png?v=37bb4a6e", sizes: "512x512", type: "image/png" }] }), { headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=86400" } });
    case "/core.js": return new Response(CORE_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
    case "/api": return json(API_DOC);
    case "/api/quote": return json(await getQuote(productOf(url), url.searchParams.get("session"), url.searchParams.get("primary")));
    case "/api/raw": {
      try { return json(await taifexQuoteRaw(productOf(url), Engine.pickSession(url.searchParams.get("session"), Date.now()))); }
      catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    case "/api/daily": {
      const cid = url.searchParams.get("cid"), start = url.searchParams.get("start"), end = url.searchParams.get("end"), re = /^\d{4}\/\d{2}\/\d{2}$/;
      if (!Object.values(DAILY_ID).includes(cid) || !re.test(start || "") || !re.test(end || "")) return json({ error: "參數錯誤" }, 400);
      try { return new Response(await dailyRaw(cid, start, end), { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }); }
      catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    case "/api/twse": {
      const r = url.searchParams.get("r"), date = url.searchParams.get("date") || "";
      if (!twseUrl(r, "x") || !/^\d{8}$/.test(date)) return json({ error: "參數錯誤（r=FMTQIK|MI_INDEX|STOCKS|BFI82U|MI_5MINS_HIST，date=yyyymmdd）" }, 400);
      try {
        const j = await twseJson(r, date);
        if (r === "STOCKS") { const st = Market.parseStocks(j); return new Response(JSON.stringify(st ? { stat: "OK", date, stocks: st } : { stat: j && j.stat || "無資料", date }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }); }   // 約 230KB → 約 15KB
        return json(j);
      } catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    case "/api/taifex3": {
      const k = url.searchParams.get("r"), start = url.searchParams.get("start"), end = url.searchParams.get("end"), re = /^\d{4}\/\d{2}\/\d{2}$/;
      if (!T3[k] || !re.test(start || "") || !re.test(end || "")) return json({ error: "參數錯誤（r=fut|opt|pcr）" }, 400);
      try { return new Response(await taifex3Raw(k, start, end), { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }); }
      catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    case "/api/ext": {
      const sym = url.searchParams.get("symbol"), range = ["3mo", "6mo", "1y"].includes(url.searchParams.get("range")) ? url.searchParams.get("range") : "6mo";
      if (!EXT_SYMS.includes(sym)) return json({ error: "不在白名單的代號" }, 400);
      try { return json(await yahooChart(sym, range)); } catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    case "/api/chip": case "/api/oi": case "/api/basis": case "/api/breadth": case "/api/options": case "/api/global-market": case "/api/events":
      return json(await marketApi(url.pathname, url));
    case "/api/volume-profile": return json({ error: "未提供：需要逐筆或分 K 成交資料（期交所需另行申請）。日 K 只能做低精度估算，尚未實作。" }, 501);
    case "/api/yahoo": {
      const range = url.searchParams.get("range") === "2y" ? "2y" : "1y";
      try {
        const r = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?interval=1d&range=" + range, { headers: { "user-agent": UA } });
        const d = await r.json(), res = d.chart.result[0], dates = [], closes = [];
        res.timestamp.forEach((ts, i) => { const c = res.indicators.quote[0].close[i]; if (c != null) { dates.push(new Date(ts * 1000 + 8 * 3600e3).toISOString().slice(0, 10)); closes.push(Math.round(c * 100) / 100); } });
        return json({ dates, closes });
      } catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    case "/api/history": case "/api/indicators": case "/api/signals": case "/api/levels": {
      const A = await analysis(url);
      if (A.error) return json(A.error, 400);
      const { R, Q, Hs, meta } = A;
      if (R.error) return json({ meta, error: R.error }, 503);
      if (url.pathname === "/api/history") return json({ meta, rollovers: Hs.rollovers, daily: Hs.bars.map(b => ({ date: b.d, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v, contract: b.contract, adjustment: b.adj || 0, closed: true })), weekly: R.weekly });
      if (url.pathname === "/api/indicators") return json({ meta, price: R.price, indicators: R.indicators, deduction: R.deduction });
      if (url.pathname === "/api/levels") return json({ meta, price: R.price, levels: R.levels });
      return json({ meta, price: R.price, quote: Q.quote, score: R.score, coverage: R.coverage, trend: R.trend, factors: R.factors,
        risk: R.risk, long: R.long, short: R.short, advice: R.advice });
    }
    default: return new Response("Not found", { status: 404 });
  }
}

/* ---------- Discord 推播（v4.2）----------
 * 需要在 Cloudflare 設定（全部免費）：
 *   1. 祕密變數 DISCORD_WEBHOOK：Discord 頻道的 Webhook 網址（只存在 Worker，不會出現在網頁或 API 回應）
 *   2. 祕密變數 ALERT_KEY：自己設定的推播金鑰；網頁要同步持倉、傳送測試訊息時必須附上，避免別人改動
 *   3. KV 命名空間綁定，變數名稱 ALERTS：存放「已保存停損、推播設定、已通知紀錄」
 *   4. Cron 觸發器：* * * * *（每分鐘）
 * 推播只負責提醒：不會下單、不會改動「我的部位」的成交紀錄；建議以 App 畫面為準。 */
let ENV = {};
const ALERT_DEF = { stop: true, summary: true, signal: true, scoreEvt: true, move: true, moveWin: 5, movePct: 0.5 };   // 停損（看持倉）、收盤摘要、盤中買進／賣出訊號（假設空手）、盤中評分變化、短時間劇烈漲跌
/** 推播選項正規化（App 傳來的值不可信）：急漲急跌視窗 3～30 分鐘、門檻 0.2～5% */
function normOpts(x) {
  const o = { ...ALERT_DEF, ...(x || {}) }, num = (v, lo, hi, d) => (isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : d);
  return { stop: !!o.stop, summary: !!o.summary, signal: o.signal !== false, scoreEvt: o.scoreEvt !== false, move: o.move !== false, moveWin: Math.round(num(o.moveWin, 3, 30, 5)), movePct: Math.round(num(o.movePct, 0.2, 5, 0.5) * 100) / 100 };
}
/** 盤別代號：夜盤跨午夜時，凌晨仍算前一天開始的那個夜盤 */
const sessKey = (T, mstate) => mstate === "night_open" ? `${T.min < 300 ? new Date(Date.parse(T.iso + "T00:00:00Z") - 864e5).toISOString().slice(0, 10) : T.iso}N` : `${T.iso}D`;
const hmOf = ms => new Date(ms + 8 * 3600e3).toISOString().slice(11, 16);
/** 短時間劇烈漲跌：比較現價與最近 win 分鐘內的價格，漲跌幅 ≥ pct% 就通知；同方向 15 分鐘內只通知一次。
 *  價格樣本存在 KV「px」（日盤每 2 分鐘、夜盤每 3 分鐘寫一次，控制在免費額度內）；換盤或換約就重來。 */
function moveCheck(buf, q, now, o, key, mstate, T) {
  const t = qTime(q), p = q.price, con = q.symbol || "近一", res = { buf, msg: null, write: false };
  if (!isFinite(p) || !isFinite(t) || now - t > 5 * 60e3) return res;
  if (!buf || buf.s !== key || buf.c !== con) res.buf = buf = { s: key, c: con, a: [], up: 0, dn: 0 };
  buf.a = buf.a.filter(x => t - x[0] <= 35 * 60e3 && x[0] < t);
  let best = null; for (const [ts, px] of buf.a) if (t - ts <= o.moveWin * 60e3) { const ch = (p - px) / px * 100; if (!best || Math.abs(ch) > Math.abs(best.ch)) best = { ts, px, ch }; }
  if (best && Math.abs(best.ch) >= o.movePct) {
    const dir = best.ch > 0 ? "up" : "dn";
    if (now - (buf[dir] || 0) >= 15 * 60e3) {
      const mins = Math.max(1, Math.round((t - best.ts) / 60e3)), pts = p - best.px;
      res.msg = `${dir === "up" ? "🔺 **盤中急漲**" : "🔻 **盤中急跌**"}｜${mstate === "night_open" ? "夜盤" : "日盤"}\n${mins} 分鐘內 ${pts > 0 ? "+" : ""}${Math.round(pts)} 點（${best.ch > 0 ? "+" : ""}${best.ch.toFixed(2)}%）\n${hmOf(best.ts)} ${Math.round(best.px)} → ${hmOf(t)} ${Math.round(p)}｜今日高 ${isFinite(q.high) ? Math.round(q.high) : "—"} 低 ${isFinite(q.low) ? Math.round(q.low) : "—"}｜來源 ${q.src}`;
      buf[dir] = now; res.write = true;
    }
  }
  const step = mstate === "night_open" ? 3 : 2, lastTs = buf.a.length ? buf.a[buf.a.length - 1][0] : 0;
  if (t - lastTs >= (step - 0.5) * 60e3 && T.min % step === 0) { buf.a.push([t, p]); res.write = true; }
  return res;
}
/** 盤中評分變化：負轉正、升破進場門檻、跌破出場門檻（同一盤同一種只通知一次）。比較對象：本盤上一次檢查的評分；本盤第一次用最近收盤評分 */
function scoreEvents(sg, sc, s, key) {
  const SS = s.scoreStrategy, now = sc.score, ev = [];
  if (!isFinite(now)) return ev;
  const prev = sg.lastKey === key && isFinite(sg.lastScore) ? sg.lastScore : isFinite(sc.closeScore) ? sc.closeScore : null, sent = sg.evSent && sg.evSent.k === key ? sg.evSent : { k: key };
  if (prev == null) return ev;
  const add = (id, cond, txt) => { if (cond && !sent[id]) { ev.push(txt); sent[id] = 1; } };
  add("cross", prev < 0 && now > 0, `評分負轉正（${r1(prev)} → ${r1(now)}）`);
  add("entry", prev < SS.entry && now >= SS.entry, `評分升破進場門檻 ${SS.entry}（${r1(prev)} → ${r1(now)}）`);
  add("exit", prev >= SS.exit && now < SS.exit, `評分跌破出場門檻 ${SS.exit}（${r1(prev)} → ${r1(now)}）`);
  sg.evSent = sent; return ev;
}
const tpeMin = ms => { const d = new Date(ms + 8 * 3600e3); return { iso: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes(), wd: d.getUTCDay(), hm: d.toISOString().slice(11, 16) }; };
async function discord(content) {
  if (!ENV.DISCORD_WEBHOOK) throw new Error("尚未設定 DISCORD_WEBHOOK");
  const r = await fetch(ENV.DISCORD_WEBHOOK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "交易評價", content: content.slice(0, 1900), allowed_mentions: { parse: [] } }) });
  if (!r.ok) throw new Error("Discord 回應 HTTP " + r.status);
}
const kvGet = async k => { if (!ENV.ALERTS) return null; try { return await ENV.ALERTS.get(k, "json"); } catch (e) { return null; } };
const kvPut = async (k, v) => { if (ENV.ALERTS) await ENV.ALERTS.put(k, JSON.stringify(v)); };
/** 推播用的輕量報價：只抓 Yahoo（失敗才抓期交所），不抓加權指數與每日行情，省子請求 */
async function alertQuote(product) {
  try { const r = await fetch("https://tw.stock.yahoo.com/future/WTX%26", { headers: { "user-agent": UA, "accept-language": "zh-TW" } });
    if (r.ok) { const y = Engine.parseYahooFut(await r.text(), product); if (y) return { ...y, src: "Yahoo 股市" }; } } catch (e) {}
  try { const sess = Engine.pickSession("auto", Date.now()), [q] = parseQuote(await taifexQuoteRaw(product, sess), product); if (q) return { ...q, src: "期交所" }; } catch (e) {}
  return null;
}
const qTime = q => { const d = String(q.date), t = String(q.time).padStart(6, "0"); return Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}+08:00`); };
/** 每分鐘執行：盤中檢查已保存停損、報價是否中斷；日盤收盤後送一次摘要 */
async function runAlerts(opt = {}) {
  const now = opt.now || Date.now(), T = tpeMin(now), mstate = Engine.marketState(now), out = { at: T.hm, mstate, sent: [] };
  const cfg = (await kvGet("cfg")) || {}, st = (await kvGet("state")) || {}, o = normOpts(cfg.opts), pos = cfg.position || null;
  const product = (cfg.settings && cfg.settings.product) || "TXF"; let dirty = false;
  const send = async (msg, key) => { if (opt.dry) { out.sent.push(msg); return; } await discord(msg); out.sent.push(msg); if (key) { st[key[0]] = key[1]; dirty = true; } };
  let q0 = null;
  if (mstate !== "closed" && (o.move || (o.stop && pos && isFinite(pos.stop)))) { q0 = await alertQuote(product); out.quote = q0 ? { price: q0.price, time: q0.time, src: q0.src } : null; }
  // 短時間劇烈漲跌（每分鐘）
  if (mstate !== "closed" && o.move && q0) {
    try { const mv = moveCheck(await kvGet("px"), q0, now, o, sessKey(T, mstate), mstate, T);
      if (mv.msg) await send(mv.msg); if (mv.write && !opt.dry) await kvPut("px", mv.buf); out.move = { samples: mv.buf ? mv.buf.a.length : 0, sent: !!mv.msg }; }
    catch (e) { out.moveNote = "急漲急跌檢查失敗：" + e.message; }
  }
  if (mstate !== "closed" && o.stop && pos && isFinite(pos.stop)) {
    const q = q0;
    const age = q ? (now - qTime(q)) / 60e3 : null;
    if (!q || age > 15) out.note = q ? "報價超過 15 分鐘沒更新（休市或中斷），本次不檢查" : "報價抓不到，本次不檢查";
    else if (o.stop && pos && isFinite(pos.stop)) {
      const side = pos.side === "short" ? -1 : 1, hitP = side > 0 ? q.price <= pos.stop : q.price >= pos.stop;
      // 今天盤中高低點：只有停損在本盤開始前就生效，才能確定觸及發生在生效之後
      const sessStart = Date.parse(T.iso + (mstate === "day_open" ? "T08:45:00+08:00" : "T15:00:00+08:00")) - (mstate === "night_open" && T.min < 300 ? 864e5 : 0);
      const sinceOk = pos.since && Date.parse(pos.since) <= sessStart, ext = side > 0 ? q.low : q.high, hitX = sinceOk && isFinite(ext) && (side > 0 ? ext <= pos.stop : ext >= pos.stop);
      const key = `${pos.side}|${pos.stop}|${pos.since || ""}|${T.iso}`;
      // v4.3.1：報價合約要能確認且與持倉相同，才送「出清訊號」；無法確認 → 只送「可能觸及」；合約不同 → 不比較
      const qd = String(q.date), qCon = Engine.contractOfSymbol(q.symbol, +T.iso.slice(0, 4)) || (q.yahoo ? Engine.nearContractOf(`${qd.slice(0, 4)}-${qd.slice(4, 6)}-${qd.slice(6)}`) : null);
      const conOk = !!(qCon && pos.contract && qCon === pos.contract), conBad = !!(qCon && pos.contract && qCon !== pos.contract);
      out.quoteContract = { quote: qCon, position: pos.contract || null, ok: conOk };
      if ((hitP || hitX) && conBad) out.note = `報價合約 ${qCon} 與持倉 ${pos.contract} 不同，本次不檢查停損`;
      else if ((hitP || hitX) && !conOk && st.stopSent !== key + "|maybe")
        await send(`🟠 **可能觸及停損（報價合約無法確認）｜${side > 0 ? "多單" : "空單"}**\n停損 ${pos.stop}｜${hitP ? `現價 ${q.price}` : `今日盤中${side > 0 ? "最低" : "最高"} ${ext}（現價 ${q.price}）`}｜來源 ${q.src}\n${pos.contract ? "" : "持倉沒有合約月份（請在 App「我的部位」填寫並同步）；"}請以券商報價確認。`, ["stopSent", key + "|maybe"]);
      else if ((hitP || hitX) && conOk && st.stopSent !== key)
        await send(`🔴 **出清訊號（觸及停損）｜${side > 0 ? "多單" : "空單"}**\n停損 ${pos.stop}｜${hitP ? `現價 ${q.price}` : `今日盤中${side > 0 ? "最低" : "最高"} ${ext}（現價 ${q.price}）`}\n資料時間 ${String(q.time).slice(0, 2)}:${String(q.time).slice(2, 4)}（${q.src}）\n請自行確認並在券商下單；App 不會自動平倉，也不會改動持倉紀錄。`, ["stopSent", key]);
    }
  }
  // 盤中買進／賣出訊號：日盤、夜盤每 15 分鐘檢查一次；連續兩次成立才通知（避免評分來回晃動造成反覆通知）
  if ((o.signal || o.scoreEvt) && mstate !== "closed" && (opt.forceSig || !st.sigAt || now - st.sigAt >= 14 * 60e3)) {
    st.sigAt = now; dirty = true;
    const sg = (await kvGet("sig")) || { mode: "flat", pend: 0 };
    try {
      const L = await liveSignalCheck(cfg, now, opt);
      if (L.skip) out.sigNote = L.skip;
      else {
        const sessName = L.sess === "night" ? "夜盤" : "日盤", key = sessKey(T, mstate);
        // 盤中評分變化（僅供參考）
        if (o.scoreEvt) { const evs = scoreEvents(sg, L.sc, L.s, key);
          if (evs.length) await send(`📊 **盤中評分變化**｜${sessName} ${T.hm}${L.verified ? "" : "（報價未核對）"}\n${evs.map(x => "・" + x).join("\n")}\n現價 ${L.q.price}｜盤中評分 ${r1(L.sc.score)}｜最近收盤評分 ${L.sc.closeScore == null ? "—" : r1(L.sc.closeScore)}\n盤中評分僅供參考，收盤後才確認`); }
        sg.lastScore = L.sc.score; sg.lastKey = key;
        const ev = o.signal ? sigEval(sg, L.sc, L.s, L.sc.prevCloseScore) : { cond: false };
        out.sig = { mode: sg.mode, score: L.sc.score, cond: ev.cond };
        if (ev.reached) sg.reached = true;
        if (ev.cond) {
          sg.pend = (sg.pend || 0) + 1; sg.pendType = ev.type;
          if (sg.pend >= 2) {
            const head = (ev.type === "buy" ? "🟢 **買進訊號（盤中暫時）**" : "🔴 **賣出訊號（盤中暫時）**") + (L.verified ? "" : "（報價未核對）");
            await send(`${head}｜${sessName} ${T.hm}\n${ev.why}（連續兩次檢查成立）\n現價 ${L.q.price}｜盤中評分 ${r1(L.sc.score)}｜最近收盤評分 ${L.sc.closeScore == null ? "—" : r1(L.sc.closeScore)}\n此訊號假設你是空手，未經日線回測驗證；收盤摘要會告訴你是否被收盤確認。加碼、減碼或是否進出場請自行判斷。`);
            if (ev.type === "buy") Object.assign(sg, { mode: "long", rule: ev.rule, entryScore: L.sc.score, reached: L.sc.score >= L.s.scoreStrategy.exit, since: new Date(now).toISOString(), lastBuy: T.iso });
            else Object.assign(sg, { mode: "flat", rule: null, entryScore: null, reached: false, since: new Date(now).toISOString(), lastSell: T.iso });
            sg.pend = 0; sg.pendType = null;
          }
        } else { sg.pend = 0; sg.pendType = null; }
        if (!opt.dry) await kvPut("sig", sg);
      }
    } catch (e) { out.sigNote = "訊號檢查失敗：" + e.message; }
  }
  // 收盤摘要：週一至週五 14:45 以後送一次（日盤 13:45 收盤；以收盤評分計算，與回測相同）
  if (o.summary && T.wd >= 1 && T.wd <= 5 && T.min >= 885 && T.min < 1380 && st.summaryDate !== T.iso && (st.summaryTry || {})[T.iso] !== 3) {
    st.summaryTry = { [T.iso]: ((st.summaryTry || {})[T.iso] || 0) + 1 }; if (!opt.dry) await kvPut("state", st);
    const sm = await closeSummary(cfg, now);
    if (sm.skip) { out.note = sm.skip; if (sm.final) { st.summaryDate = T.iso; dirty = true; } }
    else await send(sm.text, ["summaryDate", T.iso]);
  }
  if (dirty && !opt.dry) await kvPut("state", st);
  return out;
}
/* ---------- 買進／賣出訊號（假設空手，不看實際持倉）----------
 * 狀態機存在 KV「sig」：flat（空手）→ 盤中評分連續兩次（每 15 分鐘一次）達買進條件 → 通知「買進」並轉為 long（假想多單）
 * long → 連續兩次達賣出條件 → 通知「賣出」並回到 flat。收盤摘要用收盤評分再確認一次（收盤達條件也會轉換狀態並在摘要標示）。 */
function sigEval(st, sc, s, prevClose) {
  const SS = s.scoreStrategy, okData = sc.coverage != null && sc.coverage >= s.minCoverage && !(sc.keyMissing && sc.keyMissing.length);
  if (st.mode !== "long") {
    if (sc.score == null || !okData) return { cond: false, why: "評分資料不足" };
    if (sc.score >= SS.entry && (sc.rawScore == null || sc.rawScore >= SS.entry)) return { cond: true, type: "buy", rule: "score", why: `評分 ${r1(sc.score)} ≥ 進場門檻 ${SS.entry}` };
    if (SS.cross && prevClose != null && prevClose < 0 && sc.score > 0) return { cond: true, type: "buy", rule: "cross", why: `評分負轉正（前一日收盤 ${r1(prevClose)} → ${r1(sc.score)}）` };
    return { cond: false };
  }
  if (sc.score == null) return { cond: false, why: "評分資料不足" };
  const reached = st.reached || sc.score >= SS.exit;
  if (st.rule === "cross" && !reached) { const line = st.entryScore - (SS.crossTol ?? 20); return sc.score < line ? { cond: true, type: "sell", why: `評分 ${r1(sc.score)} 跌破負轉正出場線 ${r1(line)}` } : { cond: false, reached }; }
  return sc.score < SS.exit ? { cond: true, type: "sell", why: `評分 ${r1(sc.score)} 低於出場門檻 ${SS.exit}` } : { cond: false, reached };
}
const r1 = x => Math.round(x * 10) / 10;
async function liveSignalCheck(cfg, now, opt) {
  const s = cfg.settings ? Engine.migrate(cfg.settings) : Engine.clone(Engine.DEFAULTS), T = tpeMin(now), mstate = Engine.marketState(now);
  const Hs = await serverHistory(s.product, Math.min(500, s.history_days), "day"), bars = Hs.bars.map(b => ({ ...b }));
  await attachSpot(s, bars, 3);
  const q = await alertQuote(s.product); if (!q || (now - qTime(q)) / 60e3 > 15) return { skip: "報價過期或抓不到" };
  // v4.3.1：與 App 同一套報價核對；合約不符 → 不檢查；未核對 → 訊號標示「報價未核對」
  const qc = Engine.quoteCheck(q, { settings: s, now, mstate, lastBar: bars.at(-1), lastBarDate: bars.length ? bars.at(-1).d : null });
  if (qc.checks.some(c => c.name === "合約" && c.ok === false)) return { skip: "報價合約與歷史近月不同（可能已換月），本次不檢查訊號" };
  const sess = mstate === "night_open" ? "night" : "day", sc = Engine.liveScore({ bars, quote: q, session: sess, settings: { ...s, kline: "day" }, now, Eval4 });
  if (sc.error) return { skip: sc.error };
  return { sc, q, s, sess, verified: qc.allowed && qc.verified };
}
/** 收盤摘要（輕量版：只算收盤評分與出場／進場條件，避免超過免費方案 CPU 限制；完整建議請開 App） */
async function closeSummary(cfg, now) {
  const s = cfg.settings ? Engine.migrate(cfg.settings) : Engine.clone(Engine.DEFAULTS), T = tpeMin(now), SS = s.scoreStrategy, pos = cfg.position;
  const Hs = await serverHistory(s.product, Math.min(500, s.history_days), s.kline), bars = Hs.bars.map(b => ({ ...b }));
  if (!bars.length) return { skip: "沒有日 K 資料" };
  if (bars.at(-1).d < T.iso) {   // 期交所今天的日 K 還沒公布 → 用今天的報價暫代（標示）
    const q = await alertQuote(s.product);
    if (!q || String(q.date) !== T.iso.replace(/-/g, "")) return { skip: "今天沒有交易資料（可能是休市日）", final: true };
    bars.push({ d: T.iso, o: q.open ?? q.price, h: q.high ?? q.price, l: q.low ?? q.price, c: q.price, v: isFinite(q.volume) ? q.volume : null, contract: bars.at(-1).contract, adj: 0, provisional: true });
  }
  await attachSpot(s, bars, 3);
  const ctx = Engine.prepare(bars, s), tc = bars.length - 1, v4c = Eval4.cfgOf(s).trendModel === "v4c";
  const scoreAt = j => { const fa = Engine.factorsAt(ctx, j, { tc: j }); if (!v4c) return fa; const x = Eval4.trendAt(ctx, j, fa.F, "v4c", s); return { ...fa, score: x.score, coverage: x.coverage, rawScore: x.rawScore, keyMissing: x.keyMissing }; };
  const fa = scoreAt(tc), prev = scoreAt(tc - 1), sc = fa.score, adj = bars[tc].adj || 0, px = bars[tc].c - adj;
  const lines = [null, `收盤 ${Math.round(px)}｜收盤評分 ${sc == null ? "—" : r1(sc)}（前一日 ${prev.score == null ? "—" : r1(prev.score)}，覆蓋率 ${fa.coverage ?? "—"}%）`];
  // 一、買進／賣出訊號（假設空手）：用收盤評分再確認一次，並更新狀態
  const sg = (await kvGet("sig")) || { mode: "flat", pend: 0 }, before = sg.mode;
  const ev = sigEval(sg, { score: sc, coverage: fa.coverage, rawScore: fa.rawScore, keyMissing: fa.keyMissing }, s, prev.score);
  let sig = null;
  lines.push("**訊號（假設空手）**");
  if (sg.lastBuy === T.iso && sg.mode === "long") lines.push(ev.cond && ev.type === "sell" ? "・今天盤中的買進訊號：收盤**未確認**，且收盤已達賣出條件" : "・今天盤中的買進訊號：收盤確認仍成立");
  if (sg.lastSell === T.iso && sg.mode === "flat") lines.push(ev.cond && ev.type === "buy" ? "・今天盤中的賣出訊號：收盤**未確認**，且收盤又達買進條件" : "・今天盤中的賣出訊號：收盤確認仍成立");
  if (ev.cond) {
    sig = ev.type === "buy" ? "🟢 買進訊號（收盤）" : "🔴 賣出訊號（收盤）"; lines.push(`・${ev.why}${ev.type === "buy" ? "；回測規則為下一個交易時段開盤進場" : "；回測規則為下一個交易時段開盤出場"}`);
    if (ev.type === "buy") Object.assign(sg, { mode: "long", rule: ev.rule, entryScore: sc, reached: sc >= SS.exit, since: new Date(now).toISOString(), lastBuy: T.iso });
    else Object.assign(sg, { mode: "flat", rule: null, entryScore: null, reached: false, since: new Date(now).toISOString(), lastSell: T.iso });
  } else {
    if (ev.reached) sg.reached = true;
    lines.push(sg.mode === "long" ? `・目前：訊號持有中（${sg.rule === "cross" ? "負轉正" : "評分達標"}買進於 ${String(sg.since || "").slice(0, 10)}），收盤評分 ${sc == null ? "—" : r1(sc)}${sc != null && sc < SS.entry ? `，介於 ${SS.exit}～${SS.entry}（轉弱，尚未達賣出）` : ""}`
      : `・目前：無訊號（評分 ${sc == null ? "—" : r1(sc)}，買進門檻 ${SS.entry}）`);
  }
  // 評分快速回升（只提醒，不是買進訊號；與 App「交易規劃」同一規則：收盤評分比 N 日前上升 ≥ 門檻、仍低於進場門檻）
  if (SS.jumpAlert !== false && sc != null && sc < SS.entry) {
    const jD = Math.max(1, Math.round(SS.jumpDays || 3)), jR = SS.jumpRise || 50, jf = tc - jD >= 0 ? scoreAt(tc - jD).score : null;
    if (jf != null && sc - jf >= jR) lines.push(`・📈 提醒：評分快速回升（${jD} 日 ${r1(jf)} → ${r1(sc)}，+${r1(sc - jf)}），尚未達進場門檻 ${SS.entry}，不是買進訊號`);
  }
  sg.pend = 0; sg.pendType = null; await kvPut("sig", sg);
  // 二、你的實際持倉（依 App 已保存的停損與出場規則）
  if (pos && pos.side === "long") {
    let line = SS.exit, why = `出場門檻 ${SS.exit}`;
    if (pos.entryRule === "cross" && isFinite(pos.entryScore) && pos.entryScore < SS.exit) {
      let reached = false; const e = bars.findIndex(b => b.d >= (pos.date || "9")); if (e >= 0) for (let j = e; j <= tc && !reached; j++) { const v = scoreAt(j).score; if (v != null && v >= SS.exit) reached = true; }
      if (!reached) { line = Math.round((pos.entryScore - (SS.crossTol ?? 20)) * 100) / 100; why = `負轉正出場線 ${line}`; }
    }
    lines.push("**你的持倉**", `多單 ${pos.lots || ""} 口，均價 ${pos.avg}｜已保存停損 ${isFinite(pos.stop) ? pos.stop : "未設定"}｜收盤損益 ${Math.round(px - pos.avg)} 點`);
    if (isFinite(pos.stop) && px <= pos.stop) lines.push("🔴 收盤價已低於停損：依規則應出場");
    else if (sc == null || fa.coverage < s.minCoverage) lines.push("⚪ 無法確認：評分資料不足");
    else if (sc < line) lines.push(`🔴 依持倉規則已達出場條件：收盤評分 ${r1(sc)} 低於${why}`);
    else if (sc < SS.entry) lines.push(`🟠 轉弱警示：評分 ${r1(sc)} 介於 ${SS.exit}～${SS.entry}（不是賣出訊號）`);
    else lines.push(`🟢 續抱：評分 ${r1(sc)} ≥ ${SS.entry}`);
  } else if (pos && pos.side === "short") lines.push("**你的持倉**", `空單 ${pos.lots || ""} 口，均價 ${pos.avg}｜已保存停損 ${isFinite(pos.stop) ? pos.stop : "未設定"}（策略只支援多單，請自行判斷）`);
  else lines.push("**你的持倉**", "空手（App 沒有記錄持倉）");
  lines[0] = `${sig ? `**${sig}**｜` : ""}📊 **收盤摘要 ${T.iso}**${bars[tc].provisional ? "（日 K 未公布，暫用即時報價）" : ""}`;
  lines.push("_以 App 畫面為準；推播只是提醒，不構成投資建議。_");
  return { text: lines.join("\n") };
}
async function alertApi(url, req) {
  if (!ENV.ALERT_KEY) return json({ error: "尚未在 Cloudflare 設定 ALERT_KEY 祕密變數" }, 503);
  if (req.headers.get("x-alert-key") !== ENV.ALERT_KEY) return json({ error: "推播金鑰不正確" }, 401);
  // 多裝置同步：參數設定、持倉、推播選項存在 KV（sync）；用版本號避免兩台裝置互相覆蓋（版本不符 → 409，由使用者決定）
  if (url.pathname === "/api/alerts/sync") {
    if (!ENV.ALERTS) return json({ error: "尚未綁定 KV（變數名稱 ALERTS）" }, 503);
    const cur = (await kvGet("sync")) || { rev: 0 };
    if (req.method === "GET") return json(cur);
    if (req.method !== "POST") return json({ error: "請用 GET 或 POST" }, 405);
    let b; try { b = await req.json(); } catch (e) { return json({ error: "body 必須是 JSON" }, 400); }
    if ((b.baseRev | 0) !== (cur.rev | 0)) return json({ error: "雲端已被其他裝置更新", conflict: true, rev: cur.rev, updatedAt: cur.updatedAt || null, device: cur.device || null }, 409);
    const d = b.data || {}, out = { rev: (cur.rev | 0) + 1, updatedAt: new Date().toISOString(), device: String(b.device || "").slice(0, 60), data: { ...(cur.data || {}) } };   // 沒傳的項目保留雲端原值
    if (d.settings) { const m = Engine.migrate(d.settings), e = Engine.validate(m); if (e.length) return json({ error: "設定不合法：" + e.join("；") }, 400); out.data.settings = d.settings; }
    if (d.positions) { if (!d.positions || !Array.isArray(d.positions.positions)) return json({ error: "持倉資料格式不正確" }, 400); out.data.positions = d.positions; }
    if (d.alertOpts) out.data.alertOpts = normOpts(d.alertOpts);
    const txt = JSON.stringify(out); if (txt.length > 2e6) return json({ error: "資料太大（超過 2MB）" }, 413);
    await ENV.ALERTS.put("sync", txt);
    return json({ ok: true, rev: out.rev, updatedAt: out.updatedAt });
  }
  if (url.pathname === "/api/alerts/status") {
    const cfg = (await kvGet("cfg")) || null, st = (await kvGet("state")) || null;
    return json({ webhook: !!ENV.DISCORD_WEBHOOK, kv: !!ENV.ALERTS, position: cfg && cfg.position || null, opts: normOpts(cfg && cfg.opts), syncedAt: cfg && cfg.syncedAt || null, state: st });
  }
  if (req.method !== "POST") return json({ error: "請用 POST" }, 405);
  if (url.pathname === "/api/alerts/config") {
    if (!ENV.ALERTS) return json({ error: "尚未綁定 KV（變數名稱 ALERTS）" }, 503);
    let b; try { b = await req.json(); } catch (e) { return json({ error: "body 必須是 JSON" }, 400); }
    const p = b.position, pos = p && (p.side === "long" || p.side === "short") && isFinite(p.avg) ? { side: p.side, avg: +p.avg, lots: p.lots | 0, date: p.date || null, stop: isFinite(p.stop) ? +p.stop : null, since: p.since || null, entryRule: p.entryRule || null, entryScore: isFinite(p.entryScore) ? +p.entryScore : null, contract: /^\d{6}$/.test(String(p.contract || "")) ? String(p.contract) : null } : null;
    const opts = normOpts(b.opts), settings = b.settings && typeof b.settings === "object" ? b.settings : null;
    if (settings && Engine.validate(Engine.migrate(settings)).length) return json({ error: "設定不合法" }, 400);
    await kvPut("cfg", { position: pos, opts, settings, syncedAt: new Date().toISOString() });
    return json({ ok: true, position: pos });
  }
  if (url.pathname === "/api/alerts/test") { try { await discord("✅ 交易評價：測試訊息，推播設定成功。"); return json({ ok: true }); } catch (e) { return json({ error: e.message }, 502); } }
  if (url.pathname === "/api/alerts/run") {   // 手動檢查（預設只模擬、不真的送出）；now 只用於測試
    const dry = url.searchParams.get("dry") !== "0", n = Date.parse(url.searchParams.get("now") || ""); return json(await runAlerts({ dry, now: isFinite(n) ? n : undefined, forceSig: url.searchParams.get("sig") === "1" })); }
  return json({ error: "Not found" }, 404);
}

export default {
  async fetch(request, env) {
    ENV = env || {};
    try { const url = new URL(request.url); if (url.pathname.startsWith("/api/alerts/")) return await alertApi(url, request); return await handle(url, request); }
    catch (e) { return json({ error: String(e.message || e) }, 500); }
  },
  async scheduled(event, env, ctx) {
    ENV = env || {};
    if (!ENV.DISCORD_WEBHOOK || !ENV.ALERTS) return;
    ctx.waitUntil(runAlerts().catch(e => console.log("alerts error", e && e.message)));
  },
};


const ICONS = {"32": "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", "180": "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", "192": "iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAMAAABlApw1AAACQFBMVEX19/7h6f3e4/7Q4//Y3fvL3f/S2PbM0u7H2v/E2P/A1P3CzfG7zvy3yvek0chc2E2wveWksd2drdaYpc+lncOQmsSMmMyMkap/mLiCjr99isZ9ibh5hcN4g7NxgLv+SEjIW2H9OkHJNEBte7dmcpZbZYxYVHVHX35JVoFIUHE8R2IxNVAlL1IhMFwhKk0cL1QZK1wXKl4XKlwWKl4bKlYXKVwXKVoWKV0aKVQXKFkXKFcXJ1cXJ1YaJ1AWKFgVJ1kWJ1U4IjsaJEYYI0UXJlMXIUMWJlUWJlMWJVMWJlIWJVEWJU8WJFAWJE4WI04WI0wWIEMVJVMVJFAVI04VI0wVIksVIkkVIUkVIUgVIUYVIEUVHkAUIkwUIUkUIEcUIUQUIEYUIEMUH0QUH0MUH0EUHkIUHT4TIUcTH0MTHkMTHkETHj8THUATHT8THT0SHT8NIEYSHD4SHD0SHDsRHDoSGzwSGzsRGzsRGzkRGzgQGzoQGzgQGzYNGzsWGTISGTcRGjkRGjcRFzIQGjsQGjgQGjcQGjYQGjUQGTgQGTYQGTUQFTAPGTgPGTYPGTUPGDYPGDQPFTEPEy8PEy4PEywPEi0OFzQOFC8OEzAOEy4OEy0OEjUOEi4OEi0OEiwOEigNFjQFFzUKEzANEi4NEi0NEiwNEigKEi0OETUOES0NES0OESwNESwNESoLESoLECgLECYLDikLDyQKDyQKDiMIDisFDi4HDCYHCyAHCSIFCR8ECB8BBR0BBBoAAhsAABTABt/mAABOT0lEQVR42r29iUNUx9I2jhISRP0CejXGxJgYMAJCYoKKMbig4C6boIISZAubIJssGvYhDDAzKDgIYUbEOZpZBEQFEZd/7Xue6nOGMTG57+/93e82MDtn+ulaurq6uipoeGx4lA23A7gdHh5Du317dHRsbHx47PbwGN7hq8MDuMOLD/D2A95MTDgcY2MOl8vl4AM2B/95wjE+PDrOp/w4/ntgWL07fFeuPj4+zsvh+fBtacNjE/L+hMPlGBsfGR6+O3ZX/uUuP3UXHZOPOMaG+Vm0cfzr3dv6RYMmhnE9aQOEcYcfGb6Nn+HxccfwxMTYqP62wjHxYNyFbxobn3DhHs3lxPcKgPE7Dmk+xx3HOB+MjI+Ms0PqZTzDHx7cuYMvGR8ngmF9wCbGHfgbw4WGRybwzXwFz/EtEwCBD+EDjjH1aXxygvdqWMaDOG4cEZ0O7OOwGoAJDozgUe/gFfTfhf4+wOiTAK4HHH7QYEJv8kRIwj+HR3rudmma5nLoTR5wQB0ThMDu8GJyCQfHhC88ADkmxl2OCUXc4THe3plgn+RzEwbRxseC8PAOuwnygKa4n7iD4edncdmJ4Tu3x0bv6gDknx84PC5+Hfs5wW9w6X3CY3zPaEDD9WRIOFy3waD4QwOFQKBxvWfqa/g3puDjUoTjmNCv61DfMgEQ8nj4jkI6wX6Cy0GBO0Il/E7cMbgVtFNjNSF0YG9u49EDXHUM3+HSx1lgqidu+baJJ4v/tqH/jnEZUod0/AGHAI/lug65MQiJP49+ZSD2jxSgKN5iR0GBYZE+DPvY8LhBookxg+TjMnyjSmjVyLs9Lo/m8clXUPJcPj71OR3DizHrN/ylrX/3tfiFYbmq8JM+GDLGMiYuj8eNx26Px+Hzuj1420cUHhcJp6CQzyAiE9QEjvGgBxPDSgYoHg5FzeXuC7tSVQAnETzgF3mkxx4Prqyu6EL3fT7NO/Bq+4rgv28h8he7MDzuuDM+Nu5QPeNVKFRgTYfLy9Hg0ACIS/PhXa/L4xUULoiUIg57j25SyMcdQZQHEXSKlWK3CZE/l8GRorjwFdQED0QMXU5cH3JJ6hLugN66lrYHrwn7p4Z3Y590demfd3g8Pq/LoWlKujHqpInPJeOuOYAECHz4kI/vuB0khEuXC0MrBFHcdX1GOaJ8ivC7XT5dZwjr4Hfc5YIO5SXcms/jJ9HEbd8rvS29jfZTICQkcOxDlp8mv11SH371yofx5iBIt1w+jQjQUc1NCG72nlBAW5/PrWHUCICqjdpPRhdDGvRg3PGABBjH/DGueHFC8GFEhAKi013qFxfEdd1kVfkqkGTs9pOUqKioyMjIKN6R5devX8e/P7X1ShY2RS23tifUNU73hHAGhszJrrOHIhHy/W4XieBzeNxOiIXH7RJW47s+fL2mBQnDgMOHMd9NqD4KB7kdTo9D6QKf4iWqNxe5yAm1rhBBcw4PLMSGhIaotmLDm6lHj6akTerNbtcf8MVHzx+sDVafDQ0JjX/OSc7tVnzp8zoCVCeBUMycYFZ8oQNUACKvyIab71EKFQuhtzKnjIzg+QPMrB59QLTlaYnkUpOMTLWq97dv3boFxl+IXbNWb2Ebpuo72juar3dcv369vr6+8XpjI27r6+vq66vr8VJ1e2m4/9Ph8c8H7t4evTUwLD32+JzGl01wfMhREGMRDLdX03xeH2jk4Z2L7zjIfi4FwCGqaGSCo0HYMg5uN9jRo5PMr1XHjQeOYd/CkycLC0/exAaHhq1aFRoaGhay4VFzXwfadb01NhJBXR3u8Axv2FJW6/RaFRKS9wr/v7Cw+GRYEV1zBU7Y6LuHAuxzQJ4h2iABeAk/XrxGVeUjb2AeeMCPKz2E0ddIHsXvDq8SGxJ2TO++GCjyeHQhdr3w9foN0f4Wa5PeN6G/HP06tupq3jaCCo1N1ztKv9EFYMeOqPX6BWIWR0VFCvfrE5oMm8/BrmJqAABR1F7RSbzRSC+XAKB+hCodgQg4+T9q0Pnnc/mZ0iGTh4PTHwwC2gRdCzHBq8DIq4LDnz8HdwvvT6LbTehrLX4aa9GuslXXluJhKZFcvz41Pz//nH9Lo2tDVqGFBX+z2MUrwu5wgj3dhlrCjMluEwX7T6EWmmAihfZFg2bSgmg1OyaU+esgCZxOr1yEdDS4ib1XUwKmjAVlEiy8iQ0h56wKDU+pr66uLi0tzcsrbaznuNfU1NTW1Fy9WslWUpJXhYdXcVMKCJV5+GRpdX19R/Jadj9sTcj2twtLS0u8JrjF6L0YEiSAjL1PA/97XUIKzac0LHUJKADWGaFVMiyzu2gvNeNRO4AgajYD74wLoW5Px8ewxcbEbo9QbUMd2IbsUnu1VlppVdXVqqqqkpKKipKSkuJi3JTkVVZWVAJDbSNIRHm4bkter18gKjZGtdhph9Pht4VcinEc7LNGNeWjgEK5qAlPPkhzmobEhGPEzyoefdDFRHMrEsgUgRvHnYGlTcGrpIVE3G3v6Ou4Xt/d1FhXW321FMxSU8nOlhQVFRcXsRUWFV65kluIR8Ul5fJWVW1tXWkt5AFiomQ9b/5TRcqw4PWLA9DttBi9wjD6+KP/xCF90sBXHpefM8aDZJk0QQB3jG6rt2hJuZWB5VAzHHCA9V9uCl27ds2aNWvD1tspsfWQ0qsY8BIMdIV0sqgwF+3ixYKC3NyCXNUu5l4pLC8EkpKqGhCHpKqrq6de6qif3xCGK0KvrtqwACtjzKFWSj6ysE9voMaYLIe8IuHU9BMjXBeRhYZHAUCZmw6/4ge5qISEVmKd8xbW8tLbDcGiB0ODIybrr0Ng0f3KqoqyYrJKOYa8sBCdv3jhwsWL0vGL+RdVK0AjjPLiopIKikR1TR21a/3z9XLF0NDgdW8WlxafKFbGOIPxHZRal5guY2PKxncZLCIriiC1UHOMTejq1+fSDSsP9a766Jgo//Hh6baYmO3RkZ9t+YxtU+RgHTi/GqJaXFxWXMTxZY+lyxcu5OAHd2w5OXxKEDo90q8UV1RWXhUFC70UtYnX27Lls8jo7TExyUTg1KhHNGVQ+AwTDjaOhxMCuMOj1PodkYFh6aBb9ZtD7vSJhQyrxzXmn1jGBxZjQsNCg2NePX9OPTg/1dhIPVmhuP5KLkdYDXbOcjt/3v8QIC6o93NzwUslFSXQsHWNHR1T87zg80evdkIQQiJfDXipD92aU61wMPV7fH4Lg1oI5oTfGsXqbnhkTHVRTdy8AdHIeF6u1/mxYV3zg1lXx05RD5ZW5uWh+1VVlcWU2MKCi/7hRsuWpj9MQzunnp7HB0ggIUNxSQXUEuY4uR4U8d2dEITQyCUIApaiLr15nJxxlYHj4IJBuunRWSOIlseIkhoPjAePZth/Pp+o0/GREZjZmPChqN/CaAhdtXOKKqQOar6qUvRk0ZVC9J89ly6nscfZaefQsrPPpZ1LU+1cNl8hiMuXCYJUgNRAFJQ8N4ESO1eFhgVHvl18hUlhgb1V6sRp2GOki0iw2z/FBsFkw1Q2QfHWOPowobwu6b2+GMXbEwPxsbEx27dHY/LftCV5sFqm2Cr0vri4vAxSW1CQj/6nvduyzmZlncs6429ZaWcUEkWI/NwCatdyQEDDxH0dM8MWGNwQhO0xsbGxtOWWHRn6PReztBQ8SsG7HEGwVGWB6uPLbk7fDidWpLQ6NCImgid54WFhNL/CJ2EIdEvvoXHAOVek99J9AXAuS/UYt6dOy+PTp06dOaU3BQQfE2YiI+HfyzjfVXGCa7zeNz8/+SoyeFUIrMPwLs5qDiUFYGSXmyxBy0gTNaQYxBUES1sQuGUJ5JSZQy2FxL6CSX17YDolnIp/bVhEbXNpZR0GrKSkDE3vff5lxezoGTt46tTJU6fR71OnM7MyeX/y6EnV+PgkYFAici6fPw8q5HKWKwYtQQNgKK0vfR6FeQYTzdrkJ7fHwC2al/aFwPBgcUDjDrYEBlr1Mkgx+phDpgdZqnucruWZDirgyZNXbWtCOVUGR9iv12P4KyuKrxTlkvPz8y+c18ee3T8lXTxx4gTuTpwkDvb7xLFjR9FOnvTjIBmyoaAu6/JczImBotB4vXQ+agXn+dC1bUsLTzCemnj/xLSTdSdUjSZGnceJGdsRBEEed+JG2EqmbTfU7rInzTeQvDM2BotELgcjwf6cdIvUZFXA7ouSSTtz9owMNtpRaUBx9Kjqud6OHcMrgHX05KnMTHBZdjYQ6IxUVFaipuemut9jNsHCjohYHxu/MwVGhNOlKXtA7DLqF018Fh5xusAzRx8o171OriGdsmAAKzl1d9Lows7Va0NXlz7ikvDRVG0tRRdKs4CTLbgAaka43uj9CenyoVTp+0+pPx36yWipqQYSgDh5OvMMRDz7UvblC/lgw8JCJQi1dU31k/Mwy+sfJa8NC1vnnHZqLk23ccTC9ImfyMX+c0qeAAD444ZhB3mctFndPq+mnGJKA2HZAl9IePIgFH9lcV7t1RLMubkUW1Gb58A5Z06fPg1eF1Y5dhTdPISmOs27H1UDAjw5elSHcewkIJ8+e+7cpWwwEiEUKZVa19RYSmP1kXxv6ZNxp9NQQYZLEMwjU66wiZgSXGThY176kpzihtF5aMwzsRi/Bhoh73p9Y21NLVVnWSGNhcuXpf9ZaWczTwmjn1Rj7m/7Dx1At/fv24dfaT/uF0iHjioS4dOgA8hAKlzOzwcRgEG0URNtxKnYNQDQtjA97XQ6l7WRLDS5EACzc1EDABNqrkWvvSLHUP/yR9+Gb7jtHkZi1bo+Gp0Q3rLy8kLYCxh+mZbOnTmTman6niqd51ijrwekx/IY9+rmx31E9OOhVJ04RHLitLBS9qXLxJBfcAUQYGoTwWRy+JpV4W1tbY9dDgAY0xeZLi4mqYvcdDr4nM4gJapOWTvTzPByIe+lBe0YWIoOjwhfHxu7M76bRhss5rLyMqpNjD9Gnw3dPwnOSU2V3st479kn/d+zh3+qyXODEj/+hJ/9h0QqqKkyM7OyLikIBYVcMFylnd3XkbxzZ0xEePi65IWR5cUKjRywkEeGHOKhADjRd0BwQgJgSTj1Gdwx8CoqeE1IBDw8g40ydxWJ5sdXZV+6xFkqE8N/nL1PTT10SA07e3pAOr4b7fvvvpe2Z8/33+/WgRgwSIzU42Q+6KSsc4RABEU0kKBOO/om78LjFBYWCmeqOEOUq8RHTa9WuyCD93EQ5i4npl6nU9wuPjcVr8x8dHV+s4qunsq66lqsQsqpfAoKOPoY/rPo/unMk8fQdXZ///4DHOQ9u/UBZ//R8+++Ewh8KM/xnkJBvvqR/3oy47iShXNQSFwzKAQ0jeqnYulrisUqZ1iWW7CO6EuhcQcV6qWLiADYdZgNTq/m443spozfGVhYXHi7fcWqkA3zpY3ofgWMHk67GH6wf1YWuPfkyYwMdB7dP7D/wAHFNxz33ft4sxcd3sX2/Z/aMiUUHx06Jlr1zLlLsPNoIZVXQJS5WLMnr8VKJ/bty6Un0JPiCfKIx5fMIwvmx1oQpjmvE/YEmMgryla8SxMDCzEbNsGu2gFXD7wMley/ApB9Llu4B7rn+LHj+P79+9l9AUDG+V7Gfpe6+z4QAImx6zsdg06IA4fIgCdOngYRsmmpkovKIcmNTU2Qgxh0YMumTZ9wU8EnuwdUnrIvR6bXIMSUcQ69k+ansVgbH+6iTRX82aup+cnGRqifcgGQLwTIguYH92dkZIAHDkn396n+s9Po8m7+gQTqmTQ8+k5+dDwg0z4I+/59AgBsRHUEC0kQlFTU0DrtkKXOYgSsyNjFUScXJ6LiveAecavQB08A0D5ObodAsxr9B/9HrlobumU+rxTLRqp/HUAOBDiL0puJ/mfo3M/e45d8s/f7vegd+68QSFNodDAiErt37xEA+/aTBLwUrghdREkuKCyvIgkwHzTVV1+/uz5sbVjMYtewg54KTe1CeeiooPKBOU3vOzcTqInwInw/48NPFp68jQwOC96yUIqlC+cvUAD8A8NNun/iRKr0Xucdxfl79+76Ye8Pu3b98MOuvzSiCGhCAtBg9x78+/79h3QIVKfZl38pKK+oqtH9RyBCRHBYSPRbeFDhzZXFFndsuObFYycBwOXolJU/VsA0O8aGp1PgtoqE/RY9VdtYXQMHQlV5TS3lmFooW+YAfJ1OBiGFQYz9+w2R4AOdPuSS1AOH+Bqf6B02GvRoFrt+KRud/6WgjONfU1dLCI3waE9Gbli/bjsWOPVPqIi82ItT3haXGKlYkdHtRTcdaUKn0hj4P2TNiqgF2/PJUgx/TU1lVU35g6czf27TqskD46n+utypG//Lf23T/mu8+xn808wtesBknTY1ZV/asDIsOBqLfY+Ypm66HMT76OSa2EcRoFsaizPs4zgowKFrQ6Lm4e6sFvOnCgCGZx/e+1MbGeHvvXsPHz6891Bu8Vi99dDf5LWHgc14V17HVd655kPjEl0V4qWEKFTXVz/fErI2BABcDnGre2g0eATCeJBLNCdlgopU5gBSYG3ojvk8ejsBoKq8vLzi9ds3b99pb/T29v9NWyiAINTUko+aque3hCoA4icSR5eyRScmgpSN5PD6vLKacTjHYUKAhVZFAwDsn6qaivJBbXQm6pP/YouM/GT781ujjWAjcbvMY0RDtgsAB0WVe2XUN/CXBCm7woc9HOUJdgwPtFGFroqeyhO3T01N+a1n916EB61YEfTfaitWBn3y9t5cHwBwRih9TpbYvkiTQs1U4mPnHvZYkPIkckPZQUF2DC+8egkVumbFjvniSrhh8Zf7/M2rt/9a+eHKf/jG/2z74MOVW96+fD0IdUQ5yJvfsiJsxXb4ixbGXGp1oxYsD8hCyinq4D6shmiBhdio7VHcM93ZXQyfflVVU70NOwKx4R989OHK933Zyg/YPvyQf/+ptnr1B5/AFZXc3d1EAKWDMVFqGzf2ifJdGxEUXJFN+CNOoIUmIMArwoJ3vBqc6i7m1kRFlTby9pOgD1aGy07v+o3/lcZviogIj116PFRFBNW/z//+hh2D39TBnSSxI2TZGzShnNmkiNfJNQBUaNiOyZT0PPS/uLy8dubem09WfPiBArDxvwdg3bqI+KUZO9Y3mNJqS/Om0LHQKALQQyHoL9WwzTrOQBaPileAB5oqdNWOqeKrstdSVlYz8/CtASBCbbjrW/HvaX/z8v+wbdQvor4EAHYuzQxVYRqtVf4iqFJSgIESjEugLsJOPQWYERAKwIgACI0GgCpxfALA7Ot/EQAWlzt27Ij+L7TtO8A/6wTArB0A4POqI4AQBeAObWnNKa4H7FLCrtPDRWQXu2tpCwH8nl5VSRYqKaqZBYCVH36wOnz1v16/xgyDG/n9d+1/8JH3t1dvX2yIIIKIna9m7RWwBCqqahsrCSB0y6sBpyzhpf+0P4Oo/L1wXGAKGLkz0NW2iEkvLHpSASgCBXQAH64OWz83O/t4BIF8etM0ufU/Hx/R3n3ONqreGRkd//s2gqZpjx8/fogHjx8+bVsXrgAsCQA6jKBKwUKrtnAuYOwKZi1ZQWpBnBHocXQ6RkaGF94sgeFhN/2eDv9bUVFZUaGfAusjPnnx7Nktk7mzs9PU0dFns5n7+NOJ2ALsVprNdpsZ7/WZbXylr6/PbsYN3u7sM3V2dJr67EP8vAkvdfaa0Wz4NO/78dtvttmGhuyj8/P2W09fjHy2YcM6EWICgB0D+7SYPtPgTW+X3ixyGnOI7SMAYE1zbeYF/y/EREbpc0BJRTE2SK8UXrmqAKyMfHvv3qg2bm1tbW5obm5tNRUnVfS0tna0Njc1NF2/3jpYlFbX0dyMVVRzU3NDU1NrR1paT4d8oJm/Pc1Hik09aB03mltae3r6mi5W9vF5T0tPS0vLjQ7AnCz9cnubfVybefayTbQQWAhOcEGQNxgbKTE9kTELw7Q/4TVl3EwQglm4tMQUMNL1aovMAVPz6D99EBcLrhRUzhgAHs5YO1p7bvQ0N7NLlpy4gsHWG4CD1tTUYMqJq+hrwlsN6oXmpriEVr7fKv1v7rmecGawxwQMrc03bvS0mqqTLg5K928IgpYOAIj/8ss2W2/vrdkXCsDSrK0QCIoA4WrV4PzUq+jgsBVb3gzIzjGDaUQLUSpgm8o6GG6UHb+nYOenuKTwSgF9lhUC4KMVkW9Hpm0WU08Lh7S5uWnwSFyxBeRoRefZetIIoKmhvh7P8dtaH5cAvK2t8vEbzabquCRLD/7/RgtfaDbVJFyw9HR0SOfxUktLT7MtGQDs/f1dM8sA8rGSFWdRbXVeytSOMOyhAcBjn3CQAmA0ANgiZnQxdn2LrmAFCQ90fvHM7CuoUQC4Nz04KAOI7jQ3mNLifrYYA95c32BKiks3NSgw9ddBgvq4OFNrxw0CuNHRIgBsGPEbN4CgVQDkWMg7fgAdLZPJWwHA3DM0QxZaLwAuF1zMhd+0mDsglfM7qEpJAZDALU6UIM4AuifXDwAuRPAPXBBAULQMYMZCDiALo9vWtLiLBACJYJcJ4Oeeptb6+gb+NDW0NsTF9bD7N0gAAZBobRnsacELDaRAZVwa/r+FPy0QHkgB/KFbtwJA5zsA8ul/Lyyk810BgCp9TDH2ifUTJGCwiyO+0M8wW2MWLiku+pmbL9yKK5wmgA+CSAEFoAUj3tRgTYo7YgEHNUh3GoQCgzL84CKRAgDgiLPLN3p6CMAChocQt4oSuBqXNkh0LbwkKNHT1y4AhtpNBIDYOwCYs2VfFkdFYRH2cAAgeG3oZ0ukAAPUaEBzUe9TE9lw19IncKXs+KNIdjB+AYDzFy6XPZx9tQGzWNSbew/NfaaeG8LDDQ0WAqB0qv439CgAeFhPKtQ3N8fFtXb0kOVabtwA8Mq4xMHmHtONG5TsjlZTTVxanwy/+m0xmWz387Zubb9v6+iHEAPAOgVAtsdz6a8rnopGBz9ZGuBWk9rBAAAnPVtwpXumJ95+Amfujqlc+NBzja27gunZpU/CI9ZGvb730NJHIaQENNebAWCwmRQgoKZ6ADjSg4EXhkJrBQUgxOA4DDiVTXVcQg8emG7IqLcO1sSd6WnmcIgQQAIsbcmHt249fPjw4FAAgLTz3EzLz6XfGgBC1wR/8sbzhM5R2tWYB+ibgEIac3WVtt3b8lF4eMxkLvYfC8SHDjduAIDpPrBDMyeChuuqw00cf/a5qd5EQEqFEkBza3VcnG0QstBKIW+lDCQMdnToWqm11QIAg9C2upDAlXv/yy+/3Iq27X773DKArMv0113AtjimpqmY8PC1W+6lpLT5sJhhLD3c6wz4dU0MLEWtDf8oqjo5V9y4hfnYgOPOe/YFbU4H8PChucfUa4EgdJo6m0GBdLsJL5jQwCPWxLhiG8XVZMKg3mxpgRq12/Geme+bevvz4hLttj6TtB6TZag6Ls3ecwPv9/X2mi0Wy28KwFcAQDXqB5BDAOcRrsPNj+Lk5Jbo1eFrYVYjaH1sXHPJmtgtC5mQNcFRC3W1FSUkgOyewg196bIfwKyWlJiI38SEBP7FxX2bpB7zJonP5Qk+g5aQkBQXh5eT+B5fS/yWn08KaAnLz7DrmpN8DQC+Qtt2LSUQALag4PWFKpINqKbr89Hgc1ilYxItjXghFQaiXClR8+lVJSBALuQ3B/uPcEPnuGZfAUA4KDAe9x9tCe88SYj7geNPAAcTlAysB4A+uOywdQBBLviZs1ltHuRA5gKYzmN64CskekLWAXBmFVeV0IvL/mdzCykQwHTllRqEBqlWnxaXxifqhZ9zq5Pjkqr976JBBoqL0/Py8viZ9IvpeXEJV4qXP1B5MS7pSu6V4mLECtb++mt1dcq1bV99pSiQBwpsJAVezgIAeqFIAKfj1dq8eR2AHA3ARKZHyRkA8qq4kYHYB4THpDFYI9sPAFrINkiulWbPibsyaTJRJAZNN1puYGKrtg/iDbxw09Tba2mmDPRMzt/vNZnNv1ltDXFJdrxnMffyEpbJmrhT9p4ey9BQ/2TK4cOTNvP9bVsVAJGBjVigAcBgJrzJZ85RjsFEFe8C4CGUINFBPpcC8M18MUSg8BfKbxa2UEGB7Aezrz5TAKZtfT2chmX+hTH3M4QXerCF01lD65m4GlMrdSQ1E9QitU7nJLSiCUqyp7e/ElqHE27LjYYWzgyVcUkw5kzmnpb7h7d+eb+9/b5BgWUASwBAPuauPuZUirEfgPihcYJDxXwoCoR+Qxa6UnBZAggQcpJ5JpMUUAAezpg5E+tzmflIXHofrEv0pQXGQcONtLhK0w1Oqg03RK3XJySZWubRN7sJCwiTuTohbbC1g7YPJ4MWqNU0WqcWCwFs+zsA3RkIGMHuzbkc2bupuOqXARXHSMcWY5N1ADum0suLJHgG2zD4x9OnMrMevAOA/MFxbzaDhWBdUoPeoFEN465YDA1lnbWY6hOTeto5uDZrL5StuT4xzXSjgxMxxuAmACSkQZ2aBs3vB7BhIwHMdafCiQ8E59JyLnMDsLJYAXg1wOj7sTs05ryAwB2ZUHoj0ksKZR9D9pEY/5DlmlnSWeihADCRa1qarTlx6WBpUyfNeWWdFpt7SJIWE8YfN0lJgwSwbdBs7hUAOX1E10y7p6elFxSwUBpsU/MEMNkVAABaaKMOIIM70Zmnz6RRjAtLKkGBMBWWNiab2UGMLHA8weGL7diRiZrKLVEbwdnnzpyW6I0s1ywArFMAwAqdpL8CcAUdEDtsGQCtths3b9y4aSKAnnoCmGzHyrHX2pJ0wQKwFCAyYS9sIUsPBUDmr23bDt+HvHz1FW4mAwGknlY7yWkSFlJckj61A5t3DEuT8ExQgP3P2759eyQCKWMGc2FHn798/hJkWAAczdJml7YAwPbXI9M05lqkzz3NVixobEINWnQtAqCXlmVHD2djk6k1MW3qPgd3/r4F87f1t6QcMywGCjj5rA8UMHcoADQgth6+P3m/7auvJu/f778VAOAQAgGI4Gx2tkxmxYOxCNGMRIeTEbWPoD8QYHQxFqeL1s9jKVlEDuJOdtalsxKAcjzTD+DetAhxC0Wgtdl2Me6K1dQDZoHigUwQgJIJcA+tjdaES7H+wW3/bSr544+rbTdaOjqouWA8Vyfk3L/f1ysAyDmH77dNAkBbV7slEMD+Y6lEADm+dPkC5o28ysH5R3AzruKODSmAnY7bi7HYCFzXnYdAyKIyBeDSmbPCQalZ7wDoEeO9GQsVUOAK7XuyE+4UAAhpy42bsvI1tcZd2u4f3Pabk/Eff9zQ09AjEgxWM9cfjY89PNkPJtuqA+iaIoDJfrNoIQWgaT+214CAcozYWZDganVe+qMt9P8vDUwQgFAgFBEp3RJKhv6fFwASwHQ8NQvW6JYIAfCQK/DWVg55a+sgKGBqVgtcmJgNPTlxlT2w82FBC6Sehm+vbfcPbvvU/JGPP57843ehIP6hp6/0WgzV//3DSnTlQ21fbWuDc2YoAMC+DOweHjtxCmKMODtY1djFlx2bUJ0C8MwBwCoCwD4kYpk4C3MXEv0/dhwAZghgPQA8nOnDNDs4qOxJACDLDFKPgnFaLTnf1lCvw7AcNLV39puaEwDAGNwWhG1+/DEc5reo+SkTQ/UAsO1+fwCArlvth9tuwd9kCwDAXU3ESYGHoIhyQILKWuzY6AC4Uw8WGvYDKCkqKLggsbbUQYgkOH4oUwGIIAAajrq1CWMyLunMO8ZlQlJSmjxKu4ilxJmcpMzDW/W+XQP/qFaelJychp8jR5KvxW7d9mvpNT+AX7tu3ZrCoSf7kN0A8HKu6SB2oxFRgbCcM7BKL0KT1gQCwIJG027rLEQAuSRA2hnRoYyj+emkH8CM9m2A+fgtjOeEb/9kXSoD81DMl19+l5AYf3C7DmD7wZ0GgH3+jydeg4a6dinDD+Bacpo+FmlPlykAAAxVoxify8basrCiehkAdiWxyecQGQilDADARdrRDEFk1CGigDJn/RR4WA1zMz29+Arty+ozcRfxFCvtvGJE01XieVp1Ke5L8+6Dua/V1CddC+ibAaC7+GdwwpEjF+MNDbX8oSRFYZA2AMA+7JcDAaXgLAyiixACuFc+UwDgoAvCytIvxJDh3HwBQB3K0Laf9geykN1ug/XZCy62WuyQAbul1zo0NAS2N9M6rRnq7R+y98v0O9XVnrAM4H6LAeCPrltDv7XYbsEJt1XXUIcPb/sKOJJP1fVgmuN6uj+AhXbvl8AixORQD52/WFBMg04BoIuR5rQfAMK4CSCNZgQ46CgC2/YFUEBsIdo5ENsey88JeX09sBFMll7Mbc2WiwnVvR2YcifnF2T2uh8XAKDND+DmFORhsH8yWQB8xflr/jDMh/u/JLVabVDUN3t77Woe2EgK7Dog8V0MKkLEL6W4qs4PAA7tIPqDBEAEReBKgQRxKxFG1OShA5mzc34AXNHSDCAAUsBqsvR3tvRaYIX2WC8m1AyZ+3snD2/frnjjWKYfwPwygIY/Yj/+eKplsk2p/6147z4BtCcn9VjgvMYkeENXoxtJgV0SWfTjT4g2hSYFBYoqQIEtOoBpAnANUAuFRjRiTwbzcI7EEJ84puI+952cCaRAZycsZfjKsaCBOT2Edcv9+5YO4ho6AgDWfpoG/8LAAkLGpcPbtsFAA5b5egPA/NQiKIDTE23L1BEA/QRgMoOiN1sI4NNlAHsIAAhOQZHCQVSxzEKPfdNBcAkJgFURjbWyGruQAwKcZAjoj4xDfBcALy9OKBNm4nRbr7308OE2CwFZcxJq7P3WzqlYNXsBQNLUfenb/cmhmzho9fHH2K3tiFEPGgIACAsNHUnqsZp7cambHQEAanepeEfGzBLABc7F77AQglZGFQW6q6rKcI7ksh8Ao0D3HZ1+hwKmlk7BcIPm9BDlFVzcAlGwgAJ2a/9v93UAX23LTLC1wUTeNtnV32f+Yz4FKmh+/qZOiZg7qv9b/RTIAYBeOmFutvQHUGC3BBMKgJNpOoBiPwsRgObSASC0r+zn3PwcWtJUQQCAmKqfNL8MwJy+2dnCb+gAmWGN2jsVgN/MZlAEAIbshPSVmn6vJQzSxkff+nv7b96CJm0YsvsBPNeVD2wfrjsn7WmJPVYT3UydnYEstPeABNjtT4UQ6BSoyjOCP3yMWtR0UyKithKnqAou0hSFDjqhSLAvNQBAH7mf/NLZ2TFENdqrALQDQH9KYs0gVujLpkEmFzQE0N7fb/3tdwC4abcfMQDMG+zVb+unCU0AFvGC9XYGUKAWABiehiCpkwYLVRkUGMDeEsMuDVOikkfYLubgGAa06IlUxUKHpgFgnQIgnTeJtdwpANr9ADpvdn+DXv0WACAjyTbEwbVgC8x6UwGYrPYDaP/1sLCX1WzpbTdbrAKA6sBgoU+pRgFAwuv2iTWB2FKGBBYbExk80zDm/ACoRnNpyqUBwLFUQwaeAsBGALg306sA9NJfSABDNgXA1mfubfmdAG4uA4AQ24d6Mbh9Zmt//83JlI9jfhuaNFgo9vlNTBOY74b6LWYzJkJbWlKrWrKaWujc/XTzp7oQM5gWJEg9dooWNbdr0v0zsebDLqVmALhKClw4L7boSajRQz8inPiQHwBkoMPwCnWarARQP0QAbW0dHXfn56M/jlmc/30ZwMEku81kbu/HVNdnMg81ni63W39v8AOovibKB3uUfX2D2MOEGu3r4YK/uTkQAKJoGcnMmeBkZlrO+XyhwJZlCmB3wABQUyEAsKBHVGiqHoqesQxgxgoa91qsZutv5n47Jq4Bw5/cNZVM7Qj1mDIfSAGY9kNDVqvFbLXaO79NvjV010+BP6oTjoy0WfqteN9qtVntaUkWK9xHUKVWWqOfbt68MZkyING0BwTA6bRsACg2ACwNaGqDw89C5YoCAHBaAOynEOsyEP169mFSWg4MRt7k/HIxLelCypcynW7dlvJrzP/RO/arf/bKiE+i7ay35DMJSbk5ucnxDZiJk5OT0s4kplUU5/BAUzJbWmKS+hws7fRZBUCE+CCDOqGGdAAXCouqdBmQnRpQwLsMoKQQ50qohU5nHDv0k4SzLgOY0eB//pZ+2ISEnTvpiP7WcMfGZ0Qbwnkp8RrVy7VrJ7BiSDAaHyWJK7uQpkR3bZLyXL/T5NJ089Ia/Xzz5s3JL591EwDCTKGGaM5hw0kAbFkGACEeMABUlBSqFT2EmKY0g8wzZvxaSKusvJIOh23ur1iIQ83nHNGXs9tSumP8rFHPVeK27vrqpMSiSt2Zm/7zz8XpCWnVldXFlYMAMIj79MTkMhjmV9Kl/ZyelpjzMz6HI4o/V2OD4zM/AMZg74ZFmoqFMVaVcM+l+2XAy4Nw+kxMAOX0aslERlOIIfJ7jgsA0UIP7bDewNNq+vo1oabNcEW1z8f6hfNWF02DKXtPArQQDG+wP7l8qCUxx24dst38A/q02zxkr4er0WSz6q3PnpM4iFgEmOc2+63Zl8sAVFjwnn2HDsGcy8o5X1C2DMAj26yOUT8FsDkGEhDACf1Exu7UmQAtpFRQ+yQBlCXUDxgAuvwA4v8YEgCTtzoSkiwmf+vthxsF1qz55h8w5mxYOFR+d8bSp+/YwBQZSkvs0K9v4kz82ebPBcAPBxnHTwCpx9RUDABTOgBs1WM9sEyBEh0AljNHjwkFftwTwELT1Ni9PaZ5uKu2tl3LGOzyA3juB+AZ6iILTdr7kwCgj53r48wBAMlDvXAy2hriUxAHYoVv1I6VEPaXzPgFgIRmMx/iHwjgi891AHsYdf39Hs5kJ7Hfcjk/AIDmQWoSl58CiJAmD13O5nIAQiwnGgIAPJQvsHTqBv/2JsOi3NZ/92YsIcTGNNylNbFt26TNmpSE+a231yABOmyDlxfLlT9+xxoIAC7YzXJFsxWvAkCTWcAEApgDgL3o/26xJQDgXA4oUDxlTGQunh9w6QAGa5QQ+AFQBnanzi4DsDA4xt6mu6u21bTrGnNbv/XuH/MxmIn/uAUZMWP6tdhMiUnsbm+LAgD3erKtV9rNm+iktT4hxy6BNuyzWQeAvRCQ610Au4UAYgydTjtHW6L4nTWxQ18PrBusxTkZrgfEr4v1MObhA99n6AB2kIX6MOkjJkYpn2219kmuSw7P2/uGhm7+AQB/3IQ5h9bebh1sTUhCZ8yctUGFHlAgx27iEKs2JAAskGKzvEYW6u3sFZ77MwtRBBQFsOlYUFixbErQmPsrgGx4VY4ew+EMANidwQUNhHgH1wMkgQAQxmm91TV5WDxS9iGrAvCbzYb+kxUsEGLhGDJRrwmuRAWAPI/J1gwAaUMIc8I6GB+hLZSIgBt+2PwOgF0EIKZEKhwT5y5zoykAAMxpj9NgoWrZ4Mvn3sApOoUO7SeA2VlDC02beyF0Fj/n/3qL8goA/Rh3nQK2IStsjV4EcHUkJPb26uMNFuoHAJhGFsXnsDGuA4CFRoQiCgC09CIYrJcAZgngi8/JQnIWhNacWpJBhsuMmRheCc3LkLPbBoCraiq7xAUBDjXwxMK+jKcKQLSsyLDms/i1f6u9f0oAtFut/Te7BQAsZzXm/Z0JiTK2CkAnAKRZe6W7pIJlqIFaCP8o5AJNkshCYDdQQwH4nABqd+1R04BuC13gAZUAABr3BwwAtaKGMJNd4t6AAMCi/umc35gDAHMAgCZ7Px3iANAPALUKABkESgajmZBk7TX/Rh2D+cBMCgxJVwWf2dqQeMTai/5b5UWTJS2xqbODxuKfAOzjERxMAwYARG+l+wFIzJxhzOkACshDZ3nEjSdK9p2cnX2pAMwQQF8AgBqE6bUfPtxug0lvspZ+m9zAAbbq01cDANDXS0BAZS1OOGLvVOioVQHgos0EVuNT6B4C6JHoQJMBYHMgBfYfIgCuyMorAxY0hntdAOC8YYUCcA726DEebwsE8HCmH0Mog25QwN41hEWhnQbBrdLE2skhOywBmM/sZVNiEnx2VnkB3jsTAdhoXAtTWe0dZCFcz4pfK95ISjRh6YCARqu1SwdAa/SHfXsVALWkvAgK1CyrUe87FGjCeSs4VmgN8ZBn6k8HlgGsoxCLvZuTZOxlMf8FHM10hOHKSQlJcDvDL6w7rc/A3EyTRAZ4zpfEXuZhdD0tgG4/04Tm86QkPS9CctqRAArs3bdXtyQyTisAFTWGW4WZZBSAGAUAniHooXxY1GpFAL8qhHhOAECNajCHGbvxq+iea5nsE21kNhXlkbhsGyfK48AXAi1niRoxbhPEZW/c0PB+athCXA/wHBoAiDV9Pr+gvKaudHlJ6XyHAjjzjFUlT+txTQaDev+PfgBYD8wgfwVbuwKQcLED2bOq66prapAkpT4nsaC1iZmSVKvHPnFlTb08kufFCUk1rU36M5wZrkzIwTN5nwFGTWlJxXyAFyp7/esBocAuAsDB18xzVEIVARscsiYGgCXskVGN4sQ897kBIO0MeYgzgfhGdQDwTVNvKwC/JlTAWQ2Gt5h5a7uY0AQDCAzfb+FU1t+ZmMS3GZELJjeL8cZ5y4pl8G9WqNHEXLvJYqXa4vt2OLaokfDYRBkgACUDOAH4/b4fU3Ha7BwWlOVV1XV5z2WPjEKsKLAUw/0BnBuGhx2OiYs463+WjolDhndaB2Dpk/0lHUBcuX1wsI/WI905WCNX27h9JGrF1NHZkpCIxbBF1JCayNJsuO/Tp2baQpYeUat8qU/MaW5E490AAE0/cEFGEcBiIDsnHxErjZO2hS0ha0KwIvP418Th4as3xO/ceaSxgnPxBYZ6gIdSFYCXxkTG3QGocJ2F4q7Y4W2ghS3mcHJcJZSUFbqf85GpDzOxlXMUbXAopf7quDOciXsHqVTNFi5o7PJurxhz9rSEDt0sMt8KALB3325xzB0DBS5hHi6vydu5MzlyLWLjFgeYJIwRsI8dbaX3tiNnk8RK0BzCkUm4to5ig+3UrN8Wemjj8C4DyLX3iXVkAMgbMot9DJsMqr0lLsEiACzS46F6BL5yHujt54tWez1Cziy0nKhVLWYYcz1D8NJxpuY2qx/AQTl5nHqc/YcllzsZjY5GPi5tuysJboJUDrEnvjfbGSsxn65b1OfOyFn5Y4dOcT0QoeYBG0hAO8beBp9mGbzTJiryfmUOY9/Y2iuWnAxpfzPiREGRfgoIItQFAFgMD/v7IQv2BgCwoccUAgw9AHRAXoCga3R0GUC3AMAJzOOnFYArDL1EtAq6HABA4/l5Hj2ZL6kpZ8SfLCuxzZqRmjk9F+Cd7usTP5r9/v2p9Lgj1h6TjLjsDyTHpVs75bm47mzXSQGsGSXUHrYP4oOUOa2oYmfQnwq+lxUZbKEmSDgurz2dnXtZ+unmz3UAB9H/Q6nCQdgduMJgDznJ4ZMDiEEuL2PXnQNvolTYMaYCCsE55ls4cfxkqoQaKABzAel0B0aH8jpuLbeu0ea8oVtd6nEX7+2lpaOjuOcNn3eVto/KC3gJL47a8dz/73il7/otde2Hz57OPGvbqAPYfeDgvoO0I0QECsrSdQoMMN8fg78dPL0BAKQAQ84IgIuaLEnsAgq4lgHMzT1De/r0KW5mn714Nvv02dNnczjXwb9nz+Zm556yzUqbe/EC/8D35+QpPj/nb0/nZp/i/2efPpX/xnX5Ppp8+kXblk/X6abEbp7nhQhQCVGLFi8HPPFMuhbEwF0c0TUAVMpmMQFIrETG8dMP9J36t+w4+65unj1deOZvC3wsz1+8QEdw80zyAb5YfPFCbp8t4EZe4Ut87YXcqfZC/1OvLiy+HtkcEfGFHwB+uE8M1zSUkB+Aps7zYUnpVTkkVNBfKbKncLNYnENsp0dVsEfUi7YRdbo24DSu8UieBba2/z8tOTl2ow5gtvYgD1nTEtVdKiV+CjBFg9unZ/ZwCQUQN1rZWJ2HZGuXz5/jsuzk6ZOZEvAUEbH6o9Wrw/1ttd6WH61e/dFHH/HvP9BwqvGDdV8oW+hg6n54VI6fJgDOw3mGDOBAPY9xE4BTTvDhkBCC/vJKq6uKC3MLqIdOSdoQHcCHK1ayqduVK//5MOfK/1XDkUx1qwP4XAfw40/HM5DvKocOifQUpYUQdql5eRYuSE8xxzQkiCF6MzXVXVVTgpxl57PTBMAlTQcg1+fPf7R98Ddt5bqvZU1cu4cAqIMowkW1v0++QZZQYSGcIXb7DBZyOGbg4Y+J3LBpU8xkRXkBpQCblWeyMi9NwxqNWBfx0Z9PnC5/mfHwf3t29d2uq9OsH238+osvuKiHXx3LeVjSIEDur7GbPtuwJZrZACVhsnGGhumcxpFHkWfIQnAMsaSQMR9p584i5QkAvIjcuPlT+Oulfa7a5s2fLp/d5H4W2+b/efvc397z+hdff/E12hd0q+xjZqgTYsgV5N6PDgkL3vB2iSkaJBujkgGVzB3JMBZxgiMseqoIcU/Me4fsTVlZl6dnXwIArvxFYHvvt+tdCOzeX9oX6vdP7ev3tc/jFYDUoxKoUlCU/jtDLpEScxSHEL04CsojKHpxgBEiWPpslZyhqSrJzVXh0zmXfpmeeRn16efvA/A3Y/uP/ZfL/KX/f4Mk7wWD/pAK6sw5RB5fKcEcELImdNPiKPPBMEOG08g7rWof6IeA5vOuYjKmhy4HiUh+wax1r+1e1OY/fRMBfP6/6v4/NX/fv4gcGLmHebHvJ4SpnOLeGDxyxfMEsIEAnE4PU4JhUX9XTwfpYvz0J2LQlSrnBJgIIbCXu22jz56+3bF5+fLvMNEyIT7f/Pdc84+9Vxf9E/9EvXz6bKa2+xKsuMxM+oPKcDBXAr83LA07x3Hsx8kToD4ciMbo81AczInXWyT8OK+UHjrJ4AcAly7Vzj18vWPjO30KGPN3z2L/f5LfvyfS159HPZt5pqXuz5C8JXCJYg7DMSw5xcQjuU5JxEvHFiopjMsJb8038GYLTzEtTU42Xi2hVX2ZCH65XPts7nVMZNRf2/te+4805KSOhu03ihwskvMGKrSsqntycAEsFIyzlJqcpVTm9IRDSnswW8bo0jc4xfvNzpjYFJUJRtKBAUJ5wejLv29LS8bNf7DBqKvNyMQ6LFMSiOUXltWmIEHMjnXIkbw07FM58ZlXNQgR7CCBxgTtmnNmZmCJHouYyWLuuTIRZL7kBLv7jBaw2LozM8palqYe4OYpbtWzZy+Wm1imvH+m3xqm9tOn8r9PlaX9dG5OPZ+bNdrM7Ivyg1gII/4fRigYKHeKxxA3LXU9fuLQEwmrrMcyC2jMtAWijIwNvKIcRP9ejIyKhXpOJ3CR/ely+hl1//Dhn1LWPOQNVgUDyaXt7eI++msrHUBH5T85EKrNqoez+p/xeGYuPzUDeZ9wgAYZh8oqiqa+gbW5aXHYzUTguHG6ZP41TAnJ2QYiDPBA6KqYqTwmRRIa/EISMCA/m8dxMjNVdqfjqYFtv35/cHDu5c6vDT7+a4uKezGr7Tv4l3bAn3ooVfI9MVdSZqqsYqT/4lIXADiGqGeBkXSiSBrM48RO6lXmCfD5FADkVUFeP3Ue6JfL8LdLRqSTkgNpn8rptMdI2vTDrt17f9ir2q7uuRfxkX/Tf7xGAK5d/9jEkwsvBPOfof9nyEGFhXCmSFKAz+iN0wSBW9NT1iIdhpOn7AHgMXbtJa9E9FRpLbc7JLMcgw/g7sUChznNEEGxX/L27ZaEZpINzN92dT9bit346Wd/6T87HxX19dcxr+e0H/6x/wwO2n/gJ0SsM+geR8jOX/4F3qzaPCOrgU8GGnl4Jb0Bj2EBgJcSgA0n32OV2SP69zzmdqqQ1GwqKSdjiCQp248qHdue5axZeIDO71YUeI3jjut3RAWwkV85fv355pjXs49++DcE2L3vwH4AOH6S2TBhhEKCkYhez2ogG3vEIAmqSAGuZ5ySa9H3eNqnDbxBZpvg6IXBySZk91OpzdShJhwJOnE8VTZfVR5Cft938q17+c17dwkFXsesDd+4473a/evPPo9Zmn201+js+xKKiR+RoSng/9Nn086dlykMc4CNeRODFQCpoOAULeoMYqJO5LUBX0mCoduL0ThC9w0SRKZ3Mz1bGXMDMIboHKN5Ec0u+98qfsFPgN17FRsdBAXeRAetXP35+2bkz7GmiHxzb5qZ0HYR7t73JESTvYD9KuAe439ekrbV1CLrbGxkxPp19IcyLTCSQrqZWVe3Rscl15xCNr6wOP4WchAWjRSFSOsNBAxH5i7GKWEiIYEAYB6/72Xs/a179s32oBUfbXxvFpnwD1ZEvnkYKMQ//KX73+9RsUGyJUkbuhAbGsXzkbIOfvxkYUIz0skzpZxTZbtEVipJuEgUcNKNSXaDEAJAjqqK4rKCXOYX5ck4JLeUaMz9oob0DIS7Dv5SLg3bzA8eEsCH789ZQwBv72nlRsvf/WcKSAK9/dxRPSp+IPYfNlAeU1StisI6eNglQ61JYQ5J5xGkhJnpCvU0W5ADCjJybKFkRqPadZLswGkMClcRsUoRSRLO3Xt2HZxTLiv6uEZeRwet+OAfAIzMqE/i5uHuHwKIxzyGuyVMGhpUDy8rKCxDUoy6Uu4HhAIAE7NJVlTmTJU6Oa4gwmCZF7q5VEklGHWKhZBmD5s2snUpLvc0HK4UBEZ+Qioj8FDG0nJbeBsdFPR+CmwGgCimJdfbq4V3h/87xmUht16qjL/wTxn7X8scW2AJHIL2GOUgdENCOXf1BMckgSLPAFloVdRUKfI1gotqBAHjMbFKlpheSdEJFMwRmZF5qQzZpPwtOTJo5YcR722rP1gZmRzw0fhrWRn7Kcu7VQpJFRGRehzfgP7Dk0v9U1OLxPLGjgyTSns52JiHfSrVq0xkCgAyFvqYc4UUQAaQqDfPF34ngpoayZUqa8wsIDhxVLJ0Ms1rasbu2mdLbSv8WcJ0V8l7/ScrAxwYfLgi/OWzZ5d+OAgloLoP/Ynxhw9I+UELCouZQ7huan7h7aYVa4IVACedES6Xv1IFsho4ZUmGVLuapnKWjCzERrK4UmRkzBQKNNQxW62Sg+zsM2fF6YvjTRmSqXZXxdxssgEgsKv/vq2MmLk3BwB71Uawii8+jr28zNNns2g/FJUgOVWdbUekavELNEORGd4tJZqUNwLxQk6uh70sssA1gsYknuMLrxbfbsHZysiF+g4mK680sl1m01GhZ0uF0YVtvedv3t57N1HbX4f+Xf+V8caKCKRbetRtu/y9JIvFni7YJxPb2Vnn0s7nF+pH6Bun1gevWhHNs5MOo6CIRxC4HXeMpMFMOe1kkRQCoctR8o3idN+W59VIYs18nYyFkk387GyV7VgOmY7OLcVGbo/8cIXfq/VXR6fhOF395/ZROA5Etr141r07FcaopH7NyBT7mfwjWZFQBql+kvlGo3F6Ve+/R69SISSQjK/kIDFFUSYNVpFbUsNCkJlvFK7GSVRUQoGZKqrTXK4yieAsDnsjX+eDe0jhFhS0zkh/9v6lr+EC+PNifuPKkJWxr2Zr90nSZ3LPaUncycPb5SWSGgzlAhYi4EqMWbqtz19SW8ejl1hyOB8HPQjIO605XKrSDk73LdGkiETe0XgblCm1KQoOyALnvJhGkjHAde8tlM4H697t/r/3oCjHw2aQIRbnPQ9mpEr/Jekr04DnFpYhUyRz1u6Ev3PTug0bYhccRvd5q6kqYBoDnu6OiTZS8PCa25inFxZn3kZhO/az55CDRkIoYZkWQCACLG9gYmtCgZUR69YFpqD7n3ofNoZ88EHsKx7aPs7FC1cxyAGup89m7unB0ghUe4p982zxifZYZyCfqiWFBQCNUpzgkLRzyJEv+YaYN1KmY8x3SLzLPYOwTx/VMxc6UtdWg41kWuYSR7Jna7Ovt//rX59EGu197oW/PFQPYGdHfvLJhuQXBICtoJOZKusr1Q/TfyNhbaMtHsXLVsUsDo84jXo6QgMppOBloRMAkEyFNCWQkJpTsksSjz5WMzIs2FXrn09O2lSxpWrJvUuFKt6K/F80REMh4Sin1ddqeqV/Qt0sOyt0h8XSyz97LpDKDd4fnDpHpQX2n6l4lPVzta6pwzb5PB6lplbFLo5ouvg63DK8enEvnwBwqdyL4B1J7MzMtT6VuvMxQhDCI1ZvSN6ZnAIETdeZfpQLZSn8kM/8uNPPntGTwD062d/Tt88C25zaUNM3CAPbU2URvRg8iQ3Fs5J/namQypX8dvQlx8fHIvd6RPICq6lJ9Rbk9pMKGz7FJQ4sYYwUVZJozsXVppe85VQa9/FIexfTh2+Y6usjAiawpctLld4oKLQvb5Tab9nZcH8LdfjwM3nrFmqiPkCD2f6Is+eD0dFJ4+N8e/TuXT6sOE2FQKZEvmMMPxL71Tdd72tftxZ1D0bahmWwXcI4SkC9iuNZGo4UUHWbHKz2pam+a2plgEnt8fTEq5hVa9esM9v8clBZXo5j37lMG1WGLEpY9P8C9+Mlw2GhJ6SmUaZaRuoBeB3EeFLP6XU4uZzrGI5DlKhBxuN84R5WsoDQoaRLOAuJLDyZNjif+8LMDU9qIE88vLtYx3sVAObb8mJpLMMPm0hIwExizoGlGAhyeDsO+tr6OiQJNedlqd+iCtD88ks+AQT6XI6943ORxPI/7j9k9F6SZEvLYtJ7CO4lpIK+/Euh5JNjGYtu2+Tkc5awWJv3RK12hQZcgNGKxhM3C+awVKKcJ0ZFCE5fNIPwaZh0dBDps7aKZFlfmpKc195u6yMCpJGtwjKH8YGSTD7/sqIAT4FjVzOTPqOfUg/5u09XDONW2Y77c02fzjyVqVgHfgfRnew+tE9dn/369ZTklHjWHugy3HCaqhDqUrUFpcQdcvvJKSavT3mEML85nap6nJBBJdNDNvyulNLYcIS3YKOMJjanhBqVC1xW/LBSkcYhy29g0OvFJYOBgJFrKGVh8NRxYkCmCzoNwUHYvb4sKS9g+bMQXmPpVDRSpSKRU3hsV3u7W7rqVnrHadSIoknH8AImjQzy6SpWF1yvmgSULBOL5p32vWI9DJTSCY6cZ4EPqf8G1yOWy6KQcs4ziZHMzbBlAIDGaqqfBkbJCmQnYIYC0flMe6LrfTX8nHprwD4IJ4sKliKua1MWfNPGtKrmVn95NSmQaNRi0l9xC4DHTkWCx8r5IvapY4CVUFgKCBlBOgZlSqipkVJM4oRnMR1MbcrMY158hP3iMDIGW4pDHAWCo1LG5bg4q04SZOZpVGq6ZBSuQOagcnI/cvZ3dyzBr4PxCkMloNExQ6X79Ao5eDKNH6zgvZJnjkkBvD6DBHKjPi8TGUIoHMzSPvYkBRRlMYYtT5JT2pHLkoUbsc5BJlDaqAW5UtRFFVY4SwSnpTLHUQYcHTsut8eYHYKFT06dIvOf1rufL5q/rKxCut/Y0d6S/CgymGVDV6OECzN6e51+G0hKVPj81NC8aknpla47fcvEUgBUNkCnFDjV2lJSklGYJxKxBRGxUywF2NQo1ciqSiQpXb5e1wVEYFkarKn8hYsyjAesZcT3zpw9m0abmW5vFm/RdSdMZ/vOdRHhqyNT4pPxdaVM+uIM4Brn8kOfzFhuHQCUp+ZYppMfhCgrp7hQPU/QkNIfpgWKejy6rk8KolNLpCaW5Pa/cP48SrtIDawzUlyHJgIowhJS2PVnuh/sPLNaGTI25eu8Q79VraQob5zaCVFD4hf1bboeDOy3Q+8cq6AyBbhDxcxxFva9SwF9rhY3ER1fUrmPxh24M/Z5B+uvNrGgoJqbUcKRxY1QJk38qIDAGF1wE6HoNEGaprMo2JRFRuPu4QXOhOUVqoARTDdUrOh4DlljNFYX6oWP+LcxjI4h3brPbdh0PlkSYyagez1QUHSfi89fy1Vf8VNeUJdmNQptxUzmtZjb2zs6umngQadWITtpMUs55otA6+WlzvFMJlxJXP6gmFpWmtSHyz4vtcgk/yNGv7JKr0QGorbX34qF8ln7DdyHLu2doVQNel8XWI9R/dmphxqoT5OR2G9l0KH3WD+rmmScDyDRjwcgCPGbJCEu0oHGTtL11SiigFqNhFBQoGrbSX0ySRFyTpWyYzU7KcpH1hGjoQTFlypZCq7OFr9OXTB8U3xsfErXY2MkAxlbShf5DCPN49FTHTvFve7w6oWApK6CypDv8oqTgrOHk4lJnSx4MY3afG/Wh6g63NjHqabToq5U6mpKaUQWpUSeUqQJPH8+oB4iWJ5VEVHmMV/VvioXJVyCWqco7DgZry64JmT9K5QLnjbG+d3uK8ZQXMUSBE6PPg/4s8lrIvQaI7gk7RPioRxuXbui/9yCQmLngZcbQtaoFjsPm9NmG+zQZ7ZKHUNBgdodZAFHlnKUhtpppA9NQJYHRcvL6+4eHLTZbVPxa9UFsQmPuqBqtYXj8kb3NaVjVLVq5GhmoW2Hqg/tVAA8LgWAGcC92EAzaqJ6PDpZnJy7NUm47Vj4TI/aWhsDiz0+HidRqUHqaCLlsQArkiyVqaI1Ugs0V5nefMiCV7DYSkpEcmuq4+X/45NjjUCwLYu3ZUXowmT1WClz6kJVo8ilV42VWyn1ICUsZDEgJbDB5awL4WBlGrfLMCkMVQa3kVNky+VkXFs95oUIqVMdvnZ9XZOqBV17tRSu5Apyh16yz/hDz1lhFoXfZPCvitqsX8f/xhS5LqU0JSWltL59xG2UkvVzEcRP7Htu6rldUjfTKN+rEqa6WFVZUzqTqwbNI6U4yVVevTQT/b9Oqe+lym9OU08/ed4WLgbGmrAIlIqoZsG1vOI8qZiIhjmaTM7Mk+JKZ9nZCimkKcdbS1CkuC4vQl1gzTpcDT/T0ywhGCC6y54Uug0dUiFBCnariqEebm9LkjDRWVLDSPOp0uoOqTKiPNmQDS6X1aaUEhkXiqP72taGSoHnkPDnC/N6+71OMRNRsPwCkVDXQ9Wy6B4S2cPVOaU++/x5OMv68gK3h28jdyUqCbjcAWYB+Gh5TkVvuBJg93z6Ggzcro6gaP4lv09NEPAbqdKmcgdjFtE5Hk13Ao85pMLxxPTAJ3qy+w165ATaDptiJsxwNVdVk7qZ4Bl0HiqzaXDHsgNjg/r39VueyDaRXqHb5/qrCmKBHFXJkRwCRufcSyw+Pfjb7eQsLesZKW26vO73ikFI/vdIkaMxlIB0chJ3+RakTb+O1SsuYyzXc1NBMCg6GE3Kl7JYevdghAw7CzeGJutV0hdcjuWKY3/iIKdaprPmAxWp7A5DKJ1CA3BFkOoqEBrTsYP1sjws2CRTsYNWLNbLXlWccEQq6bKcnJNFpZkbZyHWKDy/ds2GR9dtNhtzrnejNTV1Bzbul3T3rfN/OpyZ4hx3wD6c6X0iZrKDAXZ2GzaZV7xZToeIr1vqakJe0R0Xg7ac3OTzSjUsj8xm1FxSNBHsho+79bAQl0dn/4lhVYcZo+BxyO4+cyKE6mO6KnjDor39ejWSjOalpOSlHDmSkp5itPT0vNI+++RUuEGvVWviF0bUhKqpzQq3V1UDEUXp9OjiIMtcVfZH1YSTolKQCo1ljYJg2GlcBbtdLj9mMJqL6zfO3qKWXeK2o/SM65WYhXwaFa2DZZejldstOgoGAVq4rArZ8FDdS6MH0vDPIXiya5pbvLp+czpELl1GiXaHFCzSJVr4xU3nuVfq6FChatyvl8zf5CCfmBSaS+ciD2czwwqX6GqpQiVFUHXrjtuC3E/wOqaXFtWm1+Lb6OAwZRW8v+Gd0Pi3S69eLclO2WOYXVQvXoeqoAwh9bodDr0uNe0BVTjKxSzZHr3EKadXene9Hi/Ve5DUXGahQfH4OoxAHI9yHCkXgCrnZxStl6opmpQAECIidl9vXUvbQ9au+ecWFvukS//4KPmQlZJdRgkKGMYex3I2eCKDVkKxLg67aBepCsouO8n6ToeaiWWJ4BW1hOydNCYclAr/lKKu6TJKdruUuARYvJoqxQZ7e9Xaf9d2gvE1l16/lipOjDKv7uVf7j1rlcr+o9vrVp0QbKI+6B51e2RNKc5d/B/nOg89F06OCQtJczJT61EZCMmVrzY09QlOVtiasqIYwelw3nncFv9v28C0bLLLROpW7gSfqh3rYji3R/YopDK3LrU0cLho1IfR2AzWhVoFf0sQnXhUwHROh16mg09cCqcx9LK3oxnzpMZSwUrfST0Gx8j0wr9tj8X55NIchpGsKTtSuJXVGsX9IOWUA4p+Ss1qfAPZwmVYqdAjao+MqfwBEqTyOFUUDiNA1H8blWmJRie0YaxytWD48JxSQfXOCJee4yi4O84HwyNyxxdZewQxDXhLpkxUQIfegxh6uHDyUUuC4/WVCYbS7VguMOyUso1OqVTM170OfcBkmag2+aRUq3xEesLyoDyX4g2AIN5TlxRCcjoNI8mprEZOCKoE7LiCq/xJjMTTyxRKRAw+x7gYh9Q+wJC5Na/aGiXDYN5UfhJNX70bpouMr7h7uLTSw7Wc8gW0qqWso3Kv+zjqLp8KnMAD8pDTGSBUmtOvIdSKz+3y+c1fl26Xy+d8MpocDa9LuJL59XnayKlS1RMR6O+j8anpSs1gGc3wJxhFqtFpjyaTrW5mOHUrx6Gs0XeUFuY5tWHGCiOy0Bx3GCXuVYSLH4CUkFC+OwqMitoZF0ooYZJR0YQfvbLIACtwjDSvppZZThiTepyATxSLQ6+SrBxsTo/mV01OVSTBvWzneaWqI/YH/ExCP4uU75YPeWlEYVW3XGAdysJrFNFyqZWSUNajpN8tUDVNeQge+5wq/AJUYzSSk9XmxdXn8nqXDWAaaqIcYTZwiSgVrZR/QThFvs7rdClN78UesOZc9lG4ucn3fwEafr9emSAypQAAAABJRU5ErkJggg==", "512": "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"};
const PAGE = "<!DOCTYPE html>\n<html lang=\"zh-Hant\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>交易評價</title>\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\"><meta name=\"mobile-web-app-capable\" content=\"yes\">\n<link rel=\"icon\" type=\"image/png\" sizes=\"32x32\" href=\"/icon-32.png?v=37bb4a6e\"><link rel=\"icon\" type=\"image/png\" sizes=\"192x192\" href=\"/icon-192.png?v=37bb4a6e\"><link rel=\"apple-touch-icon\" sizes=\"180x180\" href=\"/apple-touch-icon.png?v=37bb4a6e\"><link rel=\"manifest\" href=\"/manifest.webmanifest\" crossorigin=\"use-credentials\">\n<meta name=\"apple-mobile-web-app-title\" content=\"交易評價\"><meta name=\"theme-color\" content=\"#18191a\">\n<style>\n:root{color-scheme:light dark;--bg:light-dark(#f4f3ef,#121314);--card:light-dark(#fff,#1c1d1f);--ink:light-dark(#18191a,#ececea);\n--mut:light-dark(#6b6c6e,#9a9b9d);--line:light-dark(#e2e1dc,#2c2d30);--up:#d62b2b;--dn:#13955a;--flat:#8a8b8d;--acc:light-dark(#18191a,#ececea)}\n:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}\n*{box-sizing:border-box;min-width:0}\nbody{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,\"PingFang TC\",\"Noto Sans TC\",\"Microsoft JhengHei\",sans-serif;overflow-x:clip}\nmain{max-width:760px;margin:0 auto;padding:16px 16px 60px}\nheader{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;margin-bottom:14px;flex-wrap:wrap}\nh1{font-size:20px;margin:0}\n.tabs{display:flex;gap:2px;flex:1 1 auto;justify-content:space-between;max-width:100%;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:4px}\n.tabs button{border:0;background:none;color:var(--mut);font:inherit;font-size:14px;padding:8px 4px;white-space:nowrap;flex:1;border-radius:9px;min-height:40px;cursor:pointer}\n.ovhead{display:flex;justify-content:space-between;align-items:flex-end;gap:10px}.ovpx{text-align:right}.ovpx b{font-size:22px;font-variant-numeric:tabular-nums}\n.ovwhy{margin:6px 0 8px;padding-left:18px;font-size:14px}.ovwhy li{margin:2px 0}\ntable.ov td{padding:5px 4px}table.ov td:last-child{text-align:right;font-variant-numeric:tabular-nums}\ntable.ov td:first-child,#tp_tab td:first-child,#psum td:first-child{white-space:nowrap;vertical-align:top}table.ov td:last-child,#tp_tab td:last-child,#psum td:last-child{white-space:normal}\n.segs{display:flex;gap:6px;margin:12px 0 4px}.segs button{border:1px solid var(--line);background:none;color:var(--mut);font:inherit;font-size:13px;padding:4px 10px;border-radius:8px}.segs button.on{color:var(--ink);border-color:var(--ink)}\n.row2{display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap}.row2 .note{margin:4px 0}\n.qstat{margin:0 0 8px;text-align:right}\n#sinfo td:first-child{white-space:nowrap;padding-right:10px}#sinfo{width:100%}#sinfo td:last-child{font-size:14px;white-space:normal;text-align:right}\n.tabs button.on{background:var(--acc);color:var(--bg)}\n.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px;margin-bottom:14px}\n.card>h2.fh{cursor:pointer;position:relative;padding-right:26px;user-select:none;-webkit-tap-highlight-color:transparent}.card>h2.fh::after{content:\"\";position:absolute;right:6px;top:50%;width:8px;height:8px;margin-top:-7px;border-right:2px solid var(--mut);border-bottom:2px solid var(--mut);transform:rotate(45deg);transition:transform .15s}\n.card.fold{padding-top:14px;padding-bottom:14px}.card.fold>h2.fh{margin:0}.card.fold>h2.fh::after{transform:rotate(-45deg);margin-top:-4px}.card.fold>*:not(h2){display:none!important}\n@media(max-width:600px){.card{padding:14px;margin-bottom:10px;border-radius:14px}.card.fold{padding-top:12px;padding-bottom:12px}}\n.big{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;flex-wrap:wrap}\n.price{font-size:clamp(40px,11vw,60px);font-weight:700;line-height:1;font-variant-numeric:tabular-nums}\n.chg{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums}\n.up{color:var(--up)}.dn{color:var(--dn)}.fl{color:var(--flat)}.warn{color:light-dark(#b45f00,#f0a040)}\n.zt td{padding:5px 4px;vertical-align:top;border-top:1px solid var(--line)}.zt td:first-child{width:36%;color:var(--mut)}\n.pill.s3{background:var(--acc);color:var(--bg)}\n.zn{border-top:1px solid var(--line);padding:6px 0}.zn summary{cursor:pointer;display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center}.zn .pill{margin-left:auto}\n.meta{color:var(--mut);font-size:14px;margin-top:6px}\n.btn{display:block;width:100%;border:0;border-radius:14px;background:var(--acc);color:var(--bg);font:inherit;font-size:18px;font-weight:700;min-height:56px;cursor:pointer;margin-bottom:14px}\n.btn:disabled{opacity:.5}\n.btn2{border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:10px;font:inherit;font-size:15px;min-height:44px;padding:0 16px;cursor:pointer}\n.btns{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}\n.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-top:16px}\n.grid div{font-size:13px;color:var(--mut)}.grid b{display:block;font-size:17px;color:var(--ink);font-variant-numeric:tabular-nums}\n@media(max-width:520px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}}\n.verdict{display:flex;align-items:center;gap:16px;flex-wrap:wrap}\n.badge{font-size:24px;font-weight:800;padding:8px 16px;border-radius:12px;color:#fff;white-space:nowrap}\n.badge.up{background:var(--up)}.badge.dn{background:var(--dn)}.badge.fl{background:var(--flat)}\n.meter{position:relative;height:10px;border-radius:5px;background:linear-gradient(90deg,var(--dn),var(--flat) 50%,var(--up));margin:14px 0 6px}\n.meter i{position:absolute;top:-5px;width:4px;height:20px;background:var(--ink);border-radius:2px;transform:translateX(-2px);transition:left .4s}\n@media(prefers-reduced-motion:reduce){.meter i{transition:none}}\n.scale{display:flex;justify-content:space-between;font-size:12px;color:var(--mut)}\ntable{width:100%;border-collapse:collapse;font-size:14px;margin-top:12px}\nth{font-size:12px;color:var(--mut);font-weight:500;text-align:right;padding:6px 4px;white-space:nowrap}th:first-child{text-align:left}\ntd{padding:8px 4px;border-top:1px solid var(--line);vertical-align:top}\n.ft td:last-child,.kv td:last-child{text-align:right;white-space:nowrap;font-weight:600}\n.kv td:first-child{min-width:6em}.kv td:last-child{white-space:normal;overflow-wrap:anywhere}\n.num td{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}.num td:first-child{text-align:left;font-weight:600}\nh2{font-size:17px;margin:0 0 12px}h3{font-size:15px;margin:16px 0 4px}\nlabel{display:block;font-size:14px;color:var(--mut);margin-bottom:4px}\ninput,select,textarea{width:100%;font:inherit;font-size:16px;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--ink);min-height:44px}\ntextarea{min-height:140px;font:13px/1.4 ui-monospace,Menlo,monospace}\ninput:focus,select:focus,textarea:focus,button:focus-visible{outline:2px solid #3b82f6;outline-offset:1px}\n.row{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-bottom:10px}\n.row>div{display:flex;flex-direction:column;justify-content:flex-end;min-width:0}\n.sw{width:22px;height:22px;min-height:0;margin:0;accent-color:var(--acc)}\n.out{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:6px}\n.out div{background:var(--bg);border-radius:10px;padding:10px;font-size:13px;color:var(--mut)}\n.out b{display:block;font-size:19px;color:var(--ink);font-variant-numeric:tabular-nums}\n@media(max-width:520px){.out{grid-template-columns:repeat(2,minmax(0,1fr))}}\n.note{font-size:13px;color:var(--mut)}\n.rcomb{margin:12px 0 4px;padding:10px 12px;border-radius:10px;background:var(--bg);font-weight:600;font-size:15px}.rcomb:empty{display:none}\n.wb summary{cursor:pointer;font-weight:600}.wb ul{margin:8px 0 0;padding-left:18px}.wb li{margin:0 0 4px}\n.err{background:light-dark(#fff4e5,#3a2a12);color:light-dark(#7a4a00,#f5c77e);border-radius:10px;padding:10px 12px;font-size:14px;margin-bottom:10px}\n.btnd{border-color:light-dark(#b45f00,#f0a040);color:light-dark(#b45f00,#f0a040)}.btn.btnd{background:light-dark(#b45f00,#c27100);color:#fff;border-color:transparent}.pundo{margin:8px 0;padding:8px 10px;border-radius:10px;background:var(--bg);display:flex;gap:8px;align-items:center;flex-wrap:wrap}.pundo span{flex:1;min-width:160px}\n.bad{background:light-dark(#fde8e8,#3a1515);color:light-dark(#8a1c1c,#f3a3a3)}\n.hide{display:none}\n.saved{color:var(--dn);font-size:14px}\n.sug{border-width:2px}.sug.up{border-color:var(--up)}.sug.dn{border-color:var(--dn)}\n.sugt{font-size:clamp(26px,7.5vw,34px);font-weight:800;line-height:1.2;margin:2px 0 6px}\n.quad{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:14px}\n.quad div{background:var(--bg);border-radius:10px;padding:10px 12px;font-size:13px;color:var(--mut)}\n.quad b{display:block;font-size:16px;color:var(--ink);margin:2px 0}\n@media(max-width:600px){.quad{grid-template-columns:minmax(0,1fr)}}\n.plan{display:flex;flex-wrap:wrap;gap:4px 16px;margin-top:10px;font-size:15px}.plan b{font-variant-numeric:tabular-nums}\n.chk{list-style:none;padding:0;margin:8px 0 0;font-size:14px}.chk li{padding:4px 0;display:flex;gap:8px}.chk i{font-style:normal;font-weight:700;width:1.2em;flex:none}\n.tag{display:inline-block;font-size:11px;padding:1px 6px;border-radius:6px;border:1px solid var(--line);color:var(--mut);margin-left:6px;vertical-align:middle;font-weight:500}\n.cov{height:6px;border-radius:3px;background:var(--line);margin-top:6px;overflow:hidden}.cov i{display:block;height:100%;background:var(--ink)}\n.ccinfo{margin:2px 0 12px;padding:8px 10px;border-radius:10px;background:var(--bg);font-size:13px}.cch{font-weight:700;margin-bottom:6px}.ccg{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:4px 10px}.ccg span{display:block;color:var(--mut);font-size:11px}.ccg b{font-variant-numeric:tabular-nums}@media(max-width:520px){.ccg{grid-template-columns:repeat(4,minmax(0,1fr));font-size:12px}}\n.fig{position:relative;height:320px;margin-top:4px;color:var(--ink)}\n.navb{display:flex;justify-content:flex-end;gap:6px;margin:4px 0 2px}.navb button{min-width:38px;min-height:32px;padding:0 8px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--ink);font-size:14px;line-height:1;cursor:pointer}.navb button:active{background:var(--bg)}.navb .sp{width:8px}.fig>svg{position:absolute;inset:0;width:100%;height:100%}\n.fig.sm{height:240px}\n@media(max-width:520px){.fig{height:260px}.fig.sm{height:220px}}\n.legend{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:13px;color:var(--mut);margin-top:8px}\n.legend i{display:inline-block;width:14px;height:3px;vertical-align:middle;margin-right:5px;border-radius:2px}\n.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}\n@media(max-width:400px){.tabs button{font-size:13px;padding:8px 2px;letter-spacing:-.02em}}\n@media(max-width:520px){#tp_tab td:first-child{white-space:normal;width:34%}#tp_tab td:last-child{text-align:left}.row>div:has(select){grid-column:1/-1}#ta_mom td:first-child{min-width:5.5em}#ta_mom td:nth-child(3),#ta_mom td:nth-child(4){min-width:7em}}\n.frow{display:grid;grid-template-columns:auto minmax(0,1fr) 96px;align-items:center;gap:10px;padding:8px 0;border-top:1px solid var(--line)}\n.frow input[type=number]{min-height:40px;padding:6px 10px;text-align:right}\ndetails summary{cursor:pointer;color:var(--mut);font-size:14px;padding:6px 0}\n.seg{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 10px}.seg button{border:1px solid var(--line);background:var(--card);color:var(--mut);border-radius:9px;font:inherit;font-size:14px;min-height:38px;padding:0 12px;cursor:pointer}\n.seg button.on{background:var(--acc);color:var(--bg);border-color:var(--acc)}\n.chk2{display:flex;align-items:center;gap:8px;font-size:14px;color:var(--ink);margin:0}.chk2 input{width:20px;height:20px;min-height:0;flex:none}\n.mom{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-top:10px}.mom div{background:var(--bg);border-radius:10px;padding:8px 10px;font-size:12px;color:var(--mut)}\n.mom b{display:block;font-size:17px;color:var(--ink);font-variant-numeric:tabular-nums}@media(max-width:520px){.mom{grid-template-columns:repeat(2,minmax(0,1fr))}}\n.stc{border:1px solid var(--line);border-radius:14px;padding:14px;margin-top:12px}.stc h3{margin:0;display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap}\n.pill{font-size:13px;font-weight:700;border-radius:999px;padding:3px 10px;background:var(--bg);color:var(--mut);white-space:nowrap}.pill.ok{background:var(--up);color:#fff}.pill.near{background:light-dark(#fde7c8,#4a3412);color:light-dark(#7a4a00,#f5c77e)}.pill.bad{background:light-dark(#fde8e8,#3a1515);color:light-dark(#8a1c1c,#f3a3a3)}\n.prog{height:6px;border-radius:3px;background:var(--line);margin:8px 0;overflow:hidden}.prog i{display:block;height:100%;background:var(--ink)}\n.rule{display:block;font-size:12px;color:var(--mut)}\n.hm{display:grid;gap:3px;margin-top:10px}.hm div{border-radius:6px;padding:6px 4px;text-align:center;font-size:12px;font-variant-numeric:tabular-nums}\n.hinfo{min-height:22px;font-size:13px;margin:6px 0 2px;color:var(--mut)}.hinfo b{color:var(--ink);font-variant-numeric:tabular-nums}.hinfo b.up{color:var(--up)}.hinfo b.dn{color:var(--dn)}\n.tip{position:absolute;pointer-events:none;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:4px 8px;font-size:12px;line-height:1.5;white-space:nowrap;transform:translate(-50%,-110%);box-shadow:0 2px 8px rgba(0,0,0,.12);z-index:2}\n</style></head><body><main>\n<header><h1>交易評價</h1>\n<nav class=\"tabs\"><button id=\"t1\" class=\"on\">總覽</button><button id=\"t4\">技術分析</button><button id=\"t6\">交易規劃</button><button id=\"t3\">回測驗證</button><button id=\"t2\">參數設定</button></nav></header>\n\n<section id=\"v1\">\n<button class=\"btn hide\" id=\"go\" aria-hidden=\"true\">取得即時報價</button>\n<div class=\"note qstat\" id=\"qstat\" role=\"status\">取得報價中…</div>\n<div id=\"syncbar\" class=\"card hide\" role=\"alert\"></div><div id=\"errs\"></div>\n\n<div class=\"card\" id=\"ovc\">\n  <div class=\"big\"><div><div class=\"note\" id=\"pname\">尚未取得報價</div><div class=\"price\" id=\"px\">—</div></div><div class=\"chg\" id=\"chg\"></div></div>\n  <div class=\"note\" id=\"ov_stat\"></div>\n  <div class=\"ovhead\" style=\"margin-top:10px\"><div><div class=\"note\">交易建議 <span class=\"tag\" id=\"ov_model\">—</span></div><div class=\"sugt fl\" id=\"ov_sig\">—</div></div></div>\n  <ul class=\"ovwhy\" id=\"ov_why\"></ul>\n  <table class=\"kv ov\" id=\"ov_tab\"></table>\n  <table class=\"kv ov\" id=\"ov_hold\"></table>\n  <details><summary>更多：趨勢模型、市場風險</summary><table class=\"kv\" id=\"ov_more\"></table></details>\n  <p class=\"note\" id=\"ov_warn\"></p>\n</div>\n<div class=\"card\">\n  <h3>台指期 K 線與多空評分</h3>\n  <div class=\"seg\" id=\"krange\"><button data-n=\"60\" class=\"on\">60 日</button><button data-n=\"120\">120 日</button><label class=\"chk2\" style=\"margin-left:auto\"><input type=\"checkbox\" id=\"kscore\" checked> 疊加評分</label></div>\n  <div class=\"fig\" id=\"kfig\" style=\"height:340px\"><svg id=\"kchart\" role=\"img\" aria-label=\"台指期近 60 日 K 線、均線與成交量\"></svg></div>\n  <details id=\"sdet\" style=\"margin-top:10px\"><summary><b>加權指數 K 線</b></summary>\n  <div class=\"fig\" id=\"sfig\" style=\"height:260px\"><svg id=\"schart\" role=\"img\" aria-label=\"加權指數近 60 日 K 線、均線與成交金額\"></svg></div>\n  <table class=\"kv\" id=\"sinfo\"></table>\n  <p class=\"note\" id=\"sinfo_n\"></p></details>\n  <div class=\"row2\"><p class=\"note\" id=\"cnote\"></p></div>\n  <table class=\"kv ov\" id=\"ov_sr\"></table>\n  <details id=\"qdet\"><summary>報價明細（開高低、現貨、基差、成交量）</summary>\n  <div class=\"meta\" id=\"meta\">取得報價中…</div>\n  <div class=\"grid\">\n    <div>開盤<b id=\"o\">—</b></div><div>最高<b id=\"h\">—</b></div><div>最低<b id=\"l\">—</b></div><div>昨收/參考<b id=\"r\">—</b></div>\n    <div><span id=\"spl\">加權現貨</span><b id=\"sp\">—</b></div><div><span id=\"bsl\">基差</span><b id=\"bs\">—</b></div><div>買/賣<b id=\"ba\">—</b></div><div>成交量<b id=\"vo\">—</b></div>\n  </div></details>\n</div>\n<div class=\"card\" id=\"ov_plan\">\n  <h3>情境與每口風險</h3>\n  <div id=\"ov_scn\"></div>\n  <table class=\"kv ov\" id=\"ov_risk\"></table>\n</div>\n\n<div class=\"card\">\n  <h2>趨勢評分（八因子）</h2>\n  <div class=\"verdict\"><span class=\"badge fl\" id=\"vd\">—</span><div><b id=\"score\" style=\"font-size:22px\">總分 —</b><div class=\"note\" id=\"vnote\">-100 到 +100</div></div></div>\n  <div class=\"meter\"><i id=\"needle\" style=\"left:50%\"></i></div>\n  <div class=\"scale\"><span>-100</span><span>0</span><span>+100</span></div>\n  <div class=\"note\" style=\"margin-top:10px\">有效資料覆蓋率 <b id=\"covt\">—</b></div><div class=\"cov\"><i id=\"covb\" style=\"width:0\"></i></div>\n  <div class=\"note\" id=\"xmeta\"></div>\n  <details><summary>八因子明細與分數變化</summary><table class=\"ft\" id=\"ftab\"></table><div id=\"xbox\"></div></details>\n</div>\n\n<div class=\"card\">\n  <h2>多空評分歷史走勢</h2>\n  <div class=\"seg\" id=\"hrange\"><button data-n=\"20\">20 日</button><button data-n=\"60\" class=\"on\">60 日</button><button data-n=\"120\">120 日</button><button data-n=\"252\">252 日</button><button data-n=\"c\">自訂</button></div>\n  <div class=\"row hide\" id=\"hcustom\"><div><label for=\"hfrom\">起</label><input id=\"hfrom\" type=\"date\"></div><div><label for=\"hto\">迄</label><input id=\"hto\" type=\"date\"></div></div>\n  <label class=\"chk2\"><input type=\"checkbox\" id=\"hprice\" checked> 同時顯示台指期價格（上下對齊）</label>\n  <div class=\"hinfo\" id=\"hinfo\">滑過或點一下圖上任一天，對照當天價格與評分</div>\n  <div class=\"fig\" id=\"hfig\" style=\"height:360px\"><svg id=\"hchart\" role=\"img\" aria-label=\"多空評分歷史走勢\"></svg><div class=\"tip hide\" id=\"htip\"></div></div>\n  <div class=\"legend\"><span><i style=\"background:var(--ink)\"></i>多空評分</span><span>價格線：<b class=\"up\">紅</b>＝當天偏多、<b class=\"dn\">綠</b>＝偏空、<b class=\"fl\">灰</b>＝中性</span><span><i style=\"background:var(--up)\"></i>強多／偏多門檻</span><span><i style=\"background:var(--dn)\"></i>偏空／強空門檻</span><span>▲ 由負轉正、站上偏多　▼ 由正轉負、跌破偏空</span></div>\n  <p class=\"note\">滑過或點一下圖上任一天，可對照當天價格與評分；點選後下方顯示八項因子的分數與理由。每天只用當天收盤以前的資料計算；參數代碼 <b id=\"hver\">—</b>，修改評價參數後會整條重新計算。</p>\n  <div id=\"hday\"></div>\n  <h3>評分動能 <span class=\"tag\" id=\"mlabel\">—</span></h3>\n  <div class=\"mom\" id=\"mom\"></div>\n  <p class=\"note\">動能只供參考，不會重複加進多空總分。</p>\n  <div id=\"hevents\"></div>\n</div>\n\n<p class=\"note\">資料來源：臺灣期貨交易所、臺灣證券交易所；期交所連不上時用 Yahoo 股市。紅漲綠跌。依規則計分，不構成投資建議。</p>\n</section>\n\n<section id=\"v6\" class=\"hide\">\n<div class=\"card\" id=\"tpc\">\n  <h2>交易規劃</h2>\n  <div id=\"tp_dec\"></div>\n  <table class=\"kv\" id=\"tp_tab\"></table>\n  <details id=\"tp_altbox\"><summary>其他停損方法（比較用）</summary><table class=\"kv\" id=\"tp_alt\"></table></details>\n  <details><summary>三種情境：回測／突破／反轉</summary><div id=\"tp_scn\"></div></details>\n  <details><summary>進場品質明細</summary><table class=\"kv\" id=\"tp_q\"></table></details>\n  <details><summary>風險與資料可信度</summary><div id=\"tp_risk\"></div></details>\n  <details><summary>停損後重新進場</summary><div id=\"tp_re\"></div></details>\n</div>\n<div class=\"card\">\n  <h2>評分策略</h2>\n  <p class=\"note\" id=\"ssrule\">規則：評分 ≥ 進場門檻 → 下一個開盤做多；持有中收盤評分 &lt; 出場門檻 → 下一個開盤平倉；另設 ATR 停損。只做多，門檻在後台調整，為待驗證參數，不代表勝率。</p>\n  <div id=\"stcards\"></div>\n</div>\n\n<div class=\"card\" id=\"poscard\">\n  <h2>我的部位</h2>\n  <p class=\"note\">只有你在這裡按「確認」的成交才是實際持倉；買賣建議不會自動改動這裡的資料。資料保存在這個瀏覽器；在參數設定的「多裝置同步」按過「儲存並同步」後，會同步到其他裝置。按錯時可以用「復原上一步」，或在下方紀錄裡復原、刪除。目前一次只保存一筆持倉。</p>\n  <div id=\"pstatus\" class=\"note\"></div>\n  <div id=\"psum\"></div>\n  <div class=\"btns\" id=\"pbtns\"></div>\n  <div id=\"pform\"></div>\n  <div id=\"posbox\" class=\"hide\"><div class=\"sugt\" id=\"pact\" style=\"font-size:22px\">—</div><div id=\"pwhy\"></div><div class=\"out\" id=\"pout\"></div></div>\n  <p class=\"note hide\" id=\"pempty\"></p>\n  <details><summary>平倉與減碼紀錄</summary><div id=\"phl\"></div></details>\n</div>\n\n<div class=\"card\">\n  <h2>支撐壓力與 ATR</h2>\n  <table class=\"kv\" id=\"lvtab\"></table>\n  <p class=\"note\">主要支撐區／壓力區與 K 線圖色帶、風報比試算是同一套「有效支撐壓力區」（強度中以上或至少一次有效測試）。前高、前低與突破狀態是單一轉折點，供參考。</p>\n</div>\n\n<div class=\"card\">\n  <h2>支撐壓力整合</h2>\n  <div id=\"zbox\"></div>\n  <details><summary>整合前後的停損與風報比比較</summary><div id=\"zcmp\"></div></details>\n  <p class=\"note\" id=\"znote\"></p>\n</div>\n\n<div class=\"card\">\n  <h2>風報比試算</h2>\n  <p class=\"note\">進場前試算用。空白欄位會自動帶入：進場＝現價、停損＝最近「有效支撐區」下緣 − ATR 緩衝、目標＝最近「有效壓力區」下緣（與 K 線圖色帶同一套）。</p>\n  <div class=\"row\">\n    <div><label for=\"rdir\">試算方向</label><select id=\"rdir\"><option value=\"auto\">跟隨評分</option><option value=\"long\">做多</option><option value=\"short\">做空</option></select></div>\n    <div><label for=\"rlots\">試算口數</label><input id=\"rlots\" type=\"number\" inputmode=\"numeric\" min=\"1\"></div>\n  </div>\n  <div class=\"row\">\n    <div><label for=\"rentry\">進場價</label><input id=\"rentry\" type=\"number\" inputmode=\"decimal\" placeholder=\"預設現價\"></div>\n    <div><label for=\"rstop\">停損價</label><input id=\"rstop\" type=\"number\" inputmode=\"decimal\" placeholder=\"預設有效支撐下緣−緩衝\"></div>\n    <div><label for=\"rtgt\">目標價</label><input id=\"rtgt\" type=\"number\" inputmode=\"decimal\" placeholder=\"預設有效壓力下緣\"></div>\n  </div>\n  <div class=\"out\">\n    <div>淨風報比<b id=\"orr\">—</b></div><div>風險（點／元）<b id=\"orisk\">—</b></div><div>潛在獲利（點／元）<b id=\"orew\">—</b></div>\n    <div>停損價<b id=\"ostop\">—</b></div><div>目標價<b id=\"otgt\">—</b></div><div>風報比結論<b id=\"oconc\">—</b></div>\n  </div>\n  <p id=\"rcomb\" class=\"rcomb\"></p>\n  <p class=\"note\" id=\"rnote\"></p>\n</div>\n<div class=\"card sug\" id=\"sugc\">\n  <div class=\"note\">進場條件檢查 <span id=\"sprov\"></span></div>\n  <div class=\"sugt fl\" id=\"sugt\">—</div>\n  <div id=\"sugw\" class=\"note\">取得報價後，依你的參數判斷趨勢、進場時機與風險。</div>\n  <div class=\"plan\" id=\"splan\"></div>\n  <div class=\"quad\">\n    <div>趨勢方向<b id=\"q1\">—</b><span id=\"q1d\"></span></div>\n    <div>進場時機<b id=\"q2\">—</b><span id=\"q2d\"></span></div>\n    <div>交易風險<b id=\"q3\">—</b><span id=\"q3d\"></span></div>\n  </div>\n  <details id=\"condbox\"><summary>進場條件檢查</summary><ul class=\"chk\" id=\"conds\"></ul></details>\n</div>\n\n</section>\n\n<section id=\"v4\" class=\"hide\">\n<div class=\"card\" id=\"vtc\">\n  <h2>市場狀態與評分動能</h2>\n  <table class=\"kv\" id=\"vt_reg\"></table>\n  <h3>量價型態</h3><div id=\"vt_vol\"></div>\n</div>\n<div class=\"card\">\n  <h2>技術指標（<span id=\"kname\">日 K</span>）</h2>\n  <div class=\"fig\" id=\"fig\"><svg id=\"chart\" role=\"img\" aria-label=\"收盤價、均線、布林通道與 MACD 走勢圖\"></svg></div>\n  <div class=\"legend\" id=\"legend\"></div>\n  <div class=\"scroll\"><table class=\"num\" id=\"itab\"></table></div>\n  <p class=\"note\" id=\"hsrc\">取得報價後載入。</p>\n</div>\n\n<div class=\"card\">\n  <h2>均線扣抵分析</h2>\n  <p class=\"note\" id=\"dbasis\"></p>\n  <label>未來 5 個交易日的假設收盤價（預設為最新價；交易日以週一至週五推估，未含國定假日）</label>\n  <div class=\"row\" id=\"futin\"></div>\n  <div class=\"btns\"><button class=\"btn2\" id=\"futreset\">全部改回最新價</button></div>\n  <div class=\"scroll\"><table class=\"num\" id=\"dsum\"></table></div>\n  <div id=\"dcross\"></div>\n  <div class=\"fig sm\" id=\"dfig\"><svg id=\"dchart\" role=\"img\" aria-label=\"均線實際值與未來 5 日預估走勢\"></svg></div>\n  <div class=\"legend\"><span><i style=\"background:var(--up)\"></i>上揚</span><span><i style=\"background:var(--dn)\"></i>下彎</span><span><i style=\"background:var(--flat)\"></i>持平</span><span><i style=\"border-top:2px dashed var(--mut);height:0\"></i>預估</span></div>\n  <h3>未來 5 日扣抵值與預估均線</h3>\n  <div class=\"scroll\"><table class=\"num\" id=\"dtab\"></table></div>\n  <p class=\"note\">均線預測是「假設未來收盤價」下的條件式推演，不代表實際未來價格。交易日以週一至週五推算，未排除國定假日。</p>\n</div>\n\n<div class=\"card\">\n  <h2>趨勢強度：ADX／DMI（Wilder <span id=\"ta_n\">14</span>）</h2>\n  <div class=\"mom\" id=\"ta_trend\"></div>\n  <p id=\"ta_tdesc\"></p>\n  <p class=\"note\" id=\"ta_week\"></p>\n  <div class=\"fig sm\" id=\"ta_f1\"><svg id=\"ta_c1\" role=\"img\" aria-label=\"ADX 與 DI 走勢\"></svg></div>\n  <div class=\"legend\"><span><i style=\"background:var(--ink)\"></i>ADX</span><span><i style=\"background:var(--up)\"></i>+DI</span><span><i style=\"background:var(--dn)\"></i>−DI</span><span>▲ +DI 上穿 −DI　▼ +DI 下穿 −DI</span></div>\n  <p class=\"note\">ADX 只衡量趨勢強度、不分方向；ADX 下降不代表趨勢反轉，ADX 上升也不代表價格必然上漲。預設只用於市場環境分類與策略確認，不加入多空總分。</p>\n</div>\n<div class=\"card\">\n  <h2>動能與量價指標</h2>\n  <div class=\"scroll\"><table class=\"num\" id=\"ta_mom\"></table></div>\n  <div class=\"seg\" id=\"ta_sel\"><button data-k=\"rsi\" class=\"on\">RSI</button><button data-k=\"kd\">KD</button><button data-k=\"cci\">CCI</button><button data-k=\"wr\">%R</button><button data-k=\"obv\">OBV</button><button data-k=\"sar\">SAR</button></div>\n  <div class=\"fig sm\" id=\"ta_f2\"><svg id=\"ta_c2\" role=\"img\" aria-label=\"動能指標走勢\"></svg></div>\n  <p class=\"note\">RSI &gt; 70 不等於賣出、RSI &lt; 30 不等於買進；SAR 只作趨勢追蹤與移動停損參考，不會用來放寬既有停損。這些指標預設不加入多空總分。</p>\n</div>\n<div class=\"card\">\n  <h2>背離分析</h2>\n  <p class=\"note\">用最近兩個已確認的 Pivot 高點／低點，比較價格與 MACD、RSI、KD、OBV。背離只代表動能可能變化，不直接構成進場訊號。</p>\n  <div id=\"ta_div\"></div>\n</div>\n<div class=\"card\">\n  <h2>錨定 VWAP（AVWAP）</h2>\n  <p class=\"note\" id=\"ta_avnote\"></p>\n  <div class=\"row\"><div><label for=\"ta_custom\">自訂錨定日期（暫時套用，要保存請到後台）</label><input id=\"ta_custom\" type=\"date\"></div></div>\n  <div class=\"fig sm\" id=\"ta_f3\"><svg id=\"ta_c3\" role=\"img\" aria-label=\"價格與多條 AVWAP\"></svg></div>\n  <div class=\"legend\" id=\"ta_avleg\"></div>\n  <div class=\"scroll\"><table class=\"num\" id=\"ta_av\"></table></div>\n</div>\n<div class=\"card\">\n  <h2>波動風險（部分）</h2>\n  <div class=\"mom\" id=\"ta_vol\"></div>\n  <p class=\"note\" id=\"ta_volnote\"></p>\n</div>\n</section>\n<section id=\"v5\" class=\"hide\">\n<button class=\"btn\" id=\"mk_go\">下載／更新市場資料</button>\n<div class=\"prog hide\" id=\"mk_prog\"><i id=\"mk_bar\" style=\"width:0\"></i></div>\n<p class=\"note\" id=\"mk_msg\">資料按需下載並存在這支手機的瀏覽器裡；第一次下載一年份約需 1～2 分鐘。以下各項都是<b>獨立評分</b>，不加入報價頁的多空總分；權重與門檻為待驗證初始值，不代表勝率。</p>\n<div id=\"mk_warn\"></div>\n<div class=\"card\"><h2>事件日曆（未來 60 天）</h2><div id=\"mk_ev\"></div><p class=\"note\">事件本身不給多空分數，只提醒波動風險。CPI、PCE、非農、法說會、財報等請在後台「自訂事件」輸入。</p></div>\n<div class=\"card\"><h2>法人籌碼</h2><div id=\"mk_chip\"></div><div class=\"fig sm\"><svg id=\"mk_c1\" role=\"img\" aria-label=\"外資期貨淨部位走勢\"></svg></div><div class=\"legend\"><span><i style=\"background:var(--ink)\"></i>外資淨部位（大台約當口數）</span></div></div>\n<div class=\"card\"><h2>未平倉量（OI）</h2><div id=\"mk_oi\"></div><div class=\"fig sm\"><svg id=\"mk_c2\" role=\"img\" aria-label=\"未平倉量走勢\"></svg></div></div>\n<div class=\"card\"><h2>期現貨基差</h2><div id=\"mk_bs\"></div><div class=\"fig sm\"><svg id=\"mk_c3\" role=\"img\" aria-label=\"基差走勢\"></svg></div></div>\n<div class=\"card\"><h2>市場廣度（上市漲跌家數）</h2><div id=\"mk_br\"></div><div class=\"fig sm\"><svg id=\"mk_c4\" role=\"img\" aria-label=\"騰落線\"></svg></div><div class=\"legend\"><span><i style=\"background:var(--ink)\"></i>騰落線（相對值）</span></div></div>\n<div class=\"card\"><h2>外部市場（Yahoo，非官方）</h2><div id=\"mk_ext\"></div></div>\n<div class=\"card\"><h2>選擇權 Put／Call Ratio</h2><div id=\"mk_pcr\"></div><div class=\"fig sm\"><svg id=\"mk_c5\" role=\"img\" aria-label=\"PCR 走勢\"></svg></div><div class=\"legend\"><span><i style=\"background:var(--ink)\"></i>未平倉量 PCR</span><span><i style=\"background:var(--mut)\"></i>成交量 PCR</span></div></div>\n</section>\n\n<section id=\"v3\" class=\"hide\">\n<div class=\"card\">\n  <h2>評分策略回測</h2>\n  <p class=\"note\">回測與報價頁共用同一套評分函式，但歷史只有每日 K 線，所以回測只能模擬「收盤評分 ≥ 進場門檻 → 隔日開盤做多；收盤評分 &lt; 出場門檻 → 隔日開盤平倉」；報價頁若依盤中即時評分操作，實際結果可能與回測不同。只做多。下面三個門檻預設帶入後台設定，在這裡改只影響這次回測。價格基準為大台近月連續序列（回溯調整），損益依所選商品的每點價值計算。</p>\n  <div class=\"row\">\n    <div><label for=\"bt_years\">下載歷史年數（另加約 15 個月暖機）</label><input id=\"bt_years\" type=\"number\" inputmode=\"numeric\" value=\"5\"></div>\n    <div><label for=\"bt_from\">回測起始</label><input id=\"bt_from\" type=\"date\"></div>\n    <div><label for=\"bt_to\">回測結束</label><input id=\"bt_to\" type=\"date\"></div>\n  </div>\n  <div class=\"row\">\n    <div><label for=\"bt_prod\">回測商品</label><select id=\"bt_prod\"><option value=\"TMF\">微台（10 元/點）</option><option value=\"MXF\">小台（50 元/點）</option><option value=\"TXF\">大台（200 元/點）</option></select></div>\n    <div><label for=\"bt_cap\">初始資金（元）</label><input id=\"bt_cap\" type=\"number\" inputmode=\"numeric\" value=\"300000\"></div>\n    <div><label for=\"bt_lots\">每次交易口數</label><input id=\"bt_lots\" type=\"number\" inputmode=\"numeric\" value=\"1\"></div>\n    <div><label for=\"bt_risk\">單筆最大資金風險 %（有停損時用來限制口數）</label><input id=\"bt_risk\" type=\"number\" inputmode=\"decimal\" value=\"10\"></div>\n    <div><label for=\"bt_margin\">每口保證金（假設值）</label><input id=\"bt_margin\" type=\"number\" inputmode=\"numeric\" value=\"17000\"></div>\n  </div>\n  <div class=\"row\">\n    <div><label for=\"bt_comm\">手續費（元／口／邊）</label><input id=\"bt_comm\" type=\"number\" inputmode=\"decimal\" value=\"20\"></div>\n    <div><label for=\"bt_tax\">期貨交易稅率</label><input id=\"bt_tax\" type=\"number\" inputmode=\"decimal\" step=\"any\" value=\"0.00002\"></div>\n    <div><label for=\"bt_slip\">滑價（點／邊）</label><input id=\"bt_slip\" type=\"number\" inputmode=\"decimal\" value=\"1\"></div>\n  </div>\n  <div class=\"row\">\n    <div><label for=\"bt_se\">進場門檻：收盤評分 ≥</label><input id=\"bt_se\" type=\"number\" inputmode=\"decimal\" step=\"any\"></div>\n    <div><label for=\"bt_sx\">出場門檻：收盤評分 &lt;</label><input id=\"bt_sx\" type=\"number\" inputmode=\"decimal\" step=\"any\"></div>\n    <div><label for=\"bt_stopatr\">停損：進場價 − N×ATR（0＝不設）</label><input id=\"bt_stopatr\" type=\"number\" inputmode=\"decimal\" step=\"any\"></div>\n    <div><label for=\"bt_trail\">ATR 移動停損（倍，0＝不用）</label><input id=\"bt_trail\" type=\"number\" inputmode=\"decimal\" value=\"0\"></div>\n    <div><label for=\"bt_hold\">最大持倉交易日（0＝不限）</label><input id=\"bt_hold\" type=\"number\" inputmode=\"numeric\" value=\"0\"></div>\n  </div>\n  <div class=\"row\">\n    <div><label for=\"bt_cross\">評分負轉正輔助進場</label><select id=\"bt_cross\"><option value=\"0\">關閉</option><option value=\"1\">開啟</option></select></div>\n    <div><label for=\"bt_ctol\">負轉正出場容忍（分）</label><input id=\"bt_ctol\" type=\"number\" inputmode=\"decimal\" step=\"any\"></div>\n  </div>\n  <p class=\"note\">負轉正：前一個收盤評分 &lt; 0、當天收盤評分 &gt; 0（還沒到進場門檻）時，隔天開盤進場。分數回到出場門檻以上之前，跌破「進場評分 − 容忍」才出場；之後改回一般出場門檻。這是輔助規則，2.6 年的資料只顯示小幅改善，尚未確認有效。</p>\n  <p class=\"note\">轉倉規則：持倉跨過換月時，於換月日計入舊約平倉與新約建倉的手續費、交易稅與滑價。保證金使用你輸入的假設值，歷史保證金變動與追繳未模擬。</p>\n  <div class=\"btns\"><button class=\"btn2\" id=\"bt_run\">執行回測</button><button class=\"btn2\" id=\"bt_perf\">評分有效性分析</button><button class=\"btn2\" id=\"bt_oos\">樣本外驗證</button></div>\n  <p class=\"note\" id=\"bt_msg\" role=\"status\"></p>\n</div>\n<div id=\"bt_out\"></div>\n<div class=\"card\" id=\"rsc\">\n  <h2>統計驗證</h2>\n  <p class=\"note\">用上方相同的期間、成本與資金設定：基準比較、前後段、成本壓力、因子相關性與消融、分數區間未來報酬、MFE／MAE、市場狀態績效。</p>\n  <div class=\"btns\"><button class=\"btn2\" id=\"rs_run\">執行統計驗證</button></div>\n  <p class=\"note\" id=\"rs_msg\" role=\"status\"></p>\n  <div id=\"rs_out\"></div>\n</div>\n<div class=\"card\" id=\"bt_senscard\">\n  <h2>參數敏感度分析</h2>\n  <p class=\"note\">最多測 30 組參數組合。每組都依時間切成前 70% 訓練、後 30% 樣本外；只用訓練期間挑參數（淨損益 ÷ 最大回撤，交易至少 10 筆），樣本外只拿來驗證，不能反覆調整後還當成獨立驗證。</p>\n  <div class=\"row\">\n    <div><label for=\"se_p1\">參數一</label><select id=\"se_p1\"></select></div><div><label for=\"se_v1\">數值（逗號分隔）</label><input id=\"se_v1\" type=\"text\"></div>\n  </div>\n  <div class=\"row\">\n    <div><label for=\"se_p2\">參數二（可不選）</label><select id=\"se_p2\"></select></div><div><label for=\"se_v2\">數值（逗號分隔）</label><input id=\"se_v2\" type=\"text\"></div>\n  </div>\n  <div class=\"row\"><div><label for=\"se_metric\">熱力圖顏色</label><select id=\"se_metric\"><option value=\"obj\">訓練：淨損益÷最大回撤</option><option value=\"net\">訓練：淨損益</option><option value=\"pf\">訓練：Profit Factor</option><option value=\"tnet\">樣本外：淨損益</option></select></div></div>\n  <div class=\"btns\"><button class=\"btn2\" id=\"se_run\">執行敏感度分析</button><button class=\"btn2\" id=\"se_wf\">Walk-forward 滾動驗證</button></div>\n  <p class=\"note\" id=\"se_msg\" role=\"status\"></p>\n  <div id=\"se_out\"></div>\n</div>\n</section>\n<section id=\"v2\" class=\"hide\">\n<div id=\"verr\"></div>\n<div class=\"card\"><h2>八項評價因子</h2>\n  <p class=\"note\">勾選啟用並設定權重。總分＝100 × Σ(因子分數 × 權重) ÷ Σ(有資料的因子權重)。分數為 +1、+0.5、0、-0.5、-1 五段。</p>\n  <div id=\"frows\"></div><p class=\"note\">啟用中的權重合計：<b id=\"wsum\">—</b></p>\n</div>\n<div id=\"sform\"></div>\n<div class=\"card\" id=\"alcard\"><h2>Discord 推播與多裝置同步</h2>\n  <p class=\"note\">App 沒開時也能收到提醒：盤中（日盤與夜盤）每 15 分鐘用即時評分檢查買進／賣出訊號（假設你是空手，連續兩次成立才通知）與評分變化；每分鐘檢查短時間急漲急跌；觸及已保存停損時立即通知；收盤後送一則摘要，確認當天訊號並列出你的持倉狀況。需要先在 Cloudflare 完成設定（Webhook、推播金鑰、KV、排程）。推播只負責提醒，不會下單、不會改動持倉紀錄。</p>\n  <div class=\"row\"><div><label for=\"al_key\">同步／推播金鑰（與 Cloudflare 的 ALERT_KEY 相同；每台裝置都要填一次，金鑰本身不會同步）</label><input id=\"al_key\" type=\"password\" autocomplete=\"off\"></div></div>\n  <div class=\"row\"><label class=\"chk2\"><input type=\"checkbox\" id=\"al_sig\" checked> 盤中買進／賣出訊號（每 15 分鐘，假設空手）</label><label class=\"chk2\"><input type=\"checkbox\" id=\"al_stop\" checked> 觸及已保存停損（每分鐘，看持倉）</label><label class=\"chk2\"><input type=\"checkbox\" id=\"al_sum\" checked> 收盤摘要（14:45 後）</label><label class=\"chk2\"><input type=\"checkbox\" id=\"al_sev\" checked> 盤中評分變化（負轉正、升破進場、跌破出場；每 15 分鐘）</label><label class=\"chk2\"><input type=\"checkbox\" id=\"al_mv\" checked> 盤中急漲急跌（每分鐘）</label></div>\n  <div class=\"row\"><div><label for=\"al_mvw\">急漲急跌：幾分鐘內</label><input id=\"al_mvw\" type=\"number\" min=\"3\" max=\"30\" step=\"1\" inputmode=\"numeric\"></div><div><label for=\"al_mvp\">漲跌幅達（%）</label><input id=\"al_mvp\" type=\"number\" min=\"0.2\" max=\"5\" step=\"0.1\" inputmode=\"decimal\"></div></div>\n  <div class=\"btns\"><button class=\"btn2\" id=\"al_save\">儲存並同步</button><button class=\"btn2\" id=\"al_test\">傳送測試訊息</button><button class=\"btn2\" id=\"al_stat\">檢查狀態</button></div>\n  <p class=\"note\" id=\"al_msg\" role=\"status\"></p>\n  <h3>多裝置同步</h3>\n  <p class=\"note\">填好金鑰後，參數設定、持倉（含歷史紀錄）與推播選項會存到你自己的 Cloudflare KV，其他裝置填同一把金鑰就會自動載入。兩台都改過時不會自動合併，會請你選用哪一份。</p>\n  <div class=\"btns\"><button class=\"btn2\" id=\"sy_now\">立即同步</button><button class=\"btn2\" id=\"sy_restore\">還原同步前的備份</button></div>\n  <p class=\"note\" id=\"sy_msg\" role=\"status\"></p>\n</div>\n<div class=\"card\"><h2>設定檔</h2>\n  <div class=\"btns\"><button class=\"btn2\" id=\"sreset\">恢復預設值</button><button class=\"btn2\" id=\"sexport\">匯出 JSON</button><button class=\"btn2\" id=\"simport\">匯入 JSON</button>\n  <label class=\"btn2\" style=\"display:inline-flex;align-items:center;margin:0;color:var(--ink)\">選擇檔案<input id=\"sfile\" type=\"file\" accept=\".json,application/json\" style=\"display:none\"></label></div>\n  <textarea id=\"sjson\" class=\"hide\" style=\"margin-top:10px\" placeholder=\"把 JSON 設定貼在這裡，再按「匯入 JSON」\"></textarea>\n  <p class=\"note\" id=\"smsg\"></p>\n  <details><summary>報價更新速度診斷</summary><div id=\"qdiag\" class=\"note\">尚無紀錄</div></details>\n  <details><summary>參數變更紀錄（最近 10 次儲存）</summary><div id=\"pvlog\" class=\"note\"></div></details>\n</div>\n<button class=\"btn\" id=\"save\">儲存設定</button><p class=\"saved\" id=\"savedmsg\" role=\"status\"></p>\n<p class=\"note\">設定存在這支手機的瀏覽器裡。舊版設定會自動轉換成新版格式。API 說明：<a href=\"/api\" target=\"_blank\">/api</a>。</p>\n</section>\n</main>\n<script src=\"/core.js\"></script>\n<script>\n{\nconst $=id=>document.getElementById(id);\nconst E=Engine;\nlet S=null,Q=null,H=null,R=null,FUT=null;\nconst fmt=(v,d=0)=>v==null||!isFinite(v)?\"—\":Number(v).toLocaleString(\"zh-TW\",{minimumFractionDigits:d,maximumFractionDigits:d});\nconst sgn=v=>v>0?\"+\":\"\";\nconst cls=v=>v>0?\"up\":v<0?\"dn\":\"fl\";\nconst nz=v=>{const x=parseFloat(v);return isFinite(x)?x:null};\nconst SCORETXT0={\"1\":\"+1 明確偏多\",\"0.5\":\"+0.5 初步偏多\",\"0\":\"0 中性\",\"-0.5\":\"-0.5 初步偏空\",\"-1\":\"-1 明確偏空\"};\nconst SCORETXT=new Proxy(SCORETXT0,{get:(o,k)=>k in o?o[k]:(isFinite(+k)?`${+k>0?\"+\":\"\"}${(+k).toFixed(2)} ${+k>=0.75?\"明確偏多\":+k>=0.25?\"偏多\":+k<=-0.75?\"明確偏空\":+k<=-0.25?\"偏空\":\"中性\"}（連續）`:undefined)});   // 連續分數（斜率實驗選項）沒有固定五級文字\nconst DIRTXT={\"1\":\"上揚\",\"0\":\"持平\",\"-1\":\"下彎\"};\nconst pvS=x=>x==null?\"—\":String(x).replace(/^[vs]\\d+-/,\"\");\nfunction lsGet(k){try{return JSON.parse(localStorage.getItem(k))}catch(e){return null}}\nfunction lsSet(k,v){try{localStorage.setItem(k,JSON.stringify(v));return true}catch(e){return false}}\nfunction el(tag,attrs,...kids){const e=document.createElement(tag);for(const k in attrs||{}){if(k===\"class\")e.className=attrs[k];else if(k===\"text\")e.textContent=attrs[k];else e.setAttribute(k,attrs[k]);}for(const c of kids)if(c!=null)e.append(c);return e;}\n/** 多則提示合併成一則總結：只有一則時直接顯示；多則時顯示「n 項提示」與第一則摘要，明細收合（手機不用一直往下滑） */\nfunction warnBox(list,bad){\n list=[...new Set((list||[]).filter(Boolean))];if(!list.length)return el(\"div\");\n if(list.length===1)return el(\"div\",{class:\"err\"+(bad?\" bad\":\"\"),text:list[0]});\n const d=el(\"details\",{class:\"err wb\"+(bad?\" bad\":\"\")}),first=list[0].length>34?list[0].slice(0,34)+\"…\":list[0];\n d.append(el(\"summary\",{text:`⚠ ${list.length} 項提示：${first}（點開看全部）`}));\n const ul=el(\"ul\");for(const w of list)ul.append(el(\"li\",{text:w}));d.append(ul);return d;\n}\nlet MSGS=[];\nfunction msg(t,bad){MSGS.push({t,bad:!!bad});const e=$(\"errs\");e.innerHTML=\"\";const bads=MSGS.filter(m=>m.bad).map(m=>m.t),rest=MSGS.filter(m=>!m.bad).map(m=>m.t);\n if(bads.length)e.append(warnBox(bads,true));if(rest.length)e.append(warnBox(rest));}\n\n/* ---------- 卡片收合（手機上頁面太長）：點卡片標題展開／收起；常用卡片預設展開，其餘收起，記住你的選擇 ---------- */\nfunction foldInit(root){const FOLD_KEY=\"taifex_fold\",FOLD_OPEN=[\"趨勢評分\",\"市場狀態與評分動能\",\"技術指標\",\"交易規劃\",\"評分策略\",\"我的部位\",\"評分策略回測\"];\n const foldKey=c=>{const h=c.querySelector(\":scope>h2\");return h?h.textContent.replace(/\\s+/g,\" \").trim().slice(0,24):null;};let st={};try{st=JSON.parse(localStorage.getItem(FOLD_KEY)||\"{}\")||{};}catch(e){}\n (root||document).querySelectorAll(\"section .card\").forEach(c=>{const h=c.querySelector(\":scope>h2\");if(!h||h.dataset.fi)return;h.dataset.fi=\"1\";h.classList.add(\"fh\");h.setAttribute(\"role\",\"button\");h.setAttribute(\"tabindex\",\"0\");\n  const k=foldKey(c),open=k in st?st[k]:(c.closest(\"#v2\")?false:FOLD_OPEN.some(x=>k.startsWith(x)));c.classList.toggle(\"fold\",!open);h.setAttribute(\"aria-expanded\",String(open));\n  const tg=e=>{if(e.target.closest(\"button,a,input,select,label\"))return;const nowOpen=!c.classList.toggle(\"fold\");h.setAttribute(\"aria-expanded\",String(nowOpen));\n   let s2={};try{s2=JSON.parse(localStorage.getItem(FOLD_KEY)||\"{}\")||{};}catch(e){}s2[k]=nowOpen;try{localStorage.setItem(FOLD_KEY,JSON.stringify(s2));}catch(e){}\n   if(nowOpen)requestAnimationFrame(()=>{try{const sec=c.closest(\"section\").id;if(sec===\"v3\")btShow();else if(sec===\"v4\"||sec===\"v5\"){if(R)taRender();mkShow();}else if(R)render();}catch(e){}});};\n  h.addEventListener(\"click\",tg);h.addEventListener(\"keydown\",e=>{if(e.key===\"Enter\"||e.key===\" \"){e.preventDefault();tg(e);}});});}\nfunction tab(n){for(const k of [1,2,3,4,5,6]){$(\"v\"+k).classList.toggle(\"hide\",!(n===k||(n===4&&k===5)));const b=$(\"t\"+k);if(b)b.classList.toggle(\"on\",n===k);}if(n===3)btShow();if(n===4){if(R)taRender();else $(\"go\").click();mkShow();}}\nfoldInit();$(\"t1\").onclick=()=>tab(1);$(\"t2\").onclick=()=>tab(2);$(\"t3\").onclick=()=>tab(3);$(\"t4\").onclick=()=>tab(4);$(\"t6\").onclick=()=>tab(6);\n\n/* ---------- 設定 ---------- */\nconst GROUPS=[\n [\"商品與資料\",[[\"product\",\"商品\",\"sel\",[[\"TXF\",\"大台（200元/點）\"],[\"MXF\",\"小台（50元/點）\"],[\"TMF\",\"微台（10元/點）\"]]],[\"session\",\"報價時段\",\"sel\",[[\"auto\",\"自動\"],[\"day\",\"日盤\"],[\"night\",\"夜盤\"]]],[\"kline\",\"K 線類型\",\"sel\",[[\"full\",\"日盤＋夜盤（全日）\"],[\"day\",\"只含日盤\"]]],[\"history_days\",\"歷史 K 線天數（日曆天）\",\"int\"],[\"pctDays\",\"歷史百分位計算天數（交易日）\",\"int\"]]],\n [\"多空門檻\",[[\"thresholds.strongBull\",\"強勢多頭 ≥\",\"num\"],[\"thresholds.bull\",\"初步偏多 ≥\",\"num\"],[\"thresholds.bear\",\"初步偏空 ≤\",\"num\"],[\"thresholds.strongBear\",\"強勢空頭 ≤\",\"num\"]]],\n [\"評價模型（實驗性）\",[[\"v4.trendModel\",\"趨勢評分模型\",\"sel\",[[\"v3\",\"原八因子（預設、基準組）\"],[\"v4c\",\"候選模型（乖離移出、MACD 新規則、週線只用已完成週）\"]]],[\"v4.decisionModel\",\"總覽的交易建議依據\",\"sel\",[[\"v3\",\"評分門檻：評分 ≥ 進場門檻（預設）\"],[\"v4\",\"綜合決策（實驗性，回測未優於評分門檻）\"]]],[\"v4.levelSource\",\"綜合決策的支撐壓力依據（技術停損、目標、支撐位置）\",\"sel\",[[\"zones\",\"有效支撐壓力區（預設，與 K 線圖同一套）\"],[\"swing\",\"波段高低點（舊版，可比較）\"]]],\n   [\"v4.quality.buy\",\"進場品質：可買進門檻（0～100）\",\"num\"],[\"v4.quality.good\",\"進場品質：品質較佳門檻\",\"num\"],[\"v4.quality.wait\",\"進場品質：等待確認門檻\",\"num\"],\n   [\"v4.quality.wRR\",\"品質權重：風報比\",\"num\"],[\"v4.quality.wHeat\",\"品質權重：乖離過熱\",\"num\"],[\"v4.quality.wSup\",\"品質權重：支撐位置\",\"num\"],[\"v4.quality.wMom\",\"品質權重：評分動能\",\"num\"],\n   [\"v4.regime.confirm\",\"市場狀態確認天數（遲滯）\",\"int\"],[\"v4.regime.adxStrong\",\"ADX 強趨勢門檻\",\"num\"],[\"v4.regime.adxWeak\",\"ADX 弱趨勢門檻\",\"num\"],[\"v4.regime.deep\",\"跌深定義：距 60 日高點 %\",\"num\"],\n   [\"v4.candWeights.weekly\",\"候選權重：週線\",\"num\"],[\"v4.candWeights.align\",\"候選權重：均線排列\",\"num\"],[\"v4.candWeights.slope\",\"候選權重：斜率扣抵\",\"num\"],[\"v4.candWeights.structure\",\"候選權重：高低點結構\",\"num\"],\n   [\"v4.candWeights.macd\",\"候選權重：MACD\",\"num\"],[\"v4.candWeights.volume\",\"候選權重：量價\",\"num\"],[\"v4.candWeights.boll\",\"候選權重：布林\",\"num\"],[\"v4.candWeights.bias\",\"候選權重：乖離（預設 0，移到進場品質）\",\"num\"],\n   [\"risk.maxLossNT\",\"單筆最大虧損金額（元，0＝不設；不足 1 口時不給正式買進）\",\"num\"],[\"costs.commission\",\"交易成本：手續費（元／口／邊）\",\"num\"],[\"costs.taxRate\",\"交易成本：期交稅率\",\"num\"],[\"costs.slipPts\",\"交易成本：滑價（點／邊）\",\"num\"]]],\n [\"進場條件\",[[\"minCoverage\",\"最低資料覆蓋率 %\",\"num\"],[\"quoteRefreshSec\",\"盤中自動更新間隔（秒，5～60）\",\"int\"],[\"quotePrimary\",\"即時報價主要來源\",\"sel\",[[\"yahoo\",\"Yahoo 股市（預設；失敗時改用期交所）\"],[\"taifex\",\"期交所（失敗時改用 Yahoo 股市）\"]]],[\"trustYahoo\",\"Yahoo 股市報價視為正式即時報價（關閉則只顯示、不產生進場訊號）\",\"bool\"],[\"rr.min\",\"最低風報比（1 : X）\",\"num\"],[\"rr.lots\",\"預設口數\",\"int\"],[\"allowShort\",\"啟用做空建議\",\"bool\"]]],\n [\"均線扣抵與斜率\",[[\"deduction.days\",\"扣抵預測天數\",\"int\"],[\"deduction.factorDays\",\"評分用扣抵天數\",\"int\"],[\"deduction.slopeN\",\"均線斜率計算週期\",\"int\"],[\"deduction.flatPct\",\"持平門檻（%／日）\",\"num\"],[\"deduction.slopeContinuous\",\"斜率因子改用連續分數（實驗性：回測小幅改善、證據有限；改了會重算所有歷史評分）\",\"bool\"],[\"deduction.actualShare\",\"實際斜率占比 %（其餘為扣抵預測）\",\"num\"]]],\n [\"MACD\",[[\"macd.fast\",\"快線\",\"int\"],[\"macd.slow\",\"慢線\",\"int\"],[\"macd.sig\",\"訊號線\",\"int\"],[\"macd.fadeBars\",\"柱體連續縮短幾根轉向\",\"int\"]]],\n [\"布林通道\",[[\"boll.n\",\"週期\",\"int\"],[\"boll.k\",\"標準差倍數\",\"num\"],[\"boll.squeezePct\",\"帶寬百分位 ≤ 此值視為收斂\",\"num\"]]],\n [\"量價\",[[\"volume.source\",\"量能來源\",\"sel\",[[\"spot\",\"加權指數成交金額（證交所，上市）\"],[\"futures\",\"台指期成交量（全部月份）\"]]],[\"volume.n\",\"均量天數（完整交易日）\",\"int\"],[\"volume.hi\",\"放量門檻（倍）\",\"num\"],[\"volume.lo\",\"縮量門檻（倍）\",\"num\"]]],\n [\"高低點結構\",[[\"pivot.lookback\",\"Pivot Lookback（左右各幾根）\",\"int\"],[\"pivot.zoneATR\",\"支撐壓力區寬度（×ATR）\",\"num\"]]],\n [\"ATR 與停損\",[[\"atr.n\",\"ATR 週期\",\"int\"],[\"atr.stopMult\",\"停損緩衝倍數（×ATR）\",\"num\"],[\"atr.targetATR\",\"無壓力時目標（×ATR）\",\"num\"],[\"atr.trailATR\",\"移動停利（×ATR）\",\"num\"]]],\n [\"交易風險\",[[\"risk.hotPct\",\"過熱：MA20 乖離百分位 ≥\",\"num\"],[\"risk.coldPct\",\"超跌：MA20 乖離百分位 ≤\",\"num\"],[\"risk.staleMin\",\"報價超過幾分鐘視為過期\",\"int\"]]],\n [\"評分動能\",[[\"momentum.mild\",\"5 日變化 ≥ 此值為「逐漸」改善／惡化\",\"num\"],[\"momentum.strong\",\"5 日變化 ≥ 此值為「明顯」改善／惡化\",\"num\"]]],\n [\"ADX／DMI\",[[\"indicators.adx.n\",\"週期\",\"int\"],[\"indicators.adx.t1\",\"震盪 < \",\"num\"],[\"indicators.adx.t2\",\"逐漸形成 < \",\"num\"],[\"indicators.adx.t3\",\"明確趨勢 < \",\"num\"],[\"indicators.adx.t4\",\"強勢 < （以上為極強）\",\"num\"]]],\n [\"RSI／KD／CCI／%R\",[[\"indicators.rsi.n\",\"RSI 週期\",\"int\"],[\"indicators.rsi.ob\",\"RSI 超買\",\"num\"],[\"indicators.rsi.os\",\"RSI 超賣\",\"num\"],[\"indicators.kd.n\",\"KD RSV 週期\",\"int\"],[\"indicators.kd.k\",\"K 平滑\",\"int\"],[\"indicators.kd.d\",\"D 平滑\",\"int\"],[\"indicators.kd.hi\",\"KD 高檔\",\"num\"],[\"indicators.kd.lo\",\"KD 低檔\",\"num\"],[\"indicators.kd.dullDays\",\"鈍化天數\",\"int\"],[\"indicators.cci.n\",\"CCI 週期\",\"int\"],[\"indicators.wr.n\",\"%R 週期\",\"int\"],[\"indicators.wr.ob\",\"%R 超買\",\"num\"],[\"indicators.wr.os\",\"%R 超賣\",\"num\"]]],\n [\"SAR／OBV／背離\",[[\"indicators.sar.af\",\"SAR 加速因子\",\"num\"],[\"indicators.sar.max\",\"SAR 最大加速因子\",\"num\"],[\"indicators.obv.ma\",\"OBV 均線\",\"int\"],[\"indicators.div.lookback\",\"背離 Pivot（保留，目前用結構 Pivot）\",\"int\"],[\"indicators.div.maxGap\",\"兩個高低點最大間隔（日）\",\"int\"],[\"indicators.div.recent\",\"背離有效天數\",\"int\"]]],\n [\"AVWAP 錨定點\",[[\"indicators.avwap.swingHigh\",\"最近確認波段高點\",\"bool\"],[\"indicators.avwap.swingLow\",\"最近確認波段低點\",\"bool\"],[\"indicators.avwap.hi60\",\"60 日最高點\",\"bool\"],[\"indicators.avwap.lo60\",\"60 日最低點\",\"bool\"],[\"indicators.avwap.breakout\",\"最近放量突破日\",\"bool\"],[\"indicators.avwap.bigBar\",\"大量長紅／長黑\",\"bool\"],[\"indicators.avwap.month\",\"本月第一個交易日\",\"bool\"],[\"indicators.avwap.quarter\",\"本季第一個交易日\",\"bool\"],[\"indicators.avwap.custom\",\"自訂日期（YYYY-MM-DD）\",\"text\"]]],\n [\"評分策略（只做多）\",[[\"scoreStrategy.useLive\",\"盤中改用即時評分判斷（未經回測驗證；關閉＝收盤策略，與回測一致）\",\"bool\"],[\"scoreStrategy.entry\",\"進場門檻：評分 ≥\",\"num\"],[\"scoreStrategy.exit\",\"出場門檻：評分 <\",\"num\"],[\"scoreStrategy.stopATR\",\"固定停損：成交價 − N × 進場 ATR（0＝不設）\",\"num\"],[\"scoreStrategy.trailATR\",\"移動停損：收盤 − N × ATR，只收緊（0＝不用）\",\"num\"],[\"scoreStrategy.cross\",\"評分負轉正輔助進場：前一收盤評分 < 0、今天 > 0 就可考慮買進（證據有限，待驗證）\",\"bool\"],[\"scoreStrategy.crossTol\",\"負轉正出場容忍：分數回到出場門檻前，跌破「進場評分 − 此值」出場\",\"num\"],[\"scoreStrategy.jumpAlert\",\"評分快速回升提醒（只提醒，不是進場條件；回測證據有限，待驗證）\",\"bool\"],[\"scoreStrategy.jumpDays\",\"快速回升：和幾個交易日前的收盤評分比較\",\"num\"],[\"scoreStrategy.jumpRise\",\"快速回升：評分上升至少幾分\",\"num\"]]],\n [\"支撐壓力整合\",[[\"levels.mergeATR\",\"合併距離（×ATR）\",\"num\"],[\"levels.lookback\",\"回看根數（Pivot、缺口、測試次數）\",\"int\"],[\"levels.vpBars\",\"成交量分布估算根數\",\"int\"]]],\n [\"多維度市場資料（獨立評分，不加入總分）\",[[\"market.chipDays\",\"法人籌碼與 PCR 下載天數（日曆天，≤1095）\",\"int\"],[\"market.breadthDays\",\"漲跌家數下載交易日數（≤60）\",\"int\"],[\"market.bfiDays\",\"現貨法人買賣超下載交易日數（≤60）\",\"int\"],[\"market.events\",\"自訂事件（YYYY-MM-DD 名稱，以 ; 分隔）\",\"text\"]]],\n];\nconst getP=(o,p)=>p.split(\".\").reduce((a,k)=>a&&a[k],o);\nconst setP=(o,p,v)=>{const ks=p.split(\".\"),last=ks.pop();ks.reduce((a,k)=>a[k],o)[last]=v;};\nconst fid=p=>\"s_\"+p.replace(/\\./g,\"_\");\nfunction buildForm(){\n $(\"frows\").innerHTML=\"\";\n for(const [k,n] of E.FACTORS){\n  const cb=el(\"input\",{type:\"checkbox\",class:\"sw\",id:\"en_\"+k,\"aria-label\":\"啟用\"+n}),w=el(\"input\",{type:\"number\",inputmode:\"decimal\",id:\"w_\"+k,\"aria-label\":n+\"權重\",step:\"any\"});\n  cb.addEventListener(\"change\",wsum);w.addEventListener(\"input\",wsum);\n  $(\"frows\").append(el(\"div\",{class:\"frow\"},cb,el(\"span\",{text:n}),w));\n }\n $(\"sform\").innerHTML=\"\";\n // v4.3：一般參數在前；研究用參數（指標細節、候選模型）集中在後面，避免日常調整時混淆\n const GEN=[\"商品與資料\",\"進場條件\",\"評分策略（只做多）\",\"ATR 與停損\",\"交易風險\"],isGen=g=>GEN.some(x=>g.startsWith(x));\n const ORD=[...GROUPS.filter(([g])=>isGen(g)),...GROUPS.filter(([g])=>!isGen(g))];let resHead=false;\n $(\"sform\").append(el(\"h3\",{text:\"一般參數\"}));\n for(const [g,fs] of ORD){\n  if(!isGen(g)&&!resHead){resHead=true;$(\"sform\").append(el(\"h3\",{text:\"研究用參數\"}),el(\"p\",{class:\"note\",text:\"指標細節、候選模型與權重門檻：調整後請到「回測驗證」重新檢查，不建議日常修改。\"}));}\n  const row=el(\"div\",{class:\"row\"});\n  for(const [p,l,t,opts] of fs){\n   const id=fid(p);let inp;\n   if(t===\"sel\"){inp=el(\"select\",{id});for(const [v,tx] of opts)inp.append(el(\"option\",{value:v,text:tx}));}\n   else if(t===\"bool\"){inp=el(\"select\",{id});inp.append(el(\"option\",{value:\"true\",text:\"是\"}),el(\"option\",{value:\"false\",text:\"否\"}));}\n   else if(t===\"text\")inp=el(\"input\",{id,type:\"text\"});\n   else inp=el(\"input\",{id,type:\"number\",inputmode:t===\"int\"?\"numeric\":\"decimal\",step:\"any\"});\n   row.append(el(\"div\",{},el(\"label\",{for:id,text:l}),inp));\n  }\n  $(\"sform\").append(el(\"div\",{class:\"card\"},el(\"h2\",{text:g}),row));\n }\n foldInit($(\"sform\"));\n}\nfunction fillForm(s){\n for(const [k] of E.FACTORS){$(\"en_\"+k).checked=!!s.enabled[k];$(\"w_\"+k).value=s.weights[k];}\n for(const [,fs] of GROUPS)for(const [p,,t] of fs){const v=getP(s,p);$(fid(p)).value=t===\"bool\"?String(!!v):v;}\n wsum();\n}\nfunction readForm(){\n const s=E.clone(S||E.DEFAULTS);\n for(const [k] of E.FACTORS){s.enabled[k]=$(\"en_\"+k).checked;s.weights[k]=nz($(\"w_\"+k).value)??NaN;}\n for(const [,fs] of GROUPS)for(const [p,,t] of fs){const raw=$(fid(p)).value;setP(s,p,t===\"sel\"||t===\"text\"?raw.trim():t===\"bool\"?raw===\"true\":(nz(raw)??NaN));}\n return s;\n}\nfunction wsum(){let t=0;for(const [k] of E.FACTORS)if($(\"en_\"+k).checked)t+=nz($(\"w_\"+k).value)||0;$(\"wsum\").textContent=fmt(t,1)+(Math.abs(t-100)<1e-9?\"%\":\"%（不必剛好 100，會自動換算）\");}\nfunction showErrs(list){$(\"verr\").innerHTML=\"\";for(const e of list)$(\"verr\").append(el(\"div\",{class:\"err bad\",text:e}));if(list.length)window.scrollTo({top:0});}\nfunction loadSettings(){\n const raw=lsGet(\"taifex_settings\");let s=E.migrate(raw);\n const errs=E.validate(s);\n if(errs.length){s=E.clone(E.DEFAULTS);msg(\"已儲存的設定不合法，暫用預設值：\"+errs.join(\"；\"),true);}\n else if(raw&&raw.version!==3)lsSet(\"taifex_settings\",s);\n S=s;fillForm(S);pvLogRender();\n if(!$(\"rlots\").value)$(\"rlots\").value=S.rr.lots;\n}\n(()=>{const o=alOpts();$(\"al_key\").value=alKey();$(\"al_stop\").checked=o.stop;$(\"al_sum\").checked=o.summary;$(\"al_sig\").checked=o.signal!==false;$(\"al_sev\").checked=o.scoreEvt!==false;$(\"al_mv\").checked=o.move!==false;$(\"al_mvw\").value=o.moveWin??5;$(\"al_mvp\").value=o.movePct??0.5;})();\n$(\"al_save\").onclick=async()=>{try{localStorage.setItem(AL_KEY,$(\"al_key\").value.trim());localStorage.setItem(AL_OPT,JSON.stringify({stop:$(\"al_stop\").checked,summary:$(\"al_sum\").checked,signal:$(\"al_sig\").checked,scoreEvt:$(\"al_sev\").checked,move:$(\"al_mv\").checked,\n  moveWin:Math.min(30,Math.max(3,Math.round(+$(\"al_mvw\").value||5))),movePct:Math.min(5,Math.max(0.2,+$(\"al_mvp\").value||0.5))}));}catch(e){$(\"al_msg\").textContent=\"這個瀏覽器不允許儲存\";return;}\n $(\"al_msg\").className=\"note\";$(\"al_msg\").textContent=\"同步中…\";await alSync(false);await syPull();};\n$(\"sy_now\").onclick=()=>{syMsg(\"同步中…\");const m=syMeta();(m.dirty?syPush():syPull());};\n$(\"sy_restore\").onclick=()=>syRestore();\n$(\"al_test\").onclick=async()=>{$(\"al_msg\").className=\"note\";try{await alCall(\"/api/alerts/test\",{});$(\"al_msg\").textContent=\"已送出測試訊息，請到 Discord 頻道確認\";}catch(e){$(\"al_msg\").className=\"note err bad\";$(\"al_msg\").textContent=\"測試失敗：\"+e.message;}};\n$(\"al_stat\").onclick=async()=>{$(\"al_msg\").className=\"note\";try{const r=await alCall(\"/api/alerts/status\");const st=r.state||{};\n  $(\"al_msg\").textContent=`Webhook：${r.webhook?\"已設定\":\"未設定\"}｜KV：${r.kv?\"已綁定\":\"未綁定\"}｜伺服器上的持倉：${r.position?`${r.position.side===\"long\"?\"多單\":\"空單\"} 停損 ${r.position.stop??\"未設定\"}${r.position.since?\"（\"+new Date(r.position.since).toLocaleString(\"zh-TW\")+\" 起生效）\":\"\"}`:\"空手\"}｜最後同步：${r.syncedAt?new Date(r.syncedAt).toLocaleString(\"zh-TW\"):\"從未\"}｜最近摘要：${st.summaryDate||\"尚無\"}`;}\n catch(e){$(\"al_msg\").className=\"note err bad\";$(\"al_msg\").textContent=\"檢查失敗：\"+e.message;}};\n$(\"save\").onclick=()=>{\n const s=readForm(),errs=E.validate(s);showErrs(errs);\n if(errs.length){$(\"savedmsg\").textContent=\"有欄位不合法，沒有儲存\";return;}\n const prev=S;S=s;const ok=lsSet(\"taifex_settings\",S);alSync(true);syLocalChanged();\n $(\"savedmsg\").textContent=ok?\"已儲存（參數代碼 \"+pvS(E.paramsVersion(S))+\"）\":\"這個瀏覽器不允許儲存，設定只在這次有效\";\n if(ok){const L=lsGet(\"taifex_pv_log\")||[],pv=E.paramsVersion(S),sv=E.strategyVersion(S),m=(S.v4||{});if(!L.length||L[L.length-1].pv!==pv||L[L.length-1].sv!==sv||L[L.length-1].m!==m.trendModel+\"/\"+m.decisionModel){L.push({t:new Date().toISOString(),pv,sv,m:m.trendModel+\"/\"+m.decisionModel});lsSet(\"taifex_pv_log\",L.slice(-30));}pvLogRender();}\n if(prev&&(prev.product!==S.product||prev.history_days!==S.history_days)){H=null;Q=null;R=null;}\n if(H)run();\n};\nfunction pvLogRender(){const b=$(\"pvlog\");if(!b)return;b.innerHTML=\"\";const L=(lsGet(\"taifex_pv_log\")||[]).slice().reverse();if(!L.length){b.textContent=\"尚無紀錄\";return;}const t=el(\"table\",{class:\"kv\"});for(const x of L.slice(0,10))kv(t,x.t.slice(0,16).replace(\"T\",\" \"),`評價 ${pvS(x.pv)}／策略 ${pvS(x.sv)}／${String(x.m).replace(/^v3\\/v3$/,\"預設模型\").replace(/v4c/,\"候選趨勢\").replace(/\\/v4$/,\"／綜合決策\").replace(/v3/g,\"\").replace(/^\\//,\"\")}`);b.append(t);}\n$(\"sreset\").onclick=()=>{fillForm(E.clone(E.DEFAULTS));showErrs([]);$(\"smsg\").textContent=\"已填入預設值，按「儲存設定」後生效。\";};\n$(\"sexport\").onclick=async()=>{\n const txt=JSON.stringify(S,null,2);$(\"sjson\").classList.remove(\"hide\");$(\"sjson\").value=txt;\n try{await navigator.clipboard.writeText(txt);$(\"smsg\").textContent=\"已複製到剪貼簿，也顯示在上方文字框。\";}catch(e){$(\"smsg\").textContent=\"請長按上方文字框全選後複製。\";}\n};\nfunction importText(txt){\n let obj;try{obj=JSON.parse(txt);}catch(e){$(\"smsg\").textContent=\"JSON 格式錯誤：\"+e.message;return;}\n const s=E.migrate(obj),errs=E.validate(s);showErrs(errs);\n if(errs.length){$(\"smsg\").textContent=\"匯入的設定不合法，沒有套用。\";return;}\n fillForm(s);$(\"smsg\").textContent=\"已載入（\"+(obj.version===3?\"v3\":\"舊版，已轉換\")+\"），按「儲存設定」後生效。\";\n}\n$(\"simport\").onclick=()=>{const t=$(\"sjson\");if(t.classList.contains(\"hide\")||!t.value.trim()){t.classList.remove(\"hide\");t.value=\"\";t.focus();$(\"smsg\").textContent=\"把 JSON 貼進文字框，再按一次「匯入 JSON」。\";return;}importText(t.value);};\n$(\"sfile\").onchange=async e=>{const f=e.target.files[0];if(f)importText(await f.text());e.target.value=\"\";};\n\n/* ---------- 歷史 K 線（存在瀏覽器） ---------- */\nconst DID={TXF:\"TX\",MXF:\"MTX\",TMF:\"TMF\"};\nconst tpeToday=()=>new Date(Date.now()+8*36e5).toISOString().slice(0,10);\nfunction decode(buf){try{return new TextDecoder(\"big5\").decode(buf);}catch(e){return new TextDecoder().decode(buf);}}\nasync function getHistory(progress,opt){\n opt=opt||{};const prod=opt.prod||S.product,days=opt.days||S.history_days,key=\"taifex_hist5_\"+prod,warn=[];\n try{for(const k of Object.keys(localStorage))if(k.startsWith(\"taifex_hist\")&&!k.startsWith(\"taifex_hist5_\"))localStorage.removeItem(k);}catch(e){}\n let c=lsGet(key);if(!c||c.v!==5||!c.raw)c={v:5,raw:{},checked:0,gaps:[]};c.gaps=c.gaps||[];\n const today=tpeToday(),want=E.addDays(today,-days),have=Object.keys(c.raw).sort();\n const stale=Date.now()-c.checked>30*60e3,extend=!c.from||c.from>want;   // c.from：已下載過的最早日期（期交所沒有更早的資料也不會重抓）\n if(stale||extend||c.gaps.length){\n  const ranges=[...c.gaps.filter(g=>g[1]>=want)];\n  if(extend)ranges.push(...E.monthRanges(want,c.from&&have.length?E.addDays(c.from,-1):today));\n  if(stale&&have.length&&c.from&&!(extend&&!have.length))ranges.push(...E.monthRanges(have[have.length-1],today));\n  const failed=[];let k=0;\n  for(let i=0;i<ranges.length;i+=3){\n   await Promise.all(ranges.slice(i,i+3).map(async([a,b])=>{\n    try{const r=await fetch(`/api/daily?cid=${DID[prod]}&start=${a.replace(/-/g,\"/\")}&end=${b.replace(/-/g,\"/\")}`);\n     if(!r.ok)throw new Error(\"HTTP \"+r.status);Object.assign(c.raw,E.parseDailyCsv(decode(await r.arrayBuffer())));}\n    catch(e){failed.push([a,b]);warn.push(`期交所日 K 下載失敗（${a} ~ ${b}）：${e.message}，下次會自動重抓`);}\n    progress(++k,ranges.length);}));\n  }\n  if(extend)c.from=want;\n  const keep=E.addDays(today,-3000);for(const d of Object.keys(c.raw))if(d<keep)delete c.raw[d];\n  c.gaps=failed;if(stale)c.checked=Date.now();\n  if(!lsSet(key,c))warn.push(\"瀏覽器無法儲存歷史資料，下次會重新下載。\");\n }\n const rawIn={};for(const d of Object.keys(c.raw))if(d>=want)rawIn[d]=c.raw[d];\n if(E.buildContinuous(rawIn,\"day\").bars.length>=40)return {source:\"期交所每日行情（近月合約回溯調整）\",raw:rawIn,ohlc:true,warnings:warn,complete:!c.gaps.length};\n try{const y=await (await fetch(`/api/yahoo?range=${days>370?\"2y\":\"1y\"}`)).json();if(y.error)throw new Error(y.error);\n  warn.push(\"期貨日 K 不足，暫用加權指數（只有收盤價）計算；量價與高低點結構因子會標示無資料。\");\n  return {source:\"加權指數（Yahoo 備援，非期貨）\",bars:y.dates.map((d,i)=>({d,o:y.closes[i],h:y.closes[i],l:y.closes[i],c:y.closes[i],v:null})),rollovers:[],ohlc:false,warnings:warn};}\n catch(e){warn.push(\"備援資料也抓不到：\"+e.message);}\n return {source:\"無\",bars:[],rollovers:[],ohlc:true,warnings:warn};\n}\n\n/* ---------- 加權指數成交金額（證交所 FMTQIK，每月一次；過去月份下載過就不再重抓） ---------- */\nconst SA_KEY=\"taifex_spotamt1\";let SA=null;\nasync function getSpotAmt(from,progress){\n let c=lsGet(SA_KEY);if(!c||c.v!==3)c={v:3,d:{},x:{},k:{},mon:{}};/* d：成交金額；x：加權指數收盤；k：加權指數開高低收 */const today=tpeToday(),warn=[];let k=0;const ms=E.monthRanges(from,today);\n for(let i=0;i<ms.length;i+=3)await Promise.all(ms.slice(i,i+3).map(async([a,b])=>{const ym=a.slice(0,7),t=c.mon[ym],done=t&&t>Date.parse(b+\"T23:59:59+08:00\")+864e5;\n  if(!(done||(t&&Date.now()-t<20*60e3))){try{const j=await (await fetch(`/api/twse?r=FMTQIK&date=${ym.replace(\"-\",\"\")}01`)).json();if(j.error)throw new Error(j.error);\n   const m=E.parseFmtqikAmount(j);if(!Object.keys(m).length&&j.data&&j.data.length)throw new Error(\"回應裡找不到「成交金額」欄位\");Object.assign(c.d,m);Object.assign(c.x,E.parseFmtqikIndex(j));\n   try{const k=await (await fetch(`/api/twse?r=MI_5MINS_HIST&date=${ym.replace(\"-\",\"\")}01`)).json();if(!k.error)Object.assign(c.k,E.parseTwseIndexOHLC(k));}catch(e){warn.push(`加權指數 K 線（${ym}）下載失敗：${e.message}`);}\n   c.mon[ym]=Date.now();}\n   catch(e){warn.push(`加權指數成交金額（${ym}）下載失敗：${e.message}，量價因子在這段期間會標示無資料`);}}\n  if(progress)progress(++k,ms.length);}));\n const keep=E.addDays(today,-3000);for(const d of Object.keys(c.d))if(d<keep)delete c.d[d];for(const d of Object.keys(c.x))if(d<keep)delete c.x[d];for(const d of Object.keys(c.k))if(d<keep)delete c.k[d];\n if(!lsSet(SA_KEY,c))warn.push(\"瀏覽器無法儲存成交金額資料，下次會重新下載。\");\n return {map:c.d,idx:c.x,ohlc:c.k,warnings:warn,count:Object.keys(c.d).length};\n}\n\n/* ---------- 我的部位：本地保存（只有使用者按「確認」才會改動） ---------- */\nconst PS_KEY=\"taifex_positions\";let PSTORE=null,PMODE=null;\nfunction psStatus(t,bad){const x=$(\"pstatus\");x.textContent=t;x.className=\"note\"+(bad?\" err bad\":\"\");}\nfunction psLoad(){\n let st=null,old=null,raw=null;\n try{raw=localStorage.getItem(PS_KEY);}catch(e){PSTORE=Positions.empty();psStatus(\"無法讀取瀏覽器儲存（可能是私密瀏覽或權限限制）：\"+e.message+\"。持倉不會被保存。\",true);return;}\n try{st=raw?JSON.parse(raw):null;}catch(e){PSTORE=Positions.empty();psStatus(\"保存的持倉資料已損毀，無法讀取。請用「匯入還原」恢復備份；在你確認前不會覆蓋原資料。\",true);PSTORE.corrupt=true;return;}\n try{old=JSON.parse(localStorage.getItem(\"taifex_pos\")||\"null\");}catch(e){}\n const m=Positions.migrate(st,old,{product:S?S.product:\"TMF\"});PSTORE=m.store;\n const err=Positions.validateStore(PSTORE);if(err.length)psStatus(\"保存的持倉有欄位需要確認：\"+err.join(\"；\"),true);\n else psStatus(PSTORE.updatedAt?`已讀取這個瀏覽器保存的持倉（最後修改 ${new Date(PSTORE.updatedAt).toLocaleString(\"zh-TW\")}）`:\"這個瀏覽器還沒有保存任何持倉。\",false);\n if(m.migrated&&old){if(psSave(PSTORE,\"已把舊版的持倉轉入新格式，請確認欄位\"))try{localStorage.removeItem(\"taifex_pos\");}catch(e){}}\n}\n/* ---------- Discord 推播：把「已保存停損」與設定同步到 Worker（金鑰只存在這個瀏覽器） ---------- */\nvar AL_KEY=\"taifex_alert_key\",AL_OPT=\"taifex_alert_opts\";   // var／function：頁面前段的初始化也能使用\nfunction alKey(){try{return localStorage.getItem(\"taifex_alert_key\")||\"\";}catch(e){return \"\";}}\nfunction alOpts(){let o={stop:true,summary:true,signal:true,scoreEvt:true,move:true,moveWin:5,movePct:0.5};try{o={...o,...JSON.parse(localStorage.getItem(\"taifex_alert_opts\")||\"{}\")};}catch(e){}return o;}\nfunction alPos(){const p=curPos();if(!p)return null;const st=p.stop||{},cur=st.current!=null?st.current:st.initial;\n return {side:p.side,avg:p.avg,lots:p.lots,date:p.openedAtKnown===false?null:String(p.openedAt).slice(0,10),stop:cur??null,since:cur!=null?(st.currentSince||null):null,entryRule:p.entryRule||null,entryScore:p.entryScore??null,contract:p.contract||null};}\nasync function alCall(path,body){const k=alKey();if(!k)throw new Error(\"尚未填推播金鑰\");\n const r=await fetch(path,{method:body?\"POST\":\"GET\",headers:{\"x-alert-key\":k,\"content-type\":\"application/json\"},body:body?JSON.stringify(body):undefined});const j=await r.json().catch(()=>({}));if(!r.ok){const e=new Error(j.error||(\"HTTP \"+r.status));e.status=r.status;e.body=j;throw e;}return j;}\nasync function alSync(silent){if(!alKey())return;try{const r=await alCall(\"/api/alerts/config\",{position:alPos(),opts:alOpts(),settings:S});\n  $(\"al_msg\").textContent=`已同步（${new Date().toLocaleTimeString(\"zh-TW\")}）：${r.position?`${r.position.side===\"long\"?\"多單\":\"空單\"}，停損 ${r.position.stop??\"未設定\"}`:\"目前空手\"}`;}\n catch(e){$(\"al_msg\").textContent=\"推播同步失敗：\"+e.message;if(!silent)$(\"al_msg\").className=\"note err bad\";}}\n/* ---------- 多裝置同步：參數設定、持倉、推播選項存在自己的 Cloudflare KV（用同一把同步／推播金鑰） ----------\n * 每次存檔都帶「這台上次同步的版本號」上傳；雲端已被別台更新時不覆蓋，改由使用者選擇用哪一份（套用前會先備份這台的資料）。 */\nconst SY_META=\"taifex_sync_meta\";let SYT=null,SYLAST=0,SYCLOUD=null;\nfunction syMeta(){try{return JSON.parse(localStorage.getItem(SY_META)||\"{}\");}catch(e){return {};}}\nfunction sySetMeta(m){try{localStorage.setItem(SY_META,JSON.stringify(m));}catch(e){}}\nfunction syDevice(){try{let d=localStorage.getItem(\"taifex_device\");if(!d){d=((navigator.userAgent.match(/iPhone|iPad|Android|Macintosh|Windows/)||[\"裝置\"])[0]).replace(\"Macintosh\",\"Mac\")+\"-\"+Math.random().toString(36).slice(2,6);localStorage.setItem(\"taifex_device\",d);}return d;}catch(e){return \"裝置\";}}\nfunction syLocalData(){return {settings:lsGet(\"taifex_settings\")||null,positions:PSTORE&&!PSTORE.corrupt?PSTORE:null,alertOpts:alOpts()};}\nfunction syMsg(t,bad){const e=$(\"sy_msg\");if(e){e.textContent=t;e.className=\"note\"+(bad?\" err bad\":\"\");}}\nfunction syBar(html){const b=$(\"syncbar\");if(!b)return;b.innerHTML=\"\";if(!html){b.classList.add(\"hide\");return;}b.classList.remove(\"hide\");b.append(...html);}\n/** 本機有變更：標記未同步，1.5 秒後上傳（連續存檔只傳一次） */\nfunction syLocalChanged(){if(!alKey())return;const m=syMeta();m.dirty=true;sySetMeta(m);clearTimeout(SYT);SYT=setTimeout(()=>syPush(),1500);}\nasync function syPush(force){\n if(!alKey())return;const m=syMeta(),d=syLocalData();if(!d.settings&&!d.positions)return;\n try{const r=await alCall(\"/api/alerts/sync\",{baseRev:force!=null?force:(m.rev||0),data:d,device:syDevice()});sySetMeta({rev:r.rev,at:r.updatedAt,dirty:false});syBar(null);\n  syMsg(`已同步到雲端（第 ${r.rev} 版，${new Date(r.updatedAt).toLocaleString(\"zh-TW\")}）`);}\n catch(e){if(e.status===409){syConflict();return;}syMsg(\"同步失敗：\"+e.message+\"（變更仍保存在這台，下次開啟時會再試）\",true);}\n}\nfunction syApply(r){   // 套用雲端版本：先備份這台的資料，再寫入並重新載入頁面\n try{localStorage.setItem(\"taifex_sync_backup\",JSON.stringify({at:new Date().toISOString(),data:syLocalData()}));\n  const d=r.data||{};if(d.settings)localStorage.setItem(\"taifex_settings\",JSON.stringify(d.settings));if(d.positions)localStorage.setItem(PS_KEY,JSON.stringify(d.positions));if(d.alertOpts)localStorage.setItem(AL_OPT,JSON.stringify(d.alertOpts));\n  sySetMeta({rev:r.rev,at:r.updatedAt,dirty:false});location.reload();}catch(e){syMsg(\"套用雲端資料失敗：\"+e.message,true);}\n}\nasync function syConflict(){\n let r;try{r=await alCall(\"/api/alerts/sync\");}catch(e){syMsg(\"讀取雲端資料失敗：\"+e.message,true);return;}SYCLOUD=r;\n const np=((r.data||{}).positions||{}).positions,lp=(PSTORE&&PSTORE.positions)||[];\n syBar([el(\"b\",{text:\"⚠ 雲端資料和這台不同\"}),el(\"p\",{class:\"note\",text:`雲端第 ${r.rev} 版（${r.device||\"其他裝置\"}，${r.updatedAt?new Date(r.updatedAt).toLocaleString(\"zh-TW\"):\"—\"}）：持倉 ${np?np.length:0} 筆；這台：持倉 ${lp.length} 筆${syMeta().dirty?\"，有尚未上傳的變更\":\"\"}。請選擇要保留哪一份，不會自動合併。`}),\n  el(\"div\",{class:\"btns\"},Object.assign(el(\"button\",{class:\"btn2\",text:\"使用雲端版本\"}),{onclick:()=>syApply(SYCLOUD)}),Object.assign(el(\"button\",{class:\"btn2\",text:\"用這台覆蓋雲端\"}),{onclick:()=>syPush(SYCLOUD.rev)}),Object.assign(el(\"button\",{class:\"btn2\",text:\"稍後再說\"}),{onclick:()=>syBar(null)})),\n  el(\"p\",{class:\"note\",text:\"選「使用雲端版本」時，這台原本的資料會先備份（可在「同步」區塊還原）。\"})]);\n}\n/** 開啟或回到 App 時：雲端比較新就套用（這台沒有未上傳的變更時）；兩邊都有變更就請使用者選 */\nasync function syPull(){\n if(!alKey())return;SYLAST=Date.now();let r;try{r=await alCall(\"/api/alerts/sync\");}catch(e){syMsg(\"無法讀取雲端資料：\"+e.message,true);return;}\n const m=syMeta();\n if(!r.rev){if(!m.rev)await syPush(0);return;}\n if(r.rev===m.rev){if(m.dirty)await syPush();else syMsg(`已是最新（雲端第 ${r.rev} 版）`);return;}\n const local=(PSTORE&&PSTORE.positions&&PSTORE.positions.length)||lsGet(\"taifex_settings\");\n if(m.dirty||(!m.rev&&local)){syConflict();return;}\n syApply(r);\n}\nfunction syRestore(){try{const b=JSON.parse(localStorage.getItem(\"taifex_sync_backup\")||\"null\");if(!b){syMsg(\"沒有備份可以還原\",true);return;}\n const d=b.data||{};if(d.settings)localStorage.setItem(\"taifex_settings\",JSON.stringify(d.settings));if(d.positions)localStorage.setItem(PS_KEY,JSON.stringify(d.positions));if(d.alertOpts)localStorage.setItem(AL_OPT,JSON.stringify(d.alertOpts));\n const m=syMeta();m.dirty=true;sySetMeta(m);location.reload();}catch(e){syMsg(\"還原失敗：\"+e.message,true);}}\nconst PS_PREV=\"taifex_pos_prev\";   // 上一步的完整快照（只保留一步），供「復原上一步」\nfunction psSave(st,msg,undoLabel){\n if(PSTORE&&PSTORE.corrupt&&!st.fromImport){psStatus(\"原本的持倉資料已損毀：請先用「匯入還原」，或確認要清除後再操作。\",true);return false;}\n try{const prevTxt=undoLabel&&PSTORE?JSON.stringify({label:undoLabel,at:new Date().toISOString(),store:PSTORE}):null;\n  const txt=JSON.stringify(st);localStorage.setItem(PS_KEY,txt);if(localStorage.getItem(PS_KEY)!==txt)throw new Error(\"寫入後讀回的內容不一致\");\n  if(prevTxt)try{localStorage.setItem(PS_PREV,prevTxt);}catch(e){}else if(undoLabel===false)try{localStorage.removeItem(PS_PREV);}catch(e){}\n  delete st.fromImport;PSTORE=st;psStatus(`${msg||\"已儲存\"}：保存在這個瀏覽器（${new Date().toLocaleString(\"zh-TW\")}）`,false);try{psRender();}catch(e){}alSync(true);syLocalChanged();return true;}\n catch(e){psStatus(\"儲存失敗，這次的變更沒有保存：\"+e.message,true);return false;}\n}\nconst curPos=()=>PSTORE&&PSTORE.positions[0]||null;\nconst nowLocal=()=>{const d=new Date(Date.now()+8*3600e3);return d.toISOString().slice(0,16);};\nconst toISO=v=>v?v+\":00+08:00\":null;\nfunction psField(lbl,id,type,val,extra){return el(\"div\",{},el(\"label\",{for:id,text:lbl}),Object.assign(el(type===\"select\"?\"select\":\"input\",{id,...(type!==\"select\"?{type}:{}),...(extra||{})}),type===\"select\"?{}:{value:val??\"\"}));}\nfunction psRender(){\n const p=curPos(),sum=$(\"psum\"),bt=$(\"pbtns\");sum.innerHTML=\"\";bt.innerHTML=\"\";\n if(!p)sum.append(el(\"p\",{text:\"目前沒有保存的持倉（視為空手）。\"}));\n else{const t=el(\"table\",{class:\"zt\"}),st=p.stop||{};\n  kv(t,\"商品／合約\",`${({TXF:\"大台\",MXF:\"小台\",TMF:\"微台\"})[p.product]||p.product}　${p.contract||\"未填合約\"}`);\n  kv(t,\"方向／口數\",`${p.side===\"long\"?\"多單\":\"空單\"} ${p.lots} 口`,p.side===\"long\"?\"up\":\"dn\");\n  kv(t,\"成交均價\",fmt(p.avg));kv(t,\"進場時間\",p.openedAtKnown===false?\"未知（舊版資料，請修改補上）\":new Date(p.openedAt).toLocaleString(\"zh-TW\"));\n  kv(t,\"進場依據\",p.entryRule===\"cross\"?`評分負轉正（進場評分 ${fmt(p.entryScore,1)}）`:p.entryRule===\"score\"?\"評分達標\":p.entryRule===\"manual\"?\"自行判斷\":\"未填（用一般出場規則）\");\n  kv(t,\"初始停損\",st.initial==null?\"未設定\":fmt(st.initial)+(st.method===\"atr\"?`（ATR ${fmt(st.atr,1)} × ${st.atrMult}）`:st.method===\"manual\"?\"（手動）\":\"\"));\n  kv(t,\"目前停損（已保存）\",st.current==null?\"未設定\":fmt(st.current));\n  if(st.current!=null)kv(t,\"停損生效時間\",st.currentSince?new Date(st.currentSince).toLocaleString(\"zh-TW\"):\"未記錄：歷史觸發無法確認（按「修改」補填）\",st.currentSince?\"\":\"warn\");\n  {const lg=Positions.stopLog(p);if(lg.length>1)kv(t,\"停損異動\",lg.slice(-5).map(x=>`${fmt(x.price)}：${new Date(x.since).toLocaleString(\"zh-TW\",{month:\"numeric\",day:\"numeric\",hour:\"2-digit\",minute:\"2-digit\"})}～${x.until?new Date(x.until).toLocaleString(\"zh-TW\",{month:\"numeric\",day:\"numeric\",hour:\"2-digit\",minute:\"2-digit\"}):\"現在\"}`).join(\"；\"));}\n  kv(t,\"最後修改\",new Date(p.updatedAt).toLocaleString(\"zh-TW\")+(p.paramsVersion?`（建立時參數 ${pvS(p.paramsVersion)}）`:\"\"));\n  if(p.needsReview)kv(t,\"需要確認\",p.needsReview,\"warn\");if(p.stopReview)kv(t,\"停損\",p.stopReview,\"warn\");\n  if(R&&R.plan&&R.plan.stopAdjust)kv(t,\"停損調整建議\",`${fmt(R.plan.stopAdjust.price)}（${R.plan.stopAdjust.why}）`,\"warn\");\n  sum.append(t);}\n const B=(txt,mode,cl)=>{const b=el(\"button\",{class:\"btn2\"+(cl?\" \"+cl:\"\"),text:txt});b.onclick=()=>psForm(mode);bt.append(b);return b;};\n if(!p)B(\"新增持倉（已成交）\",\"new\");else{B(\"修改\",\"edit\");B(\"加碼\",\"add\");B(\"減碼\",\"reduce\");if(R&&R.position&&R.position.stop&&R.position.stop.suggestedTrail!=null)B(\"採用建議停損\",\"trail\");\n  const sp=el(\"span\",{style:\"flex:1\"});bt.append(sp);B(\"平倉\",\"close\",\"btnd\");}\n {const more=el(\"details\",{style:\"width:100%\"},el(\"summary\",{text:\"備份與還原\"}));const mb=el(\"div\",{class:\"btns\"});for(const [t2,m2] of [[\"匯出備份\",\"export\"],[\"匯入還原\",\"import\"]]){const b=el(\"button\",{class:\"btn2\",text:t2});b.onclick=()=>psForm(m2);mb.append(b);}more.append(mb);bt.append(more);}\n // 復原上一步：每次確認的操作前都會留一份快照（只保留最近一步）\n {let pv=null;try{pv=JSON.parse(localStorage.getItem(PS_PREV)||\"null\");}catch(e){}const old=document.getElementById(\"pundo\");if(old)old.remove();\n  if(pv&&pv.store){const u=el(\"div\",{class:\"pundo\",id:\"pundo\"},el(\"span\",{text:`上一步：${pv.label}（${new Date(pv.at).toLocaleString(\"zh-TW\")}）`}));const b=el(\"button\",{class:\"btn2\",text:\"復原上一步\"});b.onclick=()=>psForm(\"undoPrev\");u.append(b);bt.before(u);}}\n const hl=$(\"phl\");hl.innerHTML=\"\";const H0=(PSTORE&&PSTORE.history)||[];\n if(!H0.length)hl.append(el(\"p\",{class:\"note\",text:\"還沒有紀錄。\"}));\n else{const t=el(\"table\",{class:\"num\"}),h=t.insertRow();for(const x of [\"時間\",\"類型\",\"商品\",\"口數\",\"均價\",\"成交價\",\"損益（點）\",\"損益（元，未扣費稅）\"])h.append(el(\"th\",{text:x}));\n  h.append(el(\"th\",{text:\"操作\"}));\n  for(const r of H0.slice().reverse()){const row=t.insertRow();for(const [v,c] of [[new Date(r.time).toLocaleString(\"zh-TW\")],[r.type],[r.product+\" \"+(r.contract||\"\")],[r.lots],[fmt(r.entryAvg)],[fmt(r.exitPrice)],[sgn(r.pnlPts)+fmt(r.pnlPts),cls(r.pnlPts)],[sgn(r.pnlNT)+fmt(r.pnlNT),cls(r.pnlNT)]]){const td=row.insertCell();td.textContent=v;if(c)td.className=c;}\n   const td=row.insertCell();td.style.whiteSpace=\"nowrap\";const k=H0.indexOf(r),canUndo=!H0.slice(k+1).some(x=>x.posId===r.posId);\n   if(canUndo){const b=el(\"button\",{class:\"btn2\",text:\"復原\",style:\"min-height:32px;padding:0 10px;font-size:13px\"});b.onclick=()=>psForm(\"undoRec\",r.id);td.append(b);}\n   const d=el(\"button\",{class:\"btn2 btnd\",text:\"刪除\",style:\"min-height:32px;padding:0 10px;font-size:13px;margin-left:4px\"});d.onclick=()=>psForm(\"delRec\",r.id);td.append(d);}\n  hl.append(el(\"div\",{class:\"scroll\"},t));}\n}\nfunction psForm(mode,arg){\n const f=$(\"pform\"),p=curPos();f.innerHTML=\"\";PMODE=mode;if(PMODE===null)return;f.scrollIntoView({behavior:\"smooth\",block:\"nearest\"});\n const row=(...k)=>{const r=el(\"div\",{class:\"row\"});k.forEach(x=>r.append(x));f.append(r);};\n const msg=el(\"p\",{class:\"note\"}),ok=el(\"button\",{class:\"btn\",text:\"確認\"}),cancel=el(\"button\",{class:\"btn2\",text:\"取消\"});cancel.onclick=()=>{f.innerHTML=\"\";};\n const atrNow=R&&R.indicators&&R.indicators.atr,lastC=H&&H.bars&&H.bars.length?H.bars[H.bars.length-1].contract:\"\";\n if(mode===\"new\"||mode===\"edit\"){\n  const v=p||{product:S.product,contract:lastC,side:\"long\",lots:1,avg:R?R.price:\"\",openedAt:null,stop:{method:SS0().stopATR>0?\"atr\":\"none\",atr:atrNow?Math.round(atrNow*10)/10:\"\",atrMult:SS0().stopATR}};\n  const sel=(id,opts,val)=>{const s2=psField(id===\"f_prod\"?\"商品\":id===\"f_side\"?\"方向\":id===\"f_rule\"?\"進場依據\":\"停損方式\",id,\"select\");const se=s2.querySelector(\"select\");for(const [k,t] of opts)se.append(el(\"option\",{value:k,text:t}));se.value=val;return s2;};\n  row(sel(\"f_prod\",[[\"TMF\",\"微台（10 元/點）\"],[\"MXF\",\"小台（50 元/點）\"],[\"TXF\",\"大台（200 元/點）\"]],v.product),psField(\"合約月份（例 202612）\",\"f_con\",\"text\",v.contract,{inputmode:\"numeric\",maxlength:\"6\"}),sel(\"f_side\",[[\"long\",\"多單\"],[\"short\",\"空單\"]],v.side));\n  row(psField(\"口數\",\"f_lots\",\"number\",v.lots,{inputmode:\"numeric\",min:\"1\"}),psField(\"成交均價\",\"f_avg\",\"number\",v.avg,{inputmode:\"decimal\",step:\"any\"}),psField(\"進場時間（台北）\",\"f_time\",\"datetime-local\",v.openedAt&&v.openedAtKnown!==false?new Date(Date.parse(v.openedAt)+8*3600e3).toISOString().slice(0,16):nowLocal()));\n  row(sel(\"f_sm\",[[\"atr\",\"ATR 停損（成交價 − 倍數 × ATR）\"],[\"manual\",\"手動輸入\"],[\"none\",\"不設停損\"]],(v.stop||{}).method||\"none\"),psField(\"採用的 ATR（進場時）\",\"f_atr\",\"number\",(v.stop||{}).atr,{inputmode:\"decimal\",step:\"any\"}),psField(\"ATR 倍數\",\"f_mult\",\"number\",(v.stop||{}).atrMult,{inputmode:\"decimal\",step:\"any\"}));\n  const adv=R&&R.advice,g0=R&&R.scoreStrategy,defRule=p?(p.entryRule||\"manual\"):adv&&adv.action===\"long\"?(adv.rule===\"cross\"?\"cross\":\"score\"):\"manual\";\n  row(sel(\"f_rule\",[[\"score\",\"評分達標（≥ 進場門檻）\"],[\"cross\",\"評分負轉正\"],[\"manual\",\"自行判斷\"]],defRule),psField(\"進場依據的評分（負轉正必填）\",\"f_esc\",\"number\",p?p.entryScore:(g0&&defRule===\"cross\"?g0.decisionScore:\"\"),{inputmode:\"decimal\",step:\"any\"}));\n  {const ib=el(\"button\",{class:\"btn2\",type:\"button\",text:\"依進場時間自動判斷進場依據\"}),io=el(\"p\",{class:\"note\"});\n   ib.onclick=()=>{const r=entryInfer(toISO($(\"f_time\").value),nz($(\"f_avg\").value),$(\"f_side\").value);io.textContent=r.text;io.className=\"note\"+(r.ok?\"\":\" warn\");\n    if(r.ok){$(\"f_rule\").value=r.rule;$(\"f_esc\").value=r.score==null?\"\":String(r.score);}};\n   f.append(el(\"div\",{class:\"btns\"},ib),io);}\n  f.append(el(\"p\",{class:\"note\",text:\"進場依據影響出場建議：選「評分負轉正」時，評分回到出場門檻以前，用「進場評分 − 容忍」當出場線；其他選項用一般出場門檻。\"}));\n  row(psField(\"初始停損（手動或自動計算）\",\"f_init\",\"number\",(v.stop||{}).initial,{inputmode:\"decimal\",step:\"any\"}),...(mode===\"edit\"?[psField(\"目前停損\",\"f_cur\",\"number\",(v.stop||{}).current,{inputmode:\"decimal\",step:\"any\"}),psField(\"目前停損生效時間（台北；改了停損價格又沒填時以現在計）\",\"f_since\",\"datetime-local\",(v.stop||{}).currentSince?new Date(Date.parse(v.stop.currentSince)+8*3600e3).toISOString().slice(0,16):\"\")]:[]));\n  f.append(el(\"p\",{class:\"note\",text:`ATR 預設帶入目前畫面的 ATR（${atrNow?fmt(atrNow,1):\"—\"}）；請改成你進場當時採用的數值。選 ATR 停損時，初始停損空白會自動計算為：成交價 − 倍數 × ATR（空單為加）。`}));\n  ok.textContent=mode===\"new\"?\"確認：我已實際成交，建立持倉\":\"確認修改\";\n  ok.onclick=()=>{const g=id=>$(id).value,n=id=>nz($(id).value),side=g(\"f_side\"),sm=g(\"f_sm\"),avg=n(\"f_avg\"),atr=n(\"f_atr\"),mult=n(\"f_mult\");\n   let init=n(\"f_init\");if(init==null&&sm===\"atr\"&&avg!=null&&atr!=null&&mult!=null)init=Math.round((side===\"long\"?avg-mult*atr:avg+mult*atr)*100)/100;\n   const stop={method:sm,initial:sm===\"none\"?null:init,atr:sm===\"atr\"?atr:null,atrMult:sm===\"atr\"?mult:null,atrSource:sm===\"atr\"?\"使用者確認\":null};\n   const rule=g(\"f_rule\"),esc=n(\"f_esc\");if(rule===\"cross\"&&esc==null){msg.textContent=\"沒有保存：進場依據選「評分負轉正」時，請填入進場依據的評分\";msg.className=\"note err bad\";return;}\n   const data={product:g(\"f_prod\"),contract:g(\"f_con\").trim()||null,side,lots:Math.round(n(\"f_lots\")||0),avg,openedAt:toISO(g(\"f_time\")),entryRule:rule,entryScore:esc};\n   let r;if(mode===\"new\")r=Positions.open(PSTORE,{...data,stop},{paramsVersion:R&&R.meta.paramsVersion,strategyVersion:R&&R.meta.strategyVersion});\n   else{const cur=n(\"f_cur\"),newCur=sm===\"none\"?null:(cur??init),sv=g(\"f_since\"),old=p.stop||{},oldSv=old.currentSince?new Date(Date.parse(old.currentSince)+8*3600e3).toISOString().slice(0,16):\"\";\n    // 停損價格改了而生效時間沒動 → 以現在為生效時間；有填新的生效時間 → 用填的值\n    const since=sv&&(sv!==oldSv||newCur===old.current)?toISO(sv):null;\n    r=Positions.edit(PSTORE,p.id,{...data,openedAtKnown:true,stop:{...stop,current:newCur,...(since?{currentSince:since}:{})}});}\n   if(r.error){msg.textContent=\"沒有保存：\"+r.error.join(\"；\");msg.className=\"note err bad\";return;}\n   if(psSave(r.store,mode===\"new\"?\"已建立持倉\":\"已修改持倉\",mode===\"new\"?\"建立持倉\":\"修改持倉\")){f.innerHTML=\"\";rerun();}};\n }else if(mode===\"add\"||mode===\"reduce\"||mode===\"close\"){\n  row(psField(mode===\"add\"?\"加碼口數\":\"減少口數\",\"f_q\",\"number\",mode===\"close\"?p.lots:1,{inputmode:\"numeric\",min:\"1\",...(mode===\"close\"?{readonly:\"readonly\"}:{})}),psField(\"成交價\",\"f_px\",\"number\",R?R.price:\"\",{inputmode:\"decimal\",step:\"any\"}),psField(\"成交時間（台北）\",\"f_t\",\"datetime-local\",nowLocal()));\n  if(mode===\"add\"){f.append(el(\"p\",{class:\"note\",text:\"加碼後均價依口數加權重算；停損不會自動調整，也絕不放寬。\"}));\n   // 加碼風險預覽（與回測共用 Backtest.addOnCheck）：只提醒，不會阻止你記錄已經成交的加碼\n   const pv=el(\"p\",{class:\"note\"});f.append(pv);const upd=()=>{const q=Math.round(nz($(\"f_q\").value)||0),px=nz($(\"f_px\").value);pv.textContent=\"\";if(!q||px==null||p.side!==\"long\")return;\n    const c=Backtest.addOnCheck({lots:p.lots,avg:p.avg,stop:(p.stop||{}).current??(p.stop||{}).initial,addLots:q,px,mult:Positions.PRODUCTS[p.product],slip:(S.costs||{}).slipPts,commission:(S.costs||{}).commission,taxRate:(S.costs||{}).taxRate,maxLossNT:S.risk&&S.risk.maxLossNT,mark:R&&R.price!=null?R.price:px});\n    pv.className=\"note\"+(c.ok?\"\":\" warn\");pv.textContent=c.totalLots?`加碼後 ${c.totalLots} 口、均價 ${fmt(c.newAvg)}、停損 ${c.stop==null?\"未設定\":fmt(c.stop)}；停損出場淨損益 ${c.costRiskNT==null?\"—\":sgn(c.costRiskNT)+fmt(c.costRiskNT)+\" 元\"}、權益回吐 ${c.giveBackNT==null?\"—\":fmt(c.giveBackNT)+\" 元\"}。${c.ok?\"\":\"不符合加碼規則：\"+c.fails.join(\"；\")+\"（若已實際成交仍可記錄）\"}${c.notes.length?c.notes.join(\"；\"):\"\"}`:c.fails.join(\"；\");\n    ok.textContent=c.ok?\"確認：我已實際加碼成交\":\"仍要記錄：我已實際加碼成交\";};[\"f_q\",\"f_px\"].forEach(id=>$(id).addEventListener(\"input\",upd));setTimeout(upd);}\n  ok.textContent=mode===\"add\"?\"確認：我已實際加碼成交\":mode===\"close\"?\"確認：我已實際平倉\":\"確認：我已實際減碼成交\";if(mode===\"close\")ok.className=\"btn btnd\";\n  // 減碼／平倉：即時顯示這次會實現的損益，避免按錯\n  if(mode!==\"add\"){const pv=el(\"p\",{class:\"note\"});f.append(pv);const upd=()=>{const q=Math.round(nz($(\"f_q\").value)||0),px=nz($(\"f_px\").value);if(!q||px==null){pv.textContent=\"\";return;}const pts=(px-p.avg)*(p.side===\"long\"?1:-1),nt=Math.round(pts*Positions.PRODUCTS[p.product]*q);\n   pv.innerHTML=\"\";pv.append(`${mode===\"close\"?\"平倉\":\"減碼\"} ${q} 口 @ ${fmt(px)}：實現 `,el(\"b\",{class:cls(pts),text:`${sgn(pts)}${fmt(pts)} 點（${sgn(nt)}${fmt(nt)} 元，未扣費稅）`}),mode===\"close\"?\"；平倉後這筆持倉會移到紀錄，按錯可以在紀錄裡「復原」。\":\"\");\n   ok.textContent=mode===\"close\"?`確認：我已實際平倉 ${q} 口 @ ${fmt(px)}`:`確認：我已實際減碼 ${q} 口 @ ${fmt(px)}`;};[\"f_q\",\"f_px\"].forEach(id=>$(id).addEventListener(\"input\",upd));setTimeout(upd);}\n  ok.onclick=()=>{const q=Math.round(nz($(\"f_q\").value)||0),px=nz($(\"f_px\").value),t=toISO($(\"f_t\").value);\n   const r=mode===\"add\"?Positions.add(PSTORE,p.id,q,px,t):Positions.reduce(PSTORE,p.id,q,px,t);\n   if(r.error){msg.textContent=\"沒有保存：\"+r.error.join(\"；\");msg.className=\"note err bad\";return;}\n   if(psSave(r.store,mode===\"add\"?\"已加碼\":r.closed?\"已平倉，紀錄已保存\":\"已減碼，紀錄已保存\",mode===\"add\"?`加碼 ${q} 口 @ ${fmt(px)}`:`${r.closed?\"平倉\":\"減碼\"} ${q} 口 @ ${fmt(px)}`)){f.innerHTML=\"\";rerun();}};\n }else if(mode===\"trail\"){\n  const sg=R.position.stop.suggestedTrail;f.append(el(\"p\",{text:`把目前停損從 ${fmt(p.stop.current)} 改成 ${fmt(sg)}？新停損從現在起生效，不會回頭檢查之前的價格。`}));ok.textContent=\"確認採用\";\n  ok.onclick=()=>{const r=Positions.edit(PSTORE,p.id,{stop:{current:sg}});if(r.error){msg.textContent=r.error.join(\"；\");return;}if(psSave(r.store,\"已更新停損\",`停損改為 ${fmt(sg)}`)){f.innerHTML=\"\";rerun();}};\n }else if(mode===\"export\"){\n  const txt=Positions.exportJSON(PSTORE),ta=el(\"textarea\",{readonly:\"readonly\",style:\"height:120px\"});ta.value=txt;f.append(el(\"p\",{class:\"note\",text:\"複製下面的文字保存到其他地方，或按下載。換裝置時在新裝置按「匯入還原」貼上。\"}),ta);\n  ok.textContent=\"下載備份檔\";ok.onclick=()=>download(\"taifex-positions.json\",txt,\"application/json\");\n }else if(mode===\"import\"){\n  const ta=el(\"textarea\",{placeholder:\"把備份的 JSON 貼在這裡\",style:\"height:120px\"});f.append(el(\"p\",{class:\"note warn\",text:\"匯入會取代這個瀏覽器目前保存的持倉與紀錄。\"}),ta);\n  ok.textContent=\"確認：用備份取代目前資料\";\n  ok.onclick=()=>{const r=Positions.importJSON(ta.value);if(r.error){msg.textContent=\"無法匯入：\"+r.error.join(\"；\");msg.className=\"note err bad\";return;}\n   r.store.fromImport=true;if(psSave(r.store,\"已匯入備份\",\"匯入備份\")){f.innerHTML=\"\";rerun();}};\n }else if(mode===\"undoPrev\"){\n  let pv=null;try{pv=JSON.parse(localStorage.getItem(PS_PREV)||\"null\");}catch(e){}if(!pv){f.innerHTML=\"\";return;}\n  f.append(el(\"p\",{text:`把持倉與紀錄回到「${pv.label}」之前的狀態（${new Date(pv.at).toLocaleString(\"zh-TW\")}）？只能復原這一步。`}));ok.textContent=\"確認復原\";\n  ok.onclick=()=>{if(psSave(pv.store,\"已復原上一步\",false)){f.innerHTML=\"\";rerun();}};\n }else if(mode===\"undoRec\"||mode===\"delRec\"){\n  const rec=(PSTORE.history||[]).find(x=>x.id===arg);if(!rec){f.innerHTML=\"\";return;}\n  const desc=`${new Date(rec.time).toLocaleString(\"zh-TW\")} ${rec.type} ${rec.lots} 口 @ ${fmt(rec.exitPrice)}（${sgn(rec.pnlPts)}${fmt(rec.pnlPts)} 點）`;\n  if(mode===\"undoRec\"){f.append(el(\"p\",{text:rec.type===\"平倉\"?`復原這筆平倉：重新建立持倉（${rec.side===\"long\"?\"多單\":\"空單\"} ${rec.lots} 口，均價 ${fmt(rec.entryAvg)}），並刪除這筆紀錄？`:`復原這筆減碼：把 ${rec.lots} 口加回持倉，並刪除這筆紀錄？`}),el(\"p\",{class:\"note\",text:desc+(rec.before?\"\":\"。這是舊版紀錄，沒有保存進場依據，復原後請按「修改」確認進場依據與停損。\")}));ok.textContent=\"確認復原\";}\n  else{f.append(el(\"p\",{text:\"只刪除這筆紀錄，不會改動目前的持倉。確定刪除？\"}),el(\"p\",{class:\"note\",text:desc}));ok.textContent=\"確認刪除\";ok.className=\"btn btnd\";}\n  ok.onclick=()=>{const r=mode===\"undoRec\"?Positions.undoRecord(PSTORE,arg):Positions.deleteRecord(PSTORE,arg);\n   if(r.error){msg.textContent=\"沒有變更：\"+r.error.join(\"；\");msg.className=\"note err bad\";return;}\n   if(psSave(r.store,mode===\"undoRec\"?\"已復原，紀錄已刪除\":\"已刪除紀錄\",mode===\"undoRec\"?`復原${rec.type}紀錄`:`刪除${rec.type}紀錄`)){f.innerHTML=\"\";rerun();}};\n }\n const bb=el(\"div\",{class:\"btns\"});bb.append(ok,cancel);f.append(bb,msg);\n}\nconst SS0=()=>(S&&S.scoreStrategy)||{stopATR:2};\n\n/* ---------- 分析 ---------- */\nfunction inputs(){\n if(!PSTORE)psLoad();\n const position=Positions.toEngine(curPos());\n return {position,\n  overrides:{entry:nz($(\"rentry\").value),stop:nz($(\"rstop\").value),target:nz($(\"rtgt\").value)}};\n}\nfunction run(){\n if(!H||!S)return;\n const inp=inputs();\n if(H.raw){const cont=E.buildContinuous(H.raw,S.kline);H.bars=cont.bars;H.rollovers=cont.rollovers;H.mode=cont.mode;H.nightMerged=cont.nightMerged;}\n if(H.bars)E.attachSpotAmount(H.bars,S.volume.source===\"spot\"&&SA?SA.map:null);\n const quotes=E.quotesMap(Q);\n const lx=(()=>{const h=((PSTORE&&PSTORE.history)||[]).filter(x=>x.type===\"平倉\"&&x.side===\"long\"&&x.pnlPts<0).slice(-1)[0];return h?{date:String(h.time).slice(0,10),level:h.exitPrice}:null;})();\n R=E.analyze({bars:H.bars,rollovers:H.rollovers,source:H.source,ohlc:H.ohlc,historyComplete:H.complete,quote:Q&&Q.quote,quotes,session:Q?Q.session:null,now:Date.now(),settings:S,future:FUT,position:inp.position,overrides:inp.overrides,lastExit:lx});\n render();\n}\nconst debounce=(f,ms)=>{let t;return()=>{clearTimeout(t);t=setTimeout(f,ms);};};\nconst rerun=debounce(run,150);\n[\"rdir\",\"rentry\",\"rstop\",\"rtgt\",\"rlots\"].forEach(id=>$(id).addEventListener(\"input\",rerun));\n\nfunction render(){\n $(\"errs\").innerHTML=\"\";MSGS=[];\n for(const e of (Q&&Q.errors)||[])msg(e);\n for(const e of (H&&H.warnings)||[])msg(e);\n if(!R)return;\n if(R.error){msg(R.error,true);return;}\n for(const w of R.warnings)msg(w);\n psRender();renderQuote();renderAdvice();renderV4();renderScore();renderHist();renderStrategies();renderLevels();renderZones();renderDed();renderInd();renderRR();if(!$(\"v4\").classList.contains(\"hide\"))taRender();\n}\n/* ---------- v4.0：總覽、交易規劃、市場狀態 ---------- */\nconst V3MAP={long:\"買進\",hold:\"持有\",watch:\"持有（留意）\",exit:\"出場\",stale:\"觀望\",wait:\"觀望\"};\nconst SIGCLS={\"買進\":\"up\",\"持有\":\"up\",\"持有（留意）\":\"warn\",\"減碼\":\"warn\",\"出場\":\"dn\",\"等待回測\":\"fl\",\"等待突破\":\"fl\",\"等待反轉\":\"fl\",\"觀望\":\"fl\",\"等待確認\":\"fl\",\"空單持倉\":\"warn\",\"無法確認\":\"warn\",\"轉弱警示\":\"warn\"};\nconst short=(t,n=22)=>{t=String(t||\"\").replace(/（[^）]*）/g,\"\");return t.length>n?t.slice(0,n)+\"…\":t;};\nfunction decisionNow(){   // 總覽與交易規劃共用 R.plan（引擎產生的同一份交易計畫）\n const P=R.plan;if(!P)return {sig:\"觀望\",why:[\"交易計畫無法計算\"],model:\"—\"};\n const MN={v3:\"八因子\",v4c:\"候選趨勢模型\"},DN={v3:\"評分門檻\",v4:\"綜合決策（實驗性）\"};\n return {sig:P.signal,why:P.reasons||[],model:`${DN[P.models.decision]}｜${MN[P.models.trend]}｜${P.basis===\"live\"?\"盤中暫時訊號，未經日線回測驗證\":\"收盤判斷\"}`};\n}\nfunction renderV4(){\n const v=R.v4||{},d=decisionNow(),Q4=v.quality||{},rg=v.regime||{},tr=v.trend||{},P=R.plan||{},g=R.scoreStrategy||{};\n $(\"ov_model\").textContent=d.model;$(\"ov_sig\").textContent=d.sig;$(\"ov_sig\").className=\"sugt \"+(SIGCLS[d.sig]||\"fl\");\n // 1. 價格／時間／狀態（價格與漲跌由 renderQuote 寫在上方；這裡補資料時間與可信度）\n {const rl=v.reliability,qq=R.quality||{},dk=qq.dataKinds||{},qc=qq.quoteCheck,bad=qc&&qc.present?qc.checks.filter(c=>c.ok===false):[];\n  const stt=[P.dataTime?`資料時間 ${P.dataTime}`:null,P.basis===\"live\"?\"盤中暫時\":\"收盤確認\",dk.weekly===\"本週未完成\"?\"週線本週未完成\":null,rl?`資料${rl.level}`:null,bad.length?`報價${bad[0].name}不符：${bad[0].why}`:null].filter(Boolean);\n  $(\"ov_stat\").textContent=stt.join(\"｜\");$(\"ov_stat\").className=\"note\"+(rl&&rl.level!==\"可信\"?\" warn\":\"\");}\n const w=$(\"ov_why\");w.innerHTML=\"\";for(const x of d.why.slice(0,3)){const li=document.createElement(\"li\");li.textContent=short(x);li.title=x;w.append(li);}\n {const j=R.scoreStrategy&&R.scoreStrategy.jump;if(j&&j.hit){const li=el(\"li\",{class:\"warn\",text:`提醒：評分快速回升（${j.days} 日 ${sgn(j.from)}${fmt(j.from,1)} → ${sgn(j.to)}${fmt(j.to,1)}，+${fmt(j.delta,1)}），尚未達進場門檻，不是買進訊號`});w.append(li);}}\n const t=$(\"ov_tab\");t.innerHTML=\"\";const tc=x=>x==null?\"\":x>=20?\"up\":x<=-20?\"dn\":\"fl\";\n // 2. 評分（收盤與盤中分開）、進場品質、市場狀態\n kv(t,\"收盤評分\",g.closeScore==null?\"未知\":`${sgn(g.closeScore)}${fmt(g.closeScore,1)}（${g.closeDate}）${P.basis===\"close\"?\"← 用於判斷\":\"\"}`,tc(g.closeScore));\n if(g.liveScore!=null)kv(t,\"盤中評分\",`${sgn(g.liveScore)}${fmt(g.liveScore,1)}${P.basis===\"live\"?\"（← 用於判斷，收盤後才確認）\":g.liveProvisional?`（暫時評價：${short(g.liveProvisional.why,24)}）`:\"（僅供觀察）\"}`,P.basis===\"live\"||g.liveProvisional?\"warn\":tc(g.liveScore));\n if(Q4.score!=null)kv(t,\"進場品質\",`${fmt(Q4.score,0)}（${Q4.grade}${Q4.type&&Q4.type!==\"無明確型態\"?\"，\"+Q4.type:\"\"}）`);\n kv(t,\"市場狀態\",rg.state?`${rg.state}${rg.pending?`（可能轉為${rg.pending.state}）`:\"\"}`:\"未知\",rg.dir>0?\"up\":rg.dir<0?\"dn\":\"fl\");\n // 3. 實際持倉與唯一有效停損（只有「我的部位」手動確認的成交才算）\n const h=$(\"ov_hold\");h.innerHTML=\"\";const cp=typeof curPos===\"function\"?curPos():null,st=P.stop||{};\n if(P.position===\"flat\")kv(h,\"實際持倉\",\"空手\");\n else{kv(h,\"實際持倉\",`${P.position===\"long\"?\"多單\":\"空單\"} ${cp?cp.lots+\" 口 @ \"+fmt(cp.avg):\"\"}${R.position&&R.position.pnlPts!=null?`，損益 ${sgn(R.position.pnlPts)}${fmt(R.position.pnlPts)} 點`:\"\"}${P.position===\"short\"?\"（策略只支援多單）\":\"\"}`,P.position===\"short\"?\"warn\":P.position===\"long\"?\"up\":\"\");\n  kv(h,\"有效停損\",st.price==null?\"未設定（請到「我的部位」設定）\":`${fmt(st.price)}${st.sinceKnown?\"（\"+new Date(st.since).toLocaleString(\"zh-TW\",{month:\"numeric\",day:\"numeric\",hour:\"2-digit\",minute:\"2-digit\"})+\" 起）\":\"（生效時間未記錄）\"}`,st.price==null||!st.sinceKnown?\"warn\":\"\");\n  if(g.stopStatus&&g.stopStatus.status!==\"notHit\")kv(h,\"停損狀態\",`${g.stopStatus.label}${g.stopStatus.status===\"hit\"||g.stopStatus.status===\"possible\"?\"（提醒，不代表已成交）\":g.stopStatus.notes&&g.stopStatus.notes[0]?\"：\"+short(g.stopStatus.notes[0],30):\"\"}`,\"warn\");\n  if(P.stopAdjust)kv(h,\"停損調整建議\",`${fmt(P.stopAdjust.price)}（按「採用」才會更新）`,\"warn\");}\n // 4. K 線下方：有效支撐壓力\n {const sr=$(\"ov_sr\");sr.innerHTML=\"\";const nv=nearestValid(),av=R.levels&&R.levels.zones&&R.levels.zones.available;\n  kv(sr,\"有效壓力\",nv.res?zTxt(nv.res):av?\"上方沒有有效壓力區\":\"未知\",nv.res?\"up\":\"\");if(nv.cur)kv(sr,\"現價所在區\",zTxt(nv.cur),\"warn\");\n  kv(sr,\"有效支撐\",nv.sup?zTxt(nv.sup):av?\"下方沒有有效支撐區\":\"未知\",nv.sup?\"dn\":\"\");}\n // 5. 相關情境（只顯示已觸發或接近的一個；完整三種在「交易規劃」）\n {const box=$(\"ov_scn\");box.innerHTML=\"\";const sc=v.scenarios;\n  if(sc&&sc.available&&sc.relevant){const x=sc.list.find(y=>y.name===sc.relevant);box.append(el(\"div\",{class:\"note\"+(x.triggered&&!(x.eligible&&x.eligible.ok)?\" warn\":\"\"),text:`相關情境：${x.name}（型態${x.status}${x.pattern&&x.pattern!==\"—\"?\"：\"+x.pattern:\"\"}｜交易資格${x.eligible&&x.eligible.ok?\"通過\":\"未通過\"}）`}),el(\"div\",{class:\"note\",text:`觸發：${x.trigger}；失效：${x.invalidation}`}));}\n  else box.append(el(\"div\",{class:\"note\",text:\"目前沒有已觸發或接近的情境（回測／突破／反轉）\"}));}\n // 6. 每口風險與淨風報比（空手時；持倉看上方有效停損）\n {const rk=$(\"ov_risk\");rk.innerHTML=\"\";\n  if(P.position===\"flat\"){kv(rk,\"新倉參考停損\",st.price==null?`未知（${(st.name||\"\").replace(/（.*/,\"\")}無法計算）`:`${fmt(st.price)}（${(st.name||\"\").replace(/（.*/,\"\")}）`,st.price==null?\"warn\":\"\");\n   kv(rk,\"目標\",P.target==null?P.targetNote:fmt(P.target));\n   kv(rk,\"淨風報比\",P.rr==null?\"—\":`1 : ${fmt(P.rrNet??P.rr,2)}${P.rrGate?\"\":\"（僅供參考）\"}`,P.rrGate&&P.rr!=null&&(P.rrNet??P.rr)<P.rrMin?\"warn\":\"\");\n   kv(rk,\"每口預估停損損失\",P.perLotNT==null?\"—\":`${fmt(P.perLotNT)} 元${P.budgetNT!=null?`；允許 ${P.lotsText}`:\"\"}`,P.blocks&&P.blocks.length?\"warn\":\"\");}\n  else{const pr=g.positionRisk;\n   if(!pr)kv(rk,\"持倉風險\",\"沒有有效停損，無法計算\",\"warn\");\n   else{kv(rk,\"停損出場淨損益（相對成本）\",`${sgn(pr.costRiskNT)}${fmt(pr.costRiskNT)} 元`,cls(pr.costRiskNT));if(pr.giveBackNT!=null)kv(rk,\"權益回吐（現價→停損）\",`${fmt(pr.giveBackNT)} 元`,\"warn\");}}}\n {const box=$(\"tp_scn\");box.innerHTML=\"\";const sc=v.scenarios;\n  if(!sc||!sc.available)box.append(el(\"p\",{class:\"note\",text:sc&&sc.why||\"無法計算\"}));\n  else{const TS2={\"已觸發\":\"up\",\"接近\":\"warn\",\"已失效\":\"dn\"};for(const x of sc.list){const tb=el(\"table\",{class:\"kv\"});\n    kv(tb,x.name,`型態：${x.status}${x.pattern&&x.pattern!==\"—\"?\"（\"+x.pattern+\"）\":\"\"}`,TS2[x.status]||\"fl\");\n    if(x.eligible)kv(tb,\"交易資格\",x.eligible.ok?\"通過（仍以交易建議為準）\":\"未通過：\"+x.eligible.blocks.slice(0,2).join(\"；\"),x.eligible.ok?\"up\":x.triggered?\"warn\":\"fl\");\n    if(x.status!==\"資料不足\"){kv(tb,\"觸發\",x.trigger);kv(tb,\"失效\",x.invalidation);if(x.entryZone)kv(tb,\"進場區\",`${fmt(x.entryZone[0])}～${fmt(x.entryZone[1])}`);\n    kv(tb,\"停損\",x.stop==null?\"—\":`${fmt(x.stop)}${x.stopSource===\"atr\"?\"（沒有有效支撐，ATR 推估）\":\"\"}`);\n    kv(tb,\"目標\",x.target!=null?`${fmt(x.target)}${x.targetSource===\"atr\"?\"（ATR 推估，不是實際壓力）\":\"\"}`:x.targetSource===\"near\"?\"壓力太近，空間有限\":\"不設目標（順勢）\");\n    kv(tb,\"淨風報比\",x.rrNet==null?(x.targetSource===\"trend\"?`—（停損 ${fmt(x.stopATR,1)}×ATR）`:\"—\"):`1 : ${fmt(x.rrNet,2)}`);\n    if(x.checks)kv(tb,\"反轉條件\",x.checks.map(c=>`${c.name}${c.ok===true?\"✓\":c.ok===false?\"✗\":\"？\"}`).join(\"；\"));}else kv(tb,\"說明\",x.trigger);box.append(tb);}\n   box.append(el(\"p\",{class:\"note\",text:sc.note}));}}\n const m=$(\"ov_more\");m.innerHTML=\"\";\n kv(m,\"趨勢評分（模型）\",tr.score==null?\"未知\":`${sgn(tr.score)}${fmt(tr.score,1)}（${tr.label}${v.trendModel===\"v4c\"?\"，候選模型\":\"\"}）`,tc(tr.score));\n kv(m,\"市場風險\",v.risk?(v.risk.label||v.risk.level):\"未知\",v.risk&&v.risk.level===\"高\"?\"warn\":\"\");\n {const qq=R.quality||{},qc=qq.quoteCheck,dk=qq.dataKinds||{};\n  if(qc&&qc.present)kv(m,\"報價核對\",`${qc.source}：${qc.allowed?\"允許使用\":\"未設定為可用（不產生正式訊號）\"}；${qc.checks.map(c=>`${c.name}${c.ok===true?\"✓\":c.ok===false?\"✗\":\"？\"}`).join(\" \")}${qc.checks.some(c=>c.ok!==true)?\"（\"+qc.checks.filter(c=>c.ok!==true).map(c=>c.why).join(\"；\")+\"）\":\"\"}`,qc.checks.some(c=>c.ok===false)?\"warn\":\"\");\n  if(dk.daily)kv(m,\"資料性質\",`日 K：${dk.daily}；週線：${dk.weekly}；交易日曆：${dk.calendar}`);}\n const warn=[];if(v.error)warn.push(\"評價計算失敗：\"+v.error);if(tr.comparable===false)warn.push(`覆蓋率 ${tr.coverage}% 與近 20 日（${tr.coverageMedian20}%）不同，分數不宜直接比較`);\n $(\"ov_warn\").textContent=warn.join(\"；\");$(\"ov_warn\").className=\"note\"+(warn.length?\" warn\":\"\");\n // 交易規劃（同一份交易計畫）\n const dd=$(\"tp_dec\");dd.innerHTML=\"\";if(!R.plan){dd.textContent=v.error||\"—\";return;}\n dd.append(el(\"div\",{class:\"sugt \"+(SIGCLS[P.signal]||\"fl\"),text:`${P.signal}${P.formal?\"\":P.signal===\"買進\"?\"（非正式）\":\"\"}`}),el(\"div\",{class:\"note\",text:`${d.model}${P.rawSignal!==P.signal?`；原訊號「${P.rawSignal}」被擋下`:\"\"}`}),\n  el(\"div\",{class:\"note\",text:(P.reasons||[]).join(\"；\")}));\n const tp=$(\"tp_tab\");tp.innerHTML=\"\";\n if(P.position===\"flat\"){\n  kv(tp,\"參考進場價\",`${fmt(P.entryRef)}（${P.basis===\"live\"?\"盤中\":\"收盤\"}；實際成交價可能不同）`);\n  kv(tp,\"新倉參考停損\",P.stop.price==null?\"未知（無法計算）\":`${fmt(P.stop.price)}（${P.stop.name}）`,P.stop.price==null?\"warn\":\"up\");\n  kv(tp,\"目標價\",P.target==null?P.targetNote:`${fmt(P.target)}（${P.targetNote}）`);\n  kv(tp,\"淨風報比\",P.rr==null?\"N/A\":`1 : ${fmt(P.rrNet??P.rr,2)}（未扣成本 1 : ${fmt(P.rr,2)}）`);kv(tp,\"風報比規則\",P.rrNote,P.rrGate?\"\":\"warn\");\n  kv(tp,\"每口預估停損損失\",P.perLotNT==null?\"無法計算（沒有停損）\":`${fmt(P.perLotNT)} 元（每點 ${P.costs.mult} 元＋手續費 ${P.costs.commission}×2＋滑價 ${P.costs.slipPts} 點×2＋期交稅）`);\n  kv(tp,\"單筆最大虧損／允許口數\",`${P.budgetNT==null?\"未設定\":fmt(P.budgetNT)+\" 元\"}／${P.lotsText}`,P.blocks.length?\"warn\":\"\");\n  kv(tp,\"交易型態（參考）\",`${Q4.type||\"—\"}${Q4.typeWhy?\"：\"+Q4.typeWhy:\"\"}`);\n } else{kv(tp,\"持倉\",P.position===\"short\"?\"空單：策略只支援多單，只顯示已保存資訊，不套用多單停損公式\":\"多單：出場判斷用下面的已保存停損\",P.position===\"short\"?\"warn\":\"\");\n  kv(tp,\"已保存停損\",P.stop.price==null?\"未設定\":`${fmt(P.stop.price)}（${P.stop.sinceKnown?new Date(P.stop.since).toLocaleString(\"zh-TW\")+\" 起生效\":\"生效時間未記錄：歷史觸發無法確認\"}）`,P.stop.price==null||!P.stop.sinceKnown?\"warn\":\"up\");\n  if(P.stopAdjust)kv(tp,\"停損調整建議\",`${fmt(P.stopAdjust.price)}：${P.stopAdjust.why}`,\"warn\");\n  for(const c of (R.advice&&R.advice.conditions)||[])kv(tp,c.label,c.why,c.key===\"stopHit\"||c.key===\"exitSignal\"?\"dn\":\"warn\");}\n for(const b of P.blocks||[])kv(tp,\"阻擋\",b,\"warn\");for(const x of P.pending||[])kv(tp,\"尚未確認\",x);\n kv(tp,\"成交紀錄\",P.noAutoFill);\n const alt=$(\"tp_alt\");if(alt){alt.innerHTML=\"\";const al=(P.stop&&P.stop.alternatives)||[];$(\"tp_altbox\").hidden=!al.length;\n  for(const a of al)kv(alt,(a.chosen?\"✔ 採用：\":\"比較：\")+a.name,a.price==null?\"未知\":fmt(a.price),a.chosen?\"up\":\"\");}\n const qt=$(\"tp_q\");qt.innerHTML=\"\";for(const c of Q4.comps||[])kv(qt,`${c.name}（${c.w}%）`,`${c.score==null?\"N/A\":fmt(c.score*100,0)}｜${c.detail}`,c.score==null?\"warn\":\"\");\n if(Q4.missing&&Q4.missing.length)kv(qt,\"無法完整評估\",\"缺 \"+Q4.missing.join(\"、\")+(Q4.blocking&&Q4.blocking.length?\"（缺「\"+Q4.blocking.join(\"、\")+\"」不給正式買進）\":\"\"),\"warn\");\n kv(qt,\"計分方式\",`缺少的項目以 0 計（覆蓋 ${fmt(Q4.coverage,0)}%），不重新放大；只算有資料的項目是 ${Q4.normalizedScore??\"—\"}`);\n if(Q4.overlap)kv(qt,\"已知限制\",Q4.overlap);kv(qt,\"校準\",\"實驗性、未校準：分數不是勝率或獲利機率；歷史資料中高分組的後續報酬沒有優於低分組\",\"warn\");\n const rk=$(\"tp_risk\");rk.innerHTML=\"\";const t1=el(\"table\",{class:\"kv\"}),t2=el(\"table\",{class:\"kv\"});\n for(const x of (v.risk&&v.risk.items)||[])kv(t1,x.name,x.v,x.lvl===2?\"warn\":\"\");for(const x of (v.reliability&&v.reliability.items)||[])kv(t2,x.name,x.v,x.ok===true||x.info?\"\":\"warn\");\n rk.append(el(\"h3\",{text:`市場風險：${v.risk?(v.risk.label||v.risk.level):\"N/A\"}`}),t1,el(\"p\",{class:\"note\",text:v.risk&&v.risk.missing&&v.risk.missing.length?`未評估：${v.risk.missing.join(\"、\")}（風險等級只代表已評估項目）`:\"\"}),el(\"h3\",{text:`資料可信度：${v.reliability?v.reliability.level:\"N/A\"}`}),t2);\n const re=$(\"tp_re\");re.innerHTML=\"\";if(!v.reentry)re.append(el(\"p\",{class:\"note\",text:\"近 40 日沒有虧損平倉紀錄（來自「我的部位」）。\"}));else{const t3=el(\"table\",{class:\"kv\"});\n  for(const x of v.reentry.items)kv(t3,x.name,x.ok?\"符合\":\"未符合\",x.ok?\"up\":\"\");re.append(el(\"p\",{text:`${v.reentry.since} 以 ${fmt(v.reentry.levelRaw)} 平倉；${v.reentry.label}（${v.reentry.passed}/6）`}),t3);}\n // 市場狀態與量價（技術分析頁）\n const vt=$(\"vt_reg\");vt.innerHTML=\"\";const lf=v.life||{};\n kv(vt,\"市場狀態\",rg.state?`${rg.state}（第 ${rg.days} 天，${rg.why}）`:\"N/A\");kv(vt,\"趨勢強度\",rg.adx==null?\"N/A\":`ADX ${rg.adx}（${rg.strength}）`);\n kv(vt,\"評分生命週期\",lf.stage||\"N/A\");kv(vt,\"評分變化 1／3／5／10 日\",[lf.ch1,lf.ch3,lf.ch5,lf.ch10].map(x=>x==null?\"—\":sgn(x)+x).join(\"／\"));\n kv(vt,\"5 日斜率／連續\",`${lf.slope==null?\"—\":lf.slope}／${lf.upDays?\"連續改善 \"+lf.upDays+\" 日\":lf.downDays?\"連續惡化 \"+lf.downDays+\" 日\":\"—\"}`);\n const vv=v.volume||{},vb=$(\"vt_vol\");vb.innerHTML=\"\";vb.append(el(\"p\",{text:(vv.items&&vv.items.length?vv.items.join(\"、\"):\"無明顯型態\")+`（位階：${vv.position||\"N/A\"}）`}),\n  el(\"p\",{class:\"note\",text:`量比：期貨 ${vv.ratioFut??\"N/A\"}、加權成交金額 ${vv.ratioSpot??\"N/A\"}${vv.agree==null?\"\":vv.agree?\"（方向一致）\":\"（不一致，訊號較弱）\"}；型態只供參考，不加入評分`}));\n}\n/* ---------- 近期 K 線 ---------- */\ntry{localStorage.removeItem(\"taifex_ticks1\");}catch(e){}   // 舊版盤中走勢的本機記錄，已不使用\n/** 通用 K 線圖：rows=[{d,o,h,l,c,v,live,closeOnly}]，ma=[[名稱,顏色,數值陣列]]，量能以自身最大值縮放 */\n// 量柱顏色：跟前一個交易日的量比，增加紅、減少綠、持平或無法比較灰；盤中未收盤的量還不完整，一律灰色\nconst vcol=r=>r.live||r.pv==null||!r.v?\"var(--mut)\":r.v>r.pv?\"var(--up)\":r.v<r.pv?\"var(--dn)\":\"var(--mut)\";\nconst vtip=r=>r.live?\"（盤中未完成，不比較）\":r.pv==null||!r.v?\"\":`（前一日 ${r.pv>0?(r.v/r.pv*100-100>0?\"+\":\"\")+(r.v/r.pv*100-100).toFixed(1)+\"%\":\"—\"}）`;\nfunction candleChart(svg,rows,o){\n const W=svg.clientWidth,Hh=svg.clientHeight;if(!W||!Hh)return;svg.innerHTML=\"\";if(!rows.length)return;\n const N=rows.length,vals=rows.flatMap(r=>[r.h,r.l,r.c]).concat(o.ma.flatMap(m=>m[2])).filter(v=>v!=null&&isFinite(v));if(!vals.length)return;\n let lo=Math.min(...vals),hi=Math.max(...vals);\n // 支撐壓力帶：最近的一條有效支撐與壓力即使在畫面外也納入縱軸，其他只畫畫面內的\n const ZN=(o.zones||[]);for(const z of ZN)if(z.near){lo=Math.min(lo,z.lo);hi=Math.max(hi,z.hi);}\n if(hi===lo){hi+=1;lo-=1;}\n const SC=o.score,SH=SC?Math.round((Hh-20-18)*0.27):0,SG=SC?10:0;   // 評分面板（選填）：放在成交量下方，與 K 棒共用日期軸\n const L=8,RP=W<520?44:62,T0=20,B0=18,VH=Math.round((Hh-T0-B0-SH-SG)*0.22),PH=Hh-T0-B0-SH-SG-VH-6,bw=(W-RP-L)/N,cw=Math.max(1,bw*0.7),x=k=>L+(k+0.5)*bw,y=v=>T0+(hi-v)/(hi-lo)*PH,vy0=Hh-B0-SH-SG;\n let g=yGrid(L,W-RP,T0,T0+PH,lo,hi,4);\n const ZL=[];for(const z of ZN){if(z.hi<lo||z.lo>hi)continue;const col=z.type===\"resistance\"?\"var(--up)\":z.type===\"support\"?\"var(--dn)\":\"#c27100\",y1=y(Math.min(hi,z.hi)),y2=y(Math.max(lo,z.lo)),yc=y(Math.min(hi,Math.max(lo,(z.lo+z.hi)/2)));\n  g+=`<rect x=\"${L}\" y=\"${y1.toFixed(1)}\" width=\"${(W-RP-L).toFixed(1)}\" height=\"${Math.max(1.5,y2-y1).toFixed(1)}\" fill=\"${col}\" opacity=\".12\"><title>${z.label} ${fmt(z.lo)}～${fmt(z.hi)}｜強度 ${z.strength}（${z.strengthLabel}）｜有效測試 ${z.effectiveTests} 次</title></rect><line x1=\"${L}\" x2=\"${W-RP}\" y1=\"${yc.toFixed(1)}\" y2=\"${yc.toFixed(1)}\" stroke=\"${col}\" stroke-dasharray=\"4 3\" stroke-width=\"1\"/>`\n;ZL.push({y:yc,col,t:`${z.short} ${fmt(z.lo)}～${fmt(z.hi)}（${z.strengthLabel}）`});}\n // 標籤由上往下排，避免重疊；加白邊以免被 K 棒蓋住\n ZL.sort((a,b)=>a.y-b.y);let py=T0+2;for(const l of ZL){l.y=Math.max(l.y-3,py+11);py=l.y;}\n const over=ZL.length?ZL[ZL.length-1].y-(T0+PH):0;if(over>0)ZL.forEach(l=>l.y-=over);\n for(const l of ZL)g+=`<text x=\"${L+2}\" y=\"${l.y.toFixed(1)}\" font-size=\"9.5\" font-weight=\"600\" fill=\"${l.col}\" stroke=\"var(--card)\" stroke-width=\"3\" paint-order=\"stroke\">${l.t}</text>`;\n const vmax=Math.max(1,...rows.map(r=>r.v||0));\n rows.forEach((r,k)=>{const X=x(k);\n  if(r.o!=null&&r.h!=null&&r.l!=null&&r.c!=null){const col=r.c>=r.o?\"var(--up)\":\"var(--dn)\",top=y(Math.max(r.o,r.c)),hgt=Math.max(1,Math.abs(y(r.o)-y(r.c)));\n   g+=`<line x1=\"${X.toFixed(1)}\" x2=\"${X.toFixed(1)}\" y1=\"${y(r.h).toFixed(1)}\" y2=\"${y(r.l).toFixed(1)}\" stroke=\"${col}\"/><rect x=\"${(X-cw/2).toFixed(1)}\" y=\"${top.toFixed(1)}\" width=\"${cw.toFixed(1)}\" height=\"${hgt.toFixed(1)}\" fill=\"${r.live?\"none\":col}\" stroke=\"${col}\"${r.live?' stroke-dasharray=\"2 2\"':\"\"}><title>${r.d}${r.live?\"（盤中）\":\"\"}　開 ${fmt(r.o)} 高 ${fmt(r.h)} 低 ${fmt(r.l)} 收 ${fmt(r.c)}${r.tip||\"\"}</title></rect>`;}\n  else if(r.c!=null)g+=`<circle cx=\"${X.toFixed(1)}\" cy=\"${y(r.c).toFixed(1)}\" r=\"2.5\" fill=\"none\" stroke=\"var(--ink)\"><title>${r.d}${r.live?\"（即時）\":\"\"}　${fmt(r.c)}</title></circle>`;\n  if(r.v)g+=`<rect x=\"${(X-cw/2).toFixed(1)}\" y=\"${(vy0-r.v/vmax*VH).toFixed(1)}\" width=\"${cw.toFixed(1)}\" height=\"${(r.v/vmax*VH).toFixed(1)}\" fill=\"${vcol(r)}\" opacity=\"${r.live?\".25\":\".45\"}\"><title>${r.d} ${o.volLabel} ${o.volFmt(r.v)}${vtip(r)}</title></rect>`;});\n for(const [n,col,a] of o.ma){let d=\"\",pen=false;a.forEach((v,k)=>{if(v==null){pen=false;return;}d+=(pen?\"L\":\"M\")+x(k).toFixed(1)+\" \"+y(v).toFixed(1);pen=true;});g+=`<path d=\"${d}\" fill=\"none\" stroke=\"${col}\" stroke-width=\"1.1\"/>`;}\n let lx=L;for(const [t,c] of o.ma.map(m=>[m[0],m[1]])){g+=`<text x=\"${lx}\" y=\"${T0-8}\" font-size=\"10\" fill=\"${c}\">${t}</text>`;lx+=t.length*8+12;}\n {let vl=`<tspan fill=\"var(--mut)\">${o.volLabel}</tspan>`;   // 均量線（只用已收盤的量；盤中未完成那根不計入）\n  for(const [t,col,a] of (o.vma||[])){let d=\"\",pen=false;a.forEach((v,k)=>{if(v==null){pen=false;return;}d+=(pen?\"L\":\"M\")+x(k).toFixed(1)+\" \"+(vy0-Math.min(v,vmax)/vmax*VH).toFixed(1);pen=true;});g+=`<path d=\"${d}\" fill=\"none\" stroke=\"${col}\" stroke-width=\"1.1\"/>`;vl+=`<tspan fill=\"${col}\" dx=\"8\">${t}</tspan>`;}\n  g+=`<text x=\"${L}\" y=\"${(vy0-VH-2).toFixed(1)}\" font-size=\"9\">${vl}</text>`;}\n if(SC){const s0=vy0+SG,ys=v=>s0+(100-Math.max(-100,Math.min(100,v)))/200*SH,T=S.thresholds;\n  g+=`<line x1=\"${L}\" x2=\"${W-RP}\" y1=\"${s0-SG/2}\" y2=\"${s0-SG/2}\" stroke=\"var(--line)\"/>`;\n  for(const [val,c,d] of [[0,\"var(--mut)\",\"\"],[T.bull,\"var(--up)\",\"2 3\"],[T.bear,\"var(--dn)\",\"2 3\"]])g+=`<line x1=\"${L}\" x2=\"${W-RP}\" y1=\"${ys(val).toFixed(1)}\" y2=\"${ys(val).toFixed(1)}\" stroke=\"${c}\" stroke-dasharray=\"${d}\" opacity=\".8\"/>${val?`<text x=\"${W-RP+4}\" y=\"${(ys(val)+(val>0?0:7)).toFixed(1)}\" font-size=\"9\" fill=\"var(--mut)\">${val>0?\"+\":\"\"}${val}</text>`:\"\"}`;\n  let d=\"\",pen=false;SC.forEach((p,k)=>{if(!p||p.score==null){pen=false;return;}d+=(pen?\"L\":\"M\")+x(k).toFixed(1)+\" \"+ys(p.score).toFixed(1);pen=true;});\n  g+=`<path d=\"${d}\" fill=\"none\" stroke=\"var(--ink)\" stroke-width=\"1.6\"/>`;\n  const last=SC[N-1];if(last&&last.provisional&&last.score!=null)g+=`<circle cx=\"${x(N-1).toFixed(1)}\" cy=\"${ys(last.score).toFixed(1)}\" r=\"3\" fill=\"var(--bg)\" stroke=\"var(--ink)\" stroke-width=\"1.3\"/>`;\n  g+=`<text x=\"${L}\" y=\"${(s0+9).toFixed(1)}\" font-size=\"9\" fill=\"var(--mut)\">多空評分</text>`;\n  // 轉折日：K 棒上方／下方與評分線上各標一個三角形（▲ 由負轉正、站上偏多；▼ 由正轉負、跌破偏空）\n  SC.forEach((p,k)=>{if(!p||!p.ev||!p.ev.length)return;const up=p.ev.some(e=>e.type===\"neg2pos\"||e.type===\"bullUp\"),dn=p.ev.some(e=>e.type===\"pos2neg\"||e.type===\"bearDown\"),X=x(k),r=rows[k],tt=`${r.d} ${p.ev.map(e=>e.label).join(\"、\")}（評分 ${sgn(p.score)}${fmt(p.score,1)}）`;\n   const tri=(cx,cy,isUp,sz)=>`<path d=\"M${(cx-sz).toFixed(1)} ${(cy+(isUp?sz*.8:-sz*.8)).toFixed(1)}L${(cx+sz).toFixed(1)} ${(cy+(isUp?sz*.8:-sz*.8)).toFixed(1)}L${cx.toFixed(1)} ${(cy+(isUp?-sz*.8:sz*.8)).toFixed(1)}Z\" fill=\"${isUp?\"var(--up)\":\"var(--dn)\"}\"><title>${tt}</title></path>`;\n   if(up){if(r.l!=null)g+=tri(X,Math.min(T0+PH-4,y(r.l)+9),true,4.5);g+=tri(X,ys(p.score)+8,true,3.5);}\n   if(dn){if(r.h!=null)g+=tri(X,Math.max(T0+4,y(r.h)-9),false,4.5);g+=tri(X,ys(p.score)-8,false,3.5);}});}\n g+=`<text x=\"${L}\" y=\"${Hh-4}\" font-size=\"10\" fill=\"var(--mut)\">${rows[0].d}</text><text x=\"${W-RP}\" y=\"${Hh-4}\" font-size=\"10\" fill=\"var(--mut)\" text-anchor=\"end\">${rows[N-1].d}</text>`;\n svg.innerHTML=g;\n yHover(svg,[{x0:L,x1:W-RP,y0:T0,y1:T0+PH,lo,hi},{x0:L,x1:W-RP,y0:vy0-VH,y1:vy0,lo:0,hi:vmax,f:o.volFmt},SC?{x0:L,x1:W-RP,y0:vy0+SG,y1:vy0+SG+SH,lo:-100,hi:100,f:v=>`${sgn(v)}${fmt(v,1)}`}:null]);\n // 點選（或在圖上滑動）某一天：十字線＋下方顯示當天 K 棒與成交量；每次自動更新後保留選取的日期\n svg._cc={rows,N,x,y,L,RP,W,T0,Hh,B0,bw,ma:o.ma,vma:o.vma||[],volLabel:o.volLabel,volFmt:o.volFmt,score:SC};svg._yStart=rows[N-1].c;\n chartNav(svg,d=>{const c=svg._cc;if(!c)return;let k=c.rows.findIndex(r=>r.d===svg._sel);k=k<0?c.N-1:Math.max(0,Math.min(c.N-1,k+d));svg._sel=c.rows[k].d;ccSel(svg);});\n if(!svg._ccBound){svg._ccBound=1;svg.style.touchAction=\"pan-y\";\n  const pick=ev=>{const c=svg._cc;if(!c)return;const r=svg.getBoundingClientRect(),px=ev.clientX-r.left;const k=Math.max(0,Math.min(c.N-1,Math.floor((px-c.L)/c.bw)));svg._sel=c.rows[k].d;ccSel(svg);};\n  svg.addEventListener(\"pointerdown\",e=>{svg._drag=1;pick(e);});svg.addEventListener(\"pointermove\",e=>{if(svg._drag||e.pointerType===\"mouse\")pick(e);});\n  [\"pointerup\",\"pointercancel\",\"pointerleave\"].forEach(t=>svg.addEventListener(t,()=>{svg._drag=0;}));}\n ccSel(svg);\n}\n/** 顯示選取日的 K 棒與成交量；沒有選取時顯示最新一天 */\nfunction ccSel(svg){\n const c=svg._cc;if(!c)return;let k=c.rows.findIndex(r=>r.d===svg._sel);if(k<0)k=c.N-1;const r=c.rows[k],p=c.rows[k-1];\n const ns=\"http://www.w3.org/2000/svg\";let ln=svg.querySelector(\".cc-x\");if(!ln){ln=document.createElementNS(ns,\"line\");ln.setAttribute(\"class\",\"cc-x\");ln.setAttribute(\"stroke\",\"var(--mut)\");ln.setAttribute(\"stroke-dasharray\",\"3 3\");ln.setAttribute(\"pointer-events\",\"none\");svg.append(ln);}\n const X=c.x(k).toFixed(1);ln.setAttribute(\"x1\",X);ln.setAttribute(\"x2\",X);ln.setAttribute(\"y1\",c.T0);ln.setAttribute(\"y2\",c.Hh-c.B0);ln.style.display=svg._sel?\"\":\"none\";\n const fig=svg.parentElement;let box=fig.nextElementSibling;if(box&&box.classList.contains(\"navb\"))box=box.nextElementSibling;if(!box||!box.classList.contains(\"ccinfo\")){box=el(\"div\",{class:\"ccinfo\"});afterFig(fig,box);}\n const pc=p&&p.c!=null?p.c:null,ch=r.c!=null&&pc!=null?r.c-pc:null,cls2=v=>v==null?\"\":v>0?\"up\":v<0?\"dn\":\"fl\";\n const ma=c.ma.map(([n,col,a])=>a[k]==null?null:`${n} ${fmt(a[k])}`).filter(Boolean).join(\"　\");\n const vch=r.v&&r.pv?r.v/r.pv*100-100:null;\n const cells=[[\"開\",fmt(r.o)],[\"高\",fmt(r.h)],[\"低\",fmt(r.l)],[\"收\",fmt(r.c),cls2(ch)],\n  [\"漲跌\",ch==null?\"—\":`${sgn(ch)}${fmt(ch)}（${sgn(ch)}${(ch/pc*100).toFixed(2)}%）`,cls2(ch)],[\"振幅\",r.h!=null&&r.l!=null&&pc?`${fmt(r.h-r.l)}（${((r.h-r.l)/pc*100).toFixed(2)}%）`:\"—\"],\n  [c.volLabel.replace(/（.*/,\"\"),r.v?c.volFmt(r.v):\"—\",r.live?\"fl\":vch==null?\"\":vch>0?\"up\":vch<0?\"dn\":\"fl\"],[\"量比前日\",r.live?\"盤中未完成\":vch==null?\"—\":`${vch>0?\"+\":\"\"}${vch.toFixed(1)}%`,r.live?\"fl\":cls2(vch)],\n  ...(c.vma||[]).map(([t,,a])=>[t,a[k]==null?\"—\":c.volFmt(a[k])])];\n const sp=c.score&&c.score[k];\n if(c.score){const T=S.thresholds,sc=sp&&sp.score,lab=sc==null?\"—\":sc>=T.strongBull?\"強勢多頭\":sc>=T.bull?\"偏多\":sc<=T.strongBear?\"強勢空頭\":sc<=T.bear?\"偏空\":\"中性\",pv=k>0&&c.score[k-1]?c.score[k-1].score:null,dv=sc!=null&&pv!=null?sc-pv:null;\n  cells.push([\"多空評分\"+(sp&&sp.provisional?\"（暫時）\":\"\"),sc==null?\"—\":`${sgn(sc)}${fmt(sc,1)}`,cls(sc)],[\"評價\",lab,cls(sc)],[\"評分變化\",dv==null?\"—\":`${sgn(dv)}${fmt(dv,1)}`,cls(dv)],[\"轉折\",sp&&sp.ev&&sp.ev.length?sp.ev.map(e=>(e.type===\"neg2pos\"||e.type===\"bullUp\"?\"▲\":\"▼\")+e.label).join(\"、\"):\"—\",sp&&sp.ev&&sp.ev.length?(sp.ev.some(e=>e.type===\"neg2pos\"||e.type===\"bullUp\")?\"up\":\"dn\"):\"\"]);}\n box.innerHTML=\"\";box.append(el(\"div\",{class:\"cch\",text:`${r.d}${r.live?\"（盤中，尚未收盤）\":\"\"}${svg._sel?\"\":\"　最新一天；點圖上任一天可查看\"}`}));\n const g=el(\"div\",{class:\"ccg\"});for(const [a,b,cl] of cells)g.append(el(\"div\",{},el(\"span\",{text:a}),el(\"b\",{class:cl||\"\",text:b})));box.append(g);\n if(c.score&&sp&&sp.score!=null&&svg._sel){const bt=el(\"button\",{class:\"btn2\",text:\"查看這天的八因子明細\"});bt.style.marginTop=\"8px\";bt.onclick=()=>{const H0=histPoints(),q=H0&&H0.pts.find(x=>x.d===r.d);if(!q)return;HSEL=q.d;showHistDay(q);drawHist();$(\"hday\").scrollIntoView({behavior:\"smooth\",block:\"start\"});};box.append(bt);}\n const ex=[ma,(r.tip||\"\").trim()].filter(Boolean).join(\"　\");if(ex)box.append(el(\"div\",{class:\"note\",text:ex}));\n}\nconst smaArr=(a,n)=>a.map((_,i)=>{if(i<n-1)return null;let s=0;for(let j=i-n+1;j<=i;j++){if(a[j]==null)return null;s+=a[j];}return s/n;});\n/** K 線圖用的支撐壓力：只取「有效」的區（強度中以上，或至少一次有效測試；與交易規劃的停損選區規則相同），\n *  上下各取最近 2 區，加上現價所在區（若有效）。價位換算成目前合約的實際價格。 */\nfunction chartZones(Z,LZin){\n const LZ=LZin||(R&&R.levels&&R.levels.zones);if(!LZ||!LZ.available)return [];\n const adj=Z&&Z.adj?Z.adj[Z.adj.length-1]||0:0,ok=z=>z&&(z.strength>=35||z.effectiveTests>=1);\n const conv=(z,short,near)=>({...z,lo:z.lo-adj,hi:z.hi-adj,short,near});\n const sup=(LZ.supports||[]).filter(ok).slice(0,2).map((z,i)=>conv(z,\"撐\",i===0)),res=(LZ.resistances||[]).filter(ok).slice(0,2).map((z,i)=>conv(z,\"壓\",i===0));\n return [...res,...(ok(LZ.current)?[conv(LZ.current,\"現價區\",false)]:[]),...sup];\n}\n/** 加權指數自己的支撐壓力：用證交所每日開高低收與成交金額，跑與台指期相同的支撐壓力整合與「有效」篩選。\n *  K 線未變時沿用同一份計算基礎，只依最新指數重新判斷支撐或壓力。 */\nlet SZC=null;\nfunction spotZones(srows,P){\n const bars=srows.filter(r=>!r.live&&r.o!=null&&r.h!=null&&r.l!=null&&r.c!=null).map(r=>({d:r.d,o:r.o,h:r.h,l:r.l,c:r.c,v:r.v??null}));\n if(bars.length<80||typeof Levels===\"undefined\")return {zones:[],note:`加權指數 K 線只有 ${bars.length} 根，不足以計算支撐壓力（至少 80 根）`};\n const key=bars.length+\"|\"+bars[bars.length-1].d;\n try{if(!SZC||SZC.key!==key){const s2=E.clone(S);s2.volume.source=\"futures\";SZC={key,ctx:E.prepare(bars,s2),s:s2};}\n  const tc=bars.length-1,LZ=Levels.analyze(SZC.ctx,tc,isFinite(P)?P:bars[tc].c,SZC.s);\n  return {zones:chartZones(null,LZ),note:LZ.available?\"\":LZ.reason};}catch(e){return {zones:[],note:\"加權指數支撐壓力計算失敗：\"+e.message};}\n}\n/** 最近的有效支撐／壓力（與 K 線圖色帶、風報比試算同一套） */\nfunction nearestValid(){const zs=R&&R.series?chartZones(R.series):[];return {sup:zs.find(z=>z.short===\"撐\")||null,res:zs.find(z=>z.short===\"壓\")||null,cur:zs.find(z=>z.short===\"現價區\")||null};}\nconst zTxt=z=>`${fmt(z.lo)} ～ ${fmt(z.hi)}（${z.strengthLabel}，強度 ${z.strength}）`;\n/* 台指期 K 線的評分疊加：用「多空評分歷史走勢」同一份每日評分（每天只用當天收盤以前的資料），轉折日規則也相同 */\nlet KRANGE=60;\ndocument.querySelectorAll(\"#krange button\").forEach(b=>b.onclick=()=>{document.querySelectorAll(\"#krange button\").forEach(x=>x.classList.toggle(\"on\",x===b));KRANGE=+b.dataset.n;drawKline();});\n$(\"kscore\").addEventListener(\"change\",()=>{$(\"kfig\").style.height=$(\"kscore\").checked?\"340px\":\"260px\";drawKline();});\nfunction kScore(dates){\n const H0=histPoints();if(!H0||!H0.pts.length)return null;const pts=H0.pts,pos={};pts.forEach((p,i)=>{pos[p.d]=i;});\n const i0=pos[dates[0]],lo=Math.max(0,(i0==null?0:i0)-1),win=pts.slice(lo),ev=E.scoreEvents(win,S.thresholds),evd={};ev.forEach(e=>{(evd[e.d]=evd[e.d]||[]).push(e);});\n return dates.map(d=>{const p=pts[pos[d]];return p?{score:p.score,provisional:!!p.provisional,ev:evd[d]||[]}:null;});\n}\nfunction drawKline(){\n const Z=R&&R.series;if(!Z){$(\"kchart\").innerHTML=\"\";$(\"schart\").innerHTML=\"\";return;}\n const N=Math.min(KRANGE,Z.dates.length),k0=Z.dates.length-N,idx=[...Array(N).keys()].map(i=>i+k0),last=Z.dates.length-1,raw=(a,i)=>a&&a[i]!=null?a[i]-(Z.adj?Z.adj[i]:0):null;\n const SK=(SA&&SA.ohlc)||{},SX=(SA&&SA.idx)||{},SM=(SA&&SA.map)||{},si=Q&&Q.spotInfo;\n // 台指期：實際成交價（換月時會跳一次）\n const fr=idx.map(i=>{const sp=SK[Z.dates[i]]?SK[Z.dates[i]].c:SX[Z.dates[i]];const c=raw(Z.close,i);return {d:Z.dates[i],o:raw(Z.open,i),h:raw(Z.high,i),l:raw(Z.low,i),c,v:Z.vol[i],pv:i>0&&Z.vol[i-1]?Z.vol[i-1]:null,live:Z.partialLast&&i===last,tip:sp!=null&&c!=null?`　基差 ${fmt(c-sp)}`:\"\"};});\n candleChart($(\"kchart\"),fr,{ma:[[5,\"var(--mut)\"],[10,\"#9b59b6\"],[20,\"#c58a00\"],[60,\"#3b7bd6\"]].filter(m=>Z.ma[m[0]]).map(([n,c])=>[\"MA\"+n,c,idx.map(i=>raw(Z.ma[n],i))]),volLabel:\"成交量（口）\",volFmt:v=>fmt(v)+\" 口\",vma:(()=>{const vv=Z.vol.map((v,i)=>Z.partialLast&&i===last?null:v);return [[\"均量5\",\"#c58a00\",smaArr(vv,5)],[\"均量20\",\"#3b7bd6\",smaArr(vv,20)]].map(([t,c,a])=>[t,c,idx.map(i=>a[i])]);})(),zones:chartZones(Z),score:$(\"kscore\").checked?kScore(idx.map(i=>Z.dates[i])):null});\n // 加權指數：證交所每日開高低收；盤中只畫即時點\n const dates=Object.keys(SK).concat(Object.keys(SX)).filter((d,i,a)=>a.indexOf(d)===i).sort(),srows=dates.map(d=>SK[d]?{d,...SK[d],v:SM[d]??null}:{d,c:SX[d],v:SM[d]??null});\n const today=tpeToday();if(si&&si.kind===\"即時\"&&isFinite(Q.spot)&&!srows.some(r=>r.d===today))srows.push({d:today,c:Q.spot,live:true});\n srows.forEach((r,i)=>{r.pv=i>0&&srows[i-1].v?srows[i-1].v:null;});\n const closes=srows.map(r=>r.c),sr=srows.slice(-60),off=srows.length-sr.length;\n const SZ=spotZones(srows,srows.length?srows[srows.length-1].c:NaN);\n candleChart($(\"schart\"),sr,{ma:[[5,\"var(--mut)\"],[10,\"#9b59b6\"],[20,\"#c58a00\"],[60,\"#3b7bd6\"]].map(([n,c])=>[\"MA\"+n,c,smaArr(closes,n).slice(off)]),volLabel:\"成交金額\",volFmt:v=>fmt(v/1e8,0)+\" 億\",vma:(()=>{const vv=srows.map(r=>r.live?null:r.v);return [[\"均量5\",\"#c58a00\",smaArr(vv,5).slice(off)],[\"均量20\",\"#3b7bd6\",smaArr(vv,20).slice(off)]];})(),zones:SZ.zones});\n const nk=sr.filter(r=>r.o!=null).length;\n $(\"cnote\").textContent=`各顯示近 60 個交易日，K 棒紅漲綠跌；量柱跟前一日比，量增紅、量減綠、持平灰（盤中未收盤為灰）；兩張圖的色帶是各自用自己的價格算出的有效支撐（綠）與壓力（紅），上下各取最近 2 區（強度中以上或至少一次有效測試），點色帶可看強度${SZ.note?\"（\"+SZ.note+\"）\":\"\"}；虛線 K 棒為盤中未收盤。台指期為實際成交價（換月時會跳一次）。${sr.length?`加權指數來自證交所，今日 K 棒與成交金額收盤後才公布，盤中只畫即時點${nk?\"\":\"（K 線資料尚未下載成功，只畫收盤點）\"}。`:\"加權指數資料尚未下載成功。\"}點或滑過 K 線圖任一天，圖下方會顯示當天開高低收、漲跌、振幅、成交量與量比。`;\n}\n/* ---------- 加權指數參考數據：基差走勢、成交金額量比、三大法人現貨、漲跌家數 ---------- */\nlet SPI={at:0,busy:false};\nasync function spotInfoFetch(){   // 法人與漲跌家數每天一筆，過去的日子快取在瀏覽器；30 分鐘內不重抓\n if(SPI.busy||Date.now()-SPI.at<30*60e3)return;SPI.busy=true;\n try{const c=mkLoad(),today=tpeToday(),warn=[],nop=()=>{};\n  await mkDaily(c,\"BFI82U\",c.bfi,7,Market.parseBFI82U,today,warn,nop);await mkDaily(c,\"MI_INDEX\",c.brd,12,Market.parseBreadth,today,warn,nop);\n  lsSet(MK_KEY,c);SPI={at:Date.now(),busy:false,bfi:c.bfi,brd:c.brd,warn};}\n catch(e){SPI={at:Date.now(),busy:false,warn:[\"加權指數參考數據下載失敗：\"+e.message]};}\n renderSpotInfo();\n}\nfunction renderSpotInfo(){\n const t=$(\"sinfo\");if(!t)return;t.innerHTML=\"\";const Z=R&&R.series;if(!Z)return;\n const SK=(SA&&SA.ohlc)||{},SX=(SA&&SA.idx)||{},SM=(SA&&SA.map)||{},spotC=d=>SK[d]?SK[d].c:SX[d]??null,last=Z.dates.length-1;\n // 1. 基差（期貨實際成交價 − 加權指數收盤）\n const bs=[];for(let i=Math.max(0,last-25);i<=last;i++){const d=Z.dates[i],sp=spotC(d),c=Z.close[i]!=null?Z.close[i]-(Z.adj?Z.adj[i]:0):null;if(sp!=null&&c!=null&&!(Z.partialLast&&i===last))bs.push({d,v:c-sp});}\n const liveB=Q&&Q.quote&&Q.spotInfo&&Q.spotInfo.kind===\"即時\"&&isFinite(Q.spot)?Q.quote.price-Q.spot:null,b0=liveB!=null?liveB:bs.length?bs[bs.length-1].v:null;\n if(b0!=null){const avg=(a)=>a.reduce((x,y)=>x+y,0)/a.length,r5=bs.slice(-5).map(x=>x.v),r20=bs.slice(-20).map(x=>x.v);let tr=\"\";\n  if(r5.length>=3&&r20.length>=10){const a5=avg(r5),a20=avg(r20),d=a5-a20;tr=Math.abs(d)<10?\"，近期變化不大\":(a20<0&&d<0)||(a20>0&&d>0)?(a20<0?\"，逆價差擴大中\":\"，正價差擴大中\"):\"，價差收斂中\";}\n  kv(t,\"基差\",`${b0>=0?\"+\":\"\"}${fmt(b0,1)}（${b0>=0?\"正價差\":\"逆價差\"}${liveB!=null?\"，盤中\":\"\"}${tr}）`,b0<0&&/擴大/.test(tr)?\"dn\":b0>0&&/擴大/.test(tr)?\"up\":\"\");}\n else kv(t,\"基差\",\"N/A（缺加權指數資料）\");\n // 2. 成交金額量比（最後一個已公布日 ÷ 前 20 日平均）\n const ad=Object.keys(SM).filter(d=>SM[d]!=null).sort(),la=ad[ad.length-1];\n if(la&&ad.length>=21){const prev=ad.slice(-21,-1).map(d=>SM[d]),avg=prev.reduce((a,b)=>a+b,0)/prev.length,r=SM[la]/avg,tag=r>=1.3?\"放量\":r<=0.8?\"縮量\":r>=1.1?\"略放量\":r<=0.9?\"略縮量\":\"持平\";\n  kv(t,\"成交金額\",`${fmt(SM[la]/1e8,0)} 億（量比 ${r.toFixed(2)}，${tag}；${la.slice(5).replace(\"-\",\"/\")}）`,r>=1.3||r<=0.8?\"warn\":\"\");}\n else kv(t,\"成交金額\",la?`${fmt(SM[la]/1e8,0)} 億（歷史不足，無法算量比）`:\"N/A\");\n // 3. 三大法人現貨買賣超\n const bf=SPI.bfi||{},bd=Object.keys(bf).filter(d=>bf[d]).sort(),yi=v=>v==null?\"—\":`${v>=0?\"+\":\"\"}${fmt(v/1e8,0)} 億`;\n if(bd.length){const l=bf[bd[bd.length-1]],l5=bd.slice(-5),sum=k=>l5.reduce((a,d)=>a+(bf[d][k]||0),0);\n  kv(t,\"外資現貨\",`${yi(l.fini)}（近 ${l5.length} 日 ${yi(sum(\"fini\"))}；${bd[bd.length-1].slice(5).replace(\"-\",\"/\")}）`,l.fini<0&&sum(\"fini\")<0?\"dn\":l.fini>0&&sum(\"fini\")>0?\"up\":\"\");\n  kv(t,\"投信／自營\",`${yi(l.sitc)}／${yi(l.dealer)}`);}\n else kv(t,\"法人現貨\",SPI.at?\"N/A（下載失敗或尚未公布）\":\"下載中…\");\n // 4. 漲跌家數與騰落線\n const br=SPI.brd||{},spotBars=Object.keys(SX).sort().map(d=>({d,c:SX[d]})),BA=Market.breadthAnalysis(br,spotBars);\n if(BA.available){const L=BA.last,S5=BA.series,dl=S5.length>=6?S5[S5.length-1].adl-S5[S5.length-6].adl:null;\n  kv(t,\"漲跌家數\",`${L.up} 漲／${L.down} 跌${L.flat!=null?`／${L.flat} 平`:\"\"}（${BA.date.slice(5).replace(\"-\",\"/\")}）`,L.up>L.down*1.5?\"up\":L.down>L.up*1.5?\"dn\":\"\");\n  kv(t,\"騰落線\",dl==null?\"資料不足\":`近 5 日 ${dl>=0?\"+\":\"\"}${fmt(dl,0)}（${dl>=0?\"上升\":\"下降\"}）${BA.divergence?\"；\"+BA.divergence:\"\"}`,BA.divergence?\"warn\":\"\");}\n else kv(t,\"漲跌家數\",SPI.at?\"N/A（下載失敗或尚未公布）\":\"下載中…\");\n $(\"sinfo_n\").textContent=\"證交所資料，收盤後公布；基差以期貨實際成交價計算。只供參考，不加入評分。\"+((SPI.warn&&SPI.warn.length)?\"　\"+SPI.warn.slice(0,2).join(\"；\"):\"\");\n}\nfunction drawCharts(){drawKline();renderSpotInfo();spotInfoFetch();}\nnew ResizeObserver(()=>drawCharts()).observe($(\"kfig\"));$(\"sdet\").addEventListener(\"toggle\",()=>{if($(\"sdet\").open)drawCharts();});\nfunction renderQuote(){\n const q=Q&&Q.quote,spot=Q&&Q.spot;if(!q)return;setTimeout(drawCharts,0);\n const c=q.ref?q.price-q.ref:0,k=cls(c);\n $(\"pname\").textContent=`${q.name}　${q.symbol}`+(q.yahoo?(S.trustYahoo===false?\"　⚠ Yahoo（未驗證）\":\"　Yahoo 股市\"):Q.fallback?(Q.primary===\"yahoo\"&&!q.fallback?\"　期交所（備援）\":\"　⚠ 備援資料\"):\"\");$(\"px\").textContent=fmt(q.price);$(\"px\").className=\"price \"+k;\n $(\"chg\").textContent=q.ref?`${sgn(c)}${fmt(c)}（${sgn(c)}${(c/q.ref*100).toFixed(2)}%）`:\"\";$(\"chg\").className=\"chg \"+k;\n const t=String(q.time||\"\").padStart(6,\"0\");\n $(\"meta\").textContent=q.yahoo?`Yahoo 股市台指期近一${S.trustYahoo===false?\"（未驗證、不產生正式訊號）\":Q.primary===\"yahoo\"?\"\":\"（期交所連不上時使用）\"} 資料時間 ${q.date.slice(4,6)}/${q.date.slice(6)} ${q.time.slice(0,2)}:${q.time.slice(2,4)}${q.yahooState?\"（\"+q.yahooState+\"）\":\"\"}　更新於 ${Q.fetchedAt||\"—\"}　`:q.fallback?`備援：${q.time===\"050000\"?\"夜盤\":\"日盤\"}收盤價（${q.date.slice(4,6)}/${q.date.slice(6)}），即時行情暫時抓不到　更新於 ${Q.fetchedAt||\"—\"}　`:`${Q.session===\"night\"?\"夜盤\":\"日盤\"}　成交 ${t.slice(0,2)}:${t.slice(2,4)}:${t.slice(4,6)}　更新於 ${Q.fetchedAt}　`;$(\"meta\").textContent+=`${R.meta.barClosed?\"日 K 已收盤\":\"今日 K 未收盤\"}`;\n $(\"o\").textContent=fmt(q.open);$(\"h\").textContent=fmt(q.high);$(\"l\").textContent=fmt(q.low);$(\"r\").textContent=fmt(q.ref);\n const si=Q.spotInfo;$(\"sp\").textContent=fmt(spot,2);$(\"spl\").textContent=si?(si.kind===\"即時\"?\"加權現貨（即時）\":`加權現貨（${si.date?si.date.slice(5).replace(\"-\",\"/\"):\"\"} 收盤）`):\"加權現貨\";\n $(\"bs\").textContent=spot?sgn(q.price-spot)+fmt(q.price-spot,1):\"—\";$(\"bsl\").textContent=si&&si.kind!==\"即時\"?\"基差（現價−該日收盤）\":\"基差\";\n $(\"ba\").textContent=`${fmt(q.bid)} / ${fmt(q.ask)}`;$(\"vo\").textContent=fmt(q.volume);\n}\nfunction renderAdvice(){\n const a=R.advice,tone=a.tone>0.75?\"up\":a.tone<-0.75?\"dn\":\"fl\";\n $(\"sugc\").className=\"card sug \"+tone;$(\"sugt\").className=\"sugt \"+tone;$(\"sugt\").textContent=a.label;$(\"sugw\").textContent=a.why;\n $(\"sprov\").innerHTML=\"\";if(R.provisional)$(\"sprov\").append(el(\"span\",{class:\"tag\",text:\"含暫時訊號\"}));\n const side=a.action===\"short\"||(a.action===\"wait\"&&R.score!=null&&R.score<=S.thresholds.bear&&R.short)?R.short:R.long;\n $(\"splan\").innerHTML=\"\";\n const g=R.scoreStrategy;\n if(g){for(const [l,v] of [[g.basis===\"live\"?\"盤中即時評分\":`收盤評分（${g.closeDate.slice(5).replace(\"-\",\"/\")}）`,g.decisionScore==null?\"—\":sgn(g.decisionScore)+fmt(g.decisionScore,1)],[\"進場 ≥ \",g.entry],[\"出場 < \",g.exit],[\"停損 \",g.stopATR>0?`成交價 − ${g.stopATR}×ATR`:\"不設\"]])$(\"splan\").append(el(\"span\",{},l+\" \",el(\"b\",{text:String(v)})));}\n if(a.live)$(\"sugw\").textContent=a.why+\"。\"+a.live;\n $(\"q1\").textContent=R.trend.label;$(\"q1\").className=cls(R.trend.dir);\n $(\"q1d\").textContent=`總分 ${R.score==null?\"—\":sgn(R.score)+fmt(R.score,1)}，覆蓋率 ${fmt(R.coverage,0)}%`;\n const tm=side?side.timing:null;\n $(\"q2\").textContent=tm?(tm.confirmed?\"已確認\":\"等待確認\"):\"—\";$(\"q2\").className=tm&&tm.confirmed?cls(side.plan.side):\"fl\";$(\"q2d\").textContent=tm?tm.why:\"\";\n const rn=[...R.risk.notes];if(side&&!side.plan.ok)rn.push(side.plan.rr==null?\"無法計算風報比\":`淨風報比 1 : ${fmt(side.plan.rrNet??side.plan.rr,2)} 不足 1 : ${S.rr.min}`);\n $(\"q3\").textContent=rn.length?(R.risk.hot?\"過熱\":R.risk.cold?\"超跌\":R.risk.stale||!R.risk.coverageOk?\"資料不足\":\"留意\"):\"正常\";\n $(\"q3\").className=rn.length?\"dn\":\"fl\";$(\"q3d\").textContent=rn.join(\"；\")||`MA20 乖離百分位 ${fmt(R.risk.bias20Pct,0)}`;\n $(\"conds\").innerHTML=\"\";\n if(side)for(const c of side.conds)$(\"conds\").append(el(\"li\",{},el(\"i\",{class:c.pass?\"up\":\"fl\",text:c.pass?\"✓\":\"✗\"}),el(\"span\",{},c.name+\"：\",c.detail)));\n $(\"condbox\").querySelector(\"summary\").textContent=`進場條件檢查（${side&&side.plan.side<0?\"做空\":\"做多\"}）`;\n if(R.position){$(\"posbox\").classList.remove(\"hide\");$(\"pempty\").classList.add(\"hide\");const p=R.position,m=Positions.PRODUCTS[(curPos()||{}).product]||({TXF:200,MXF:50,TMF:10}[S.product]);\n  $(\"pact\").textContent=p.action;$(\"pact\").className=\"sugt \"+(/停損|出場/.test(p.action)?\"dn\":/轉弱|條件/.test(p.action)?\"warn\":p.action===\"資料過期\"?\"fl\":\"\");\n  $(\"pwhy\").textContent=p.why;$(\"pout\").innerHTML=\"\";\n  if(p.conditions&&p.conditions.length){const ul=el(\"ul\",{class:\"chk\"});for(const c of p.conditions)ul.append(el(\"li\",{},el(\"b\",{class:c.key===\"stopHit\"||c.key===\"exitSignal\"?\"dn\":\"warn\",text:c.label+\"：\"}),el(\"span\",{text:c.why})));$(\"pwhy\").append(ul);}\n  const ps=p.stop;for(const [l,v,c] of [[\"部位\",`${p.side===\"long\"?\"多單\":\"空單\"} ${p.lots} 口`],[\"持倉均價\",fmt(p.avg)],[\"未實現損益（點）\",sgn(p.pnlPts)+fmt(p.pnlPts),cls(p.pnlPts)],[\"未實現損益（元）\",sgn(p.pnlPts)+fmt(p.pnlPts*m*p.lots),cls(p.pnlPts)],\n   ...(ps?[[\"進場 ATR\",ps.atrAtEntry==null?\"缺少\":fmt(ps.atrAtEntry,1)],[\"ATR 來源\",ps.atrSource],[\"原始停損（固定）\",ps.initial==null?\"無法計算\":fmt(ps.initial)],[\"目前停損\",ps.current==null?\"—\":fmt(ps.current)+(ps.trailing?\"（移動停損，只收緊）\":\"\")],...(ps.refTodayATR!=null?[[\"參考：以今日 ATR 估算\",fmt(ps.refTodayATR)+\"（不是原始停損）\",\"warn\"]]:[]),...(ps.rollWarning?[[\"換月\",ps.rollWarning,\"warn\"]]:[])]:[[\"結構停損\",p.structStop==null?\"—\":fmt(p.structStop)],[\"移動停利\",p.trailStop==null?\"—\":fmt(p.trailStop)]])])\n   $(\"pout\").append(el(\"div\",{},l,el(\"b\",{class:c||\"\",text:v})));}\n else{$(\"posbox\").classList.add(\"hide\");$(\"pempty\").classList.remove(\"hide\");}\n}\nfunction renderScore(){\n const sc=R.score;$(\"vd\").textContent=R.trend.label;$(\"vd\").className=\"badge \"+cls(R.trend.dir);\n $(\"score\").textContent=sc==null?\"總分 —\":`總分 ${sgn(sc)}${fmt(sc,1)}`;\n const T=S.thresholds;$(\"vnote\").textContent=`強多 ≥ ${T.strongBull}、偏多 ≥ ${T.bull}、偏空 ≤ ${T.bear}、強空 ≤ ${T.strongBear}　參數 ${pvS(R.meta.paramsVersion)}`;\n $(\"needle\").style.left=(50+(sc||0)/2)+\"%\";\n $(\"covt\").textContent=fmt(R.coverage,0)+\"%\"+(R.risk.coverageOk?\"\":`（低於 ${S.minCoverage}%，不產生正式進場訊號）`);$(\"covb\").style.width=(R.coverage||0)+\"%\";\n const X=R.explain||{},XF=X.factors||{},Qy=R.quality||{};\n $(\"xmeta\").textContent=`資料時間 ${R.meta.dataTime||\"—\"}；收盤基準 ${X.closeDate||\"—\"}；新鮮度 ${({ok:\"正常\",stale:\"過期\",unknown:\"狀態未知\"})[Qy.freshness]||\"—\"}；報價來源 ${Qy.quoteSource||\"—\"}${Qy.historyComplete===false?\"；歷史資料不完整\":\"\"}`;\n let pv=null;try{pv=localStorage.getItem(\"taifex_last_pv\");localStorage.setItem(\"taifex_last_pv\",R.meta.paramsVersion);}catch(e){}\n if(pv&&pv!==R.meta.paramsVersion)$(\"xmeta\").textContent+=`　⚠ 評價參數已變更（${pvS(pv)} → ${pvS(R.meta.paramsVersion)}）：和之前看到的分數比較時，變化可能來自設定而不是行情`;\n const tb=$(\"ftab\");tb.innerHTML=\"\";\n for(const f of R.factors){const tr=tb.insertRow(),a=tr.insertCell(),b=tr.insertCell();\n  const nm=el(\"b\",{text:f.name});const tags=el(\"span\"),xf=XF[f.key];\n  tags.append(el(\"span\",{class:\"tag\",text:`權重 ${f.weight}`}));\n  if(xf&&xf.points!=null)tags.append(el(\"span\",{class:\"tag \"+cls(xf.points),text:`貢獻 ${sgn(xf.points)}${fmt(xf.points,1)} 分`}));\n  if(f.provisional&&f.enabled)tags.append(el(\"span\",{class:\"tag\",text:\"暫時\"}));\n  a.append(nm,tags,el(\"div\",{class:\"note\",text:f.reason}));\n  if(!f.enabled){b.textContent=\"停用\";b.className=\"fl\";}\n  else if(!f.available){b.textContent=\"無資料\";b.className=\"fl\";}\n  else{b.textContent=SCORETXT[String(f.score)];b.className=cls(f.score);}\n }\n const xb=$(\"xbox\");xb.innerHTML=\"\";\n const lst=(t,arr,f)=>{if(!arr||!arr.length)return;xb.append(el(\"h3\",{text:t}));const ul=el(\"ul\",{class:\"chk\"});for(const x of arr)ul.append(el(\"li\",{},el(\"span\",{text:f(x)})));xb.append(ul);};\n const chg=c=>`${c.name}：${c.fromScore==null?\"無資料\":SCORETXT[String(c.fromScore)]} → ${c.toScore==null?\"無資料\":SCORETXT[String(c.toScore)]}（${c.delta==null?\"資料有無改變\":(c.delta>0?\"+\":\"\")+fmt(c.delta,1)+\" 分\"}）`;\n if(X.liveVsClose)lst(`盤中暫時評價 ${sgn(X.liveVsClose.live)}${fmt(X.liveVsClose.live,1)} vs 收盤確認 ${sgn(X.liveVsClose.close)}${fmt(X.liveVsClose.close,1)}：差異來源`,X.liveVsClose.changes.length?X.liveVsClose.changes:[{name:\"沒有因子改變\",fromScore:null,toScore:null,delta:0}],x=>x.name===\"沒有因子改變\"?\"八項因子分數相同\":chg(x));\n if(X.vsPrevClose){const v=X.vsPrevClose;lst(`與前一個收盤評價比較（${X.prevDate} ${sgn(v.from)}${fmt(v.from,1)} → ${X.closeDate} ${sgn(v.to)}${fmt(v.to,1)}，同一組參數）`,v.changes.length?v.changes:[{name:\"無\",delta:0}],x=>x.name===\"無\"?\"八項因子分數都沒變\":chg(x));\n  if(v.renormalized)xb.append(el(\"p\",{class:\"note warn\",text:\"兩天的資料覆蓋率不同，部分變化來自權重重新正規化。\"}));}\n lst(\"支持偏多的因子\",X.supports,x=>`${x.name} +${fmt(x.points,1)} 分：${x.reason}`);\n lst(\"偏空或拖累的因子\",X.against,x=>`${x.name} ${fmt(x.points,1)} 分：${x.reason}`);\n lst(\"風險與資料限制\",X.risks,x=>x);\n if(Qy.renormalization)xb.append(el(\"p\",{class:\"note warn\",text:Qy.renormalization}));\n}\nfunction kv(tb,k,v,c){const tr=tb.insertRow();tr.insertCell().textContent=k;const d=tr.insertCell();d.textContent=v;if(c)d.className=c;}\nfunction renderLevels(){\n const L=R.levels,tb=$(\"lvtab\");tb.innerHTML=\"\";\n kv(tb,\"最近確認前高\",L.lastSwingHigh?`${fmt(L.lastSwingHigh.price)}（${L.lastSwingHigh.date}）`:\"無\");\n kv(tb,\"最近確認前低\",L.lastSwingLow?`${fmt(L.lastSwingLow.price)}（${L.lastSwingLow.date}）`:\"無\");\n {const nv=nearestValid(),av=L.zones&&L.zones.available;   // 與 K 線圖、風報比試算同一套「有效支撐壓力區」\n  kv(tb,\"主要壓力區（有效）\",nv.res?zTxt(nv.res):av?\"上方沒有有效壓力區\":\"無法計算\",\"up\");\n  kv(tb,\"主要支撐區（有效）\",nv.sup?zTxt(nv.sup):av?\"下方沒有有效支撐區\":\"無法計算\",\"dn\");\n  if(nv.cur)kv(tb,\"現價所在區（有效）\",zTxt(nv.cur),\"warn\");}\n kv(tb,\"突破／跌破狀態\",L.breakout.state+(L.liveBreak?`；${L.liveBreak}`:\"\"),L.breakout.state===\"突破前高\"?\"up\":L.breakout.state===\"跌破前低\"?\"dn\":\"\");\n kv(tb,`ATR(${S.atr.n})`,fmt(L.atr,1)+\" 點\");\n kv(tb,\"Pivot 確認\",`左右各 ${L.pivotLookback} 根，右側 K 線收完才確認`);\n}\n\n\n/* ---------- 支撐壓力整合 ---------- */\nfunction renderZones(){\n const Z=R.levels.zones,box=$(\"zbox\");box.innerHTML=\"\";$(\"zcmp\").innerHTML=\"\";\n if(!Z||!Z.available){box.append(el(\"p\",{class:\"fl\",text:\"無資料：\"+(Z&&Z.reason||\"引擎未載入\")}));$(\"znote\").textContent=\"\";return;}\n const zone=z=>{const c=z.type===\"resistance\"?\"up\":z.type===\"support\"?\"dn\":\"warn\";\n  const d=el(\"details\",{class:\"zn\"});\n  d.append(el(\"summary\",{},el(\"b\",{class:c,text:`${z.label} ${fmt(z.lo)}${z.hi!==z.lo?\"～\"+fmt(z.hi):\"\"}`}),el(\"span\",{class:\"note\",text:z.type===\"current\"?\"　現價在區間內\":`　距現價 ${fmt(z.dist)} 點（${fmt(z.distPct,2)}%，${fmt(z.distATR,2)} ATR）`}),\n   el(\"span\",{class:\"pill\"+(z.strength>=60?\" s3\":\"\"),text:`強度 ${z.strength}（${z.strengthLabel}）`})));\n  const t=el(\"table\",{class:\"zt\"});\n  kv(t,\"中心價\",fmt(z.center,1));kv(t,\"獨立來源\",`${z.independent} 類：${z.groups.join(\"、\")}`);\n  kv(t,\"來源明細\",z.sources.map(x=>`${x.label} ${fmt(x.price)}${x.date?`（${x.date}）`:\"\"}`).join(\"；\"));\n  kv(t,\"歷史測試\",`${z.tests} 次，其中有效 ${z.effectiveTests} 次${z.lastTest?`；最近 ${z.lastTest}`:\"\"}`);\n  kv(t,\"平均反應幅度\",z.avgReactATR==null?\"—\":z.avgReactATR+\" ATR\");kv(t,\"量能確認\",z.volConfirm);\n  if(z.status)kv(t,\"突破／跌破／回測\",z.status,/突破|站回/.test(z.status)?\"up\":\"dn\");\n  const sp=z.strengthParts;kv(t,\"強度組成\",`來源 ${sp.indep}＋測試 ${sp.tests}＋近期 ${sp.recency}＋反應 ${sp.reaction}＋量能 ${sp.volume}`);\n  d.append(t);return d;};\n box.append(el(\"p\",{class:\"note\",text:`參考價 ${fmt(Z.refPrice)}，ATR ${fmt(Z.atr,1)}，${Z.candidates} 個候選價位合併（距離 ≤ ${Z.mergeATR}×ATR）。點區間看來源與測試紀錄。`}));\n [...Z.resistances.slice(0,4)].reverse().forEach(z=>box.append(zone(z)));\n if(Z.current)box.append(zone(Z.current));\n box.append(el(\"div\",{class:\"note\",text:`── 現價 ${fmt(Z.refPrice)} ──`,style:\"text-align:center;margin:6px 0\"}));\n Z.supports.slice(0,4).forEach(z=>box.append(zone(z)));\n if(Z.volumeProfile){const v=Z.volumeProfile;box.append(el(\"p\",{class:\"note\",text:`成交量分布（${v.real?\"實際分價量\":\"日 K 估算、低精度\"}）：POC ${fmt(v.poc)}、VAH ${fmt(v.vah)}、VAL ${fmt(v.val)}${v.lvn.length?`；低量區 ${v.lvn.slice(0,4).map(x=>fmt(x)).join(\"、\")}`:\"\"}。${v.note}；成交密集區不等於必然有效的支撐壓力。`}));}\n // 比較\n const ZP=R.levels.zonePlan,t=el(\"table\",{class:\"zt\"});\n const row=(name,o,n,c)=>kv(t,name,`${o}　→　${n}`,c||\"\");\n for(const [side,old,nw] of [[\"做多\",R.long&&R.long.plan&&(R.long.plan.pivot||R.long.plan),ZP&&ZP.long],[\"做空\",R.short&&R.short.plan&&(R.short.plan.pivot||R.short.plan),ZP&&ZP.short]]){\n  if(!nw)continue;const h=t.insertRow().insertCell();h.colSpan=2;h.textContent=side+\"（整合前 → 整合後）\";h.style.fontWeight=\"700\";\n  row(\"停損\",old?fmt(old.stop):\"—\",fmt(nw.stop));row(\"風險（點）\",old?fmt(old.risk):\"—\",fmt(nw.risk));\n  row(\"第一目標\",old?fmt(old.target):\"—\",fmt(nw.target1)+(nw.t1Estimated?\"（ATR 推估）\":\"\"));row(\"第二目標\",\"—\",nw.target2==null?\"—\":fmt(nw.target2));\n  row(\"風報比\",old&&old.rr!=null?\"1 : \"+old.rr:\"—\",nw.rr1==null?\"—\":`1 : ${nw.rr1}${nw.rr2!=null?`（第二目標 1 : ${nw.rr2}）`:\"\"}`,nw.rr1!=null&&nw.rr1>=ZP.minRR?\"up\":\"fl\");\n  kv(t,\"扣成本後風報比\",nw.rr1Net==null?\"—\":`1 : ${fmt(nw.rr1Net,2)}${nw.rr2Net!=null?`（第二目標 1 : ${fmt(nw.rr2Net,2)}）`:\"\"}`);\n  kv(t,\"微台每口預估損失\",nw.lossPerLotTMF==null?\"—\":fmt(nw.lossPerLotTMF)+\" 元（含來回成本）\");\n  if(nw.tooClose)kv(t,\"提醒\",nw.tooClose,\"warn\");\n  kv(t,\"整合後停損依據\",nw.stopWhy);kv(t,\"整合後目標依據\",`第一：${nw.t1Why}；第二：${nw.t2Why}`);}\n $(\"zcmp\").append(t,el(\"p\",{class:\"note\",text:`成本：${ZP.cost.note}，約 ${ZP.cost.points} 點／口（${ZP.cost.product}）。整合後的計畫只供比較，綜合建議與三種策略目前仍用原本的 Pivot 規則；目標一律取最近的區間，不會為了湊到 1 : ${ZP.minRR} 改用更遠的目標。`}));\n $(\"znote\").textContent=Z.note+(Z.missing.length?\"缺少：\"+Z.missing.join(\"、\")+\"。\":\"\");\n}\n\n/* ---------- 均線扣抵 ---------- */\nfunction buildFutInputs(){\n const box=$(\"futin\");box.innerHTML=\"\";const n=S.deduction.days;\n if(!FUT||FUT.length!==n)FUT=Array(n).fill(null);\n const it=R&&R.deduction.items.find(x=>x.ok);\n for(let k=0;k<n;k++){const id=\"fut\"+k,d=it?it.rows[k].date.slice(5):`第 ${k+1} 日`;\n  const inp=el(\"input\",{id,type:\"number\",inputmode:\"decimal\",step:\"any\",placeholder:fmt(R?R.price:null)});\n  if(FUT[k]!=null)inp.value=FUT[k];\n  inp.addEventListener(\"input\",()=>{FUT[k]=nz(inp.value);rerun();});\n  box.append(el(\"div\",{},el(\"label\",{for:id,text:d}),inp));}\n}\n$(\"futreset\").onclick=()=>{FUT=null;buildFutInputs();run();};\nfunction renderDed(){\n const D=R.deduction;$(\"dbasis\").textContent=`基準：${D.basis}。假設價：${D.assumed.map(v=>fmt(v)).join(\"、\")}。`;\n if(!$(\"futin\").children.length||$(\"futin\").children.length!==S.deduction.days)buildFutInputs();\n else for(let k=0;k<S.deduction.days;k++){$(\"fut\"+k).placeholder=fmt(R.price);$(\"futin\").children[k].firstChild.textContent=D.items.find(x=>x.ok)?D.items.find(x=>x.ok).rows[k].date.slice(5):\"\";}\n const s=$(\"dsum\");s.innerHTML=\"\";\n const hd=s.insertRow();for(const h of [\"均線\",\"目前\",\"方向\",\"次日扣抵\",\"現價−扣抵\",\"維持上揚需收盤 >\",\"預估轉折\"])hd.append(el(\"th\",{text:h}));\n for(const it of D.items){const tr=s.insertRow();dkBind(tr,\"ma\"+it.N);\n  if(!it.ok){tr.insertCell().textContent=\"MA\"+it.N;const c=tr.insertCell();c.colSpan=6;c.textContent=it.reason;continue;}\n  const cells=[[\"MA\"+it.N],[fmt(it.ma,1)],[DIRTXT[it.dir],cls(it.dir)],[fmt(it.nextDeduct)],[`${sgn(it.gap)}${fmt(it.gap)}（${sgn(it.gapPct)}${fmt(Math.abs(it.gapPct)<0.005?0:it.gapPct,2)}%）`,cls(it.gap)],[fmt(it.minCloseUp)],[it.turn?`${it.turn.date.slice(5)} 轉${DIRTXT[it.turn.to]}`:\"5 日內無\",it.turn?cls(it.turn.to):\"fl\"]];\n  for(const [t,c] of cells){const td=tr.insertCell();td.textContent=t;if(c)td.className=c;}}\n $(\"dcross\").innerHTML=\"\";\n $(\"dcross\").append(warnBox(D.crosses.map(x=>`潛在${x.type===\"golden\"?\"黃金\":\"死亡\"}交叉：MA${x.fast} 可能在 ${x.date}（第 ${x.k} 個交易日）${x.type===\"golden\"?\"上穿\":\"下穿\"} MA${x.slow}（以假設價推演）`)));\n const tb=$(\"dtab\");tb.innerHTML=\"\";const ok=D.items.filter(x=>x.ok);\n if(ok.length){const hr=tb.insertRow();hr.append(el(\"th\",{text:\"日期\"}));for(const r of ok[0].rows)hr.append(el(\"th\",{text:r.date.slice(5)}));\n  const pr=tb.insertRow();pr.insertCell().textContent=\"假設收盤\";for(const r of ok[0].rows)pr.insertCell().textContent=fmt(r.price);\n  for(const it of ok){const a=tb.insertRow(),b=tb.insertRow();dkBind(a,\"ma\"+it.N);dkBind(b,\"ma\"+it.N);a.insertCell().textContent=`MA${it.N} 扣抵`;b.insertCell().textContent=`MA${it.N} 預估`;\n   for(const r of it.rows){a.insertCell().textContent=fmt(r.deduct);const c=b.insertCell();c.textContent=fmt(r.ma,1);c.className=cls(r.dir);}}}\n drawDed();\n}\nfunction drawDed(){\n const s=$(\"dchart\");if(!R){s.innerHTML=\"\";return;}\n const W=s.clientWidth,Hh=s.clientHeight;if(!W||!Hh)return;\n const items=R.deduction.items.filter(x=>x.ok),flat=S.deduction.flatPct;if(!items.length){s.innerHTML=\"\";return;}\n const nA=Math.max(...items.map(i=>i.hist.length)),nF=items[0].rows.length,N=nA+nF,RP=46;\n const x=i=>8+i/(N-1)*(W-RP-16);\n const vals=items.flatMap(i=>[...i.hist.filter(v=>v!=null),...i.rows.map(r=>r.ma)]);let hi=Math.max(...vals),lo=Math.min(...vals);if(hi===lo){hi+=1;lo-=1;}\n const pad=(hi-lo)*.08;hi+=pad;lo-=pad;const y=v=>10+(hi-v)/(hi-lo)*(Hh-30);\n const col=(a,b)=>{const p=(b-a)/a*100;return p>flat?\"var(--up)\":p<-flat?\"var(--dn)\":\"var(--flat)\";};\n let out=yGrid(8,W-RP-8,10,Hh-20,lo,hi,4,{side:\"left\"})+`<line x1=\"${x(nA-1).toFixed(1)}\" x2=\"${x(nA-1).toFixed(1)}\" y1=\"6\" y2=\"${Hh-18}\" stroke=\"var(--line)\" stroke-dasharray=\"2 3\"/><text x=\"${(x(nA-1)+4).toFixed(1)}\" y=\"${Hh-6}\" font-size=\"11\" fill=\"var(--mut)\">今天 → 預估</text>`;\n for(const it of items){const off=nA-it.hist.length,pts=[...it.hist.map((v,i)=>[off+i,v]),...it.rows.map((r,k)=>[nA-1+k+1,r.ma])];\n  out+=`<g data-k=\"ma${it.N}\">`;for(let j=1;j<pts.length;j++){const [i0,v0]=pts[j-1],[i1,v1]=pts[j];if(v0==null||v1==null)continue;\n   out+=`<line x1=\"${x(i0).toFixed(1)}\" y1=\"${y(v0).toFixed(1)}\" x2=\"${x(i1).toFixed(1)}\" y2=\"${y(v1).toFixed(1)}\" stroke=\"${col(v0,v1)}\" stroke-width=\"2\"${i1>=nA?' stroke-dasharray=\"5 4\"':\"\"} stroke-linecap=\"round\"/>`;}\n  const last=pts[pts.length-1];out+=`<text x=\"${(x(last[0])+5).toFixed(1)}\" y=\"${(y(last[1])+4).toFixed(1)}\" font-size=\"11\" fill=\"var(--ink)\">MA${it.N}</text>`;out+=`</g>`;}\n s.innerHTML=out;yHover(s,[{x0:8,x1:W-RP-8,y0:10,y1:Hh-20,lo,hi,side:\"left\"}]);\n // 點選或滑過某一天：實際日顯示當天均線、方向與扣抵值；預估日顯示假設收盤下的推演\n s._dc={nA,nF,N,x,W,RP,Hh,items};\n chartNav(s,d=>{const c=s._dc;if(!c)return;s._sel=s._sel==null?0:Math.max(-(c.nA-1),Math.min(c.nF,s._sel+d));dkSel();});\n if(!s._dcBound){s._dcBound=1;s.style.touchAction=\"pan-y\";\n  const pick=ev=>{const c=s._dc;if(!c)return;const r=s.getBoundingClientRect(),px=ev.clientX-r.left,st=(c.W-c.RP-16)/(c.N-1);s._sel=Math.max(0,Math.min(c.N-1,Math.round((px-8)/st)))-(c.nA-1);dkSel();};\n  s.addEventListener(\"pointerdown\",e=>{s._drag=1;pick(e);});s.addEventListener(\"pointermove\",e=>{if(s._drag||e.pointerType===\"mouse\")pick(e);});\n  [\"pointerup\",\"pointercancel\",\"pointerleave\"].forEach(t=>s.addEventListener(t,()=>{s._drag=0;}));\n  s.addEventListener(\"mouseover\",e=>{const g=e.target.closest&&e.target.closest(\"[data-k]\");if(g)dkHL(g.dataset.k);});s.addEventListener(\"mouseout\",e=>{if(e.target.closest&&e.target.closest(\"[data-k]\"))dkHL(null);});}\n dkSel();\n}\n/* 均線扣抵圖的凸顯：滑過凸顯某一條均線，點一下固定，再點一下取消 */\nlet DKSEL=null;\nfunction dkHL(k){const on=k!=null?k:DKSEL,s=$(\"dchart\");if(!s)return;\n s.querySelectorAll(\"g[data-k]\").forEach(g=>{const me=on!=null&&g.dataset.k===on;g.style.opacity=on==null||me?\"\":\".15\";g.querySelectorAll(\"line\").forEach(l=>l.setAttribute(\"stroke-width\",me?\"3.6\":\"2\"));const t=g.querySelector(\"text\");if(t)t.style.fontWeight=me?\"700\":\"\";if(me)g.parentNode.appendChild(g);});\n document.querySelectorAll(\"#dsum tr[data-k],#dtab tr[data-k],#dkinfo tr[data-k]\").forEach(e=>{const me=on!=null&&e.dataset.k===on;e.style.fontWeight=me?\"700\":\"\";e.style.opacity=on==null||me?\"\":\".45\";e.style.background=me?\"var(--bg)\":\"\";});}\nfunction dkBind(e,k){e.dataset.k=k;e.style.cursor=\"pointer\";e.addEventListener(\"mouseenter\",()=>dkHL(k));e.addEventListener(\"mouseleave\",()=>dkHL(null));e.addEventListener(\"click\",()=>{DKSEL=DKSEL===k?null:k;dkHL(null);});}\n/** s._sel：0＝今天，負數＝過去第幾天，正數＝預估第幾天；沒選時顯示今天 */\nfunction dkSel(){\n const s=$(\"dchart\"),c=s&&s._dc;if(!c||!R)return;const Z=R.series,n=Z.close.length,flat=S.deduction.flatPct;\n let off=s._sel==null?0:Math.max(-(c.nA-1),Math.min(c.nF,s._sel));\n const ns=\"http://www.w3.org/2000/svg\";let ln=s.querySelector(\".dk-x\");if(!ln){ln=document.createElementNS(ns,\"line\");ln.setAttribute(\"class\",\"dk-x\");ln.setAttribute(\"stroke\",\"var(--mut)\");ln.setAttribute(\"stroke-dasharray\",\"3 3\");ln.setAttribute(\"pointer-events\",\"none\");s.append(ln);}\n const X=c.x(c.nA-1+off).toFixed(1);ln.setAttribute(\"x1\",X);ln.setAttribute(\"x2\",X);ln.setAttribute(\"y1\",6);ln.setAttribute(\"y2\",c.Hh-18);ln.style.display=s._sel==null?\"none\":\"\";\n let box=$(\"dkinfo\");if(!box){box=el(\"div\",{class:\"ccinfo\",id:\"dkinfo\"});afterFig($(\"dfig\"),box);}\n const fut=off>0,i=n-1+off,a=!fut&&Z.adj?Z.adj[i]||0:0,P=v=>v==null?null:v-a,c2=v=>v==null?\"\":v>0?\"up\":v<0?\"dn\":\"fl\";\n const date=fut?c.items[0].rows[off-1].date:Z.dates[i],px=fut?c.items[0].rows[off-1].price:P(Z.close[i]);\n box.innerHTML=\"\";box.append(el(\"div\",{class:\"cch\",text:fut?`${date}（預估第 ${off} 日，假設收盤 ${fmt(px)}）`:`${date}${i===n-1&&Z.partialLast?\"（盤中，尚未收盤）\":\"\"}　收盤 ${fmt(px)}${s._sel==null?\"　今天；點圖上任一天可查看\":\"\"}`}));\n const t=el(\"table\",{class:\"num\"});const hr=t.insertRow();for(const h of [\"均線\",\"數值\",\"方向\",\"當天扣抵\",\"收盤−扣抵\"])hr.append(el(\"th\",{text:h}));\n for(const it of c.items){const tr=t.insertRow();dkBind(tr,\"ma\"+it.N);let m,dir,ded;\n  if(fut){const r=it.rows[off-1];m=r.ma;dir=r.dir;ded=r.deduct;}\n  else{const ma=smaArr(Z.close,it.N);m=ma[i]!=null?P(ma[i]):null;dir=ma[i]!=null&&ma[i-1]!=null?((ma[i]-ma[i-1])/ma[i-1]*100>flat?1:(ma[i]-ma[i-1])/ma[i-1]*100<-flat?-1:0):null;ded=i-it.N>=0&&Z.close[i-it.N]!=null?P(Z.close[i-it.N]):null;}\n  const g=px!=null&&ded!=null?px-ded:null;\n  for(const [v,cl] of [[\"MA\"+it.N],[m==null?\"資料不足\":fmt(m,1)],[dir==null?\"—\":DIRTXT[dir],dir==null?\"\":cls(dir)],[ded==null?\"—\":fmt(ded)],[g==null?\"—\":`${sgn(g)}${fmt(g)}`,c2(g)]]){const td=tr.insertCell();td.textContent=v;if(cl)td.className=cl;}}\n box.append(t);\n box.append(el(\"div\",{class:\"note\",text:fut?\"預估值以上方輸入的假設收盤價推演，不代表實際未來價格；收盤高於扣抵值，均線就會往上。\":\"方向是當天均線與前一天相比；扣抵值是當天算均線時被移出的那一根收盤。\"+(a?\"價格已換算為當天合約的實際價格。\":\"\")}));\n dkHL(null);\n}\n\n/* ---------- 技術指標 ---------- */\nconst MAC={5:\"#e09b00\",10:\"#2f7de1\",20:\"#9b51e0\",60:\"#0a9e9e\"};\nfunction drawMain(){\n const s=$(\"chart\");if(!R){s.innerHTML=\"\";return;}\n const W=s.clientWidth,Hh=s.clientHeight;if(!W||!Hh)return;const Z=R.series;\n const n=Z.close.length,N=Math.min(W<520?60:100,n),st=n-N,RP=W<520?42:52,pH=Math.round(Hh*.66),mT=pH+14,mH=Hh-mT-4;\n const x=i=>(i-st+.5)/N*(W-RP);\n const win=a=>a.slice(st).filter(v=>v!=null);\n const all=[...win(Z.close),...win(Z.upper),...win(Z.lower),...[5,10,20,60].flatMap(k=>win(Z.ma[k]))];\n let hi=Math.max(...all),lo=Math.min(...all);if(hi===lo){hi+=1;lo-=1;}\n const y=v=>8+(hi-v)/(hi-lo)*(pH-16);\n const path=(a,yf)=>{let d=\"\",pen=false;for(let i=st;i<n;i++){const v=a[i];if(v==null){pen=false;continue;}d+=(pen?\"L\":\"M\")+x(i).toFixed(1)+\" \"+yf(v).toFixed(1);pen=true;}return d;};\n const pts=[];for(let i=st;i<n;i++)if(Z.upper[i]!=null)pts.push(i);\n const band=pts.length>1?`<path d=\"M${pts.map(i=>x(i).toFixed(1)+\" \"+y(Z.upper[i]).toFixed(1)).join(\"L\")}L${pts.slice().reverse().map(i=>x(i).toFixed(1)+\" \"+y(Z.lower[i]).toFixed(1)).join(\"L\")}Z\" fill=\"currentColor\" opacity=\".08\" data-k=\"boll\"/>`:\"\";\n const mx=Math.max(1e-9,...[Z.hist,Z.dif,Z.signal].flatMap(a=>a.slice(st).filter(v=>v!=null).map(Math.abs)));\n const ym=v=>mT+mH/2-v/mx*(mH/2-2),bwid=Math.max(1,(W-RP)/N*.6);\n let bars=`<g data-k=\"hist\">`;if(Z.macdOk)for(let i=st;i<n;i++){const v=Z.hist[i];if(v==null)continue;const y0=ym(0),y1=ym(v);bars+=`<rect x=\"${(x(i)-bwid/2).toFixed(1)}\" y=\"${Math.min(y0,y1).toFixed(1)}\" width=\"${bwid.toFixed(1)}\" height=\"${Math.max(.5,Math.abs(y1-y0)).toFixed(1)}\" fill=\"${v>=0?\"var(--up)\":\"var(--dn)\"}\" opacity=\".75\"/>`;}bars+=\"</g>\";\n const ticks=yGrid(0,W-RP,8,pH-8,lo,hi,4)+(Z.macdOk?yGrid(0,W-RP,ym(mx),ym(-mx),-mx,mx,2):\"\");\n s.innerHTML=`${ticks}<line x1=\"0\" x2=\"${W-RP}\" y1=\"${pH+6}\" y2=\"${pH+6}\" stroke=\"var(--line)\"/>${band}\n <path d=\"${path(Z.upper,y)}\" fill=\"none\" stroke=\"var(--mut)\" stroke-width=\"1\" stroke-dasharray=\"3 3\" data-k=\"boll\"/><path d=\"${path(Z.lower,y)}\" fill=\"none\" stroke=\"var(--mut)\" stroke-width=\"1\" stroke-dasharray=\"3 3\" data-k=\"boll\"/>\n ${[5,10,20,60].map(k=>`<path d=\"${path(Z.ma[k],y)}\" fill=\"none\" stroke=\"${MAC[k]}\" stroke-width=\"1.4\" data-k=\"ma${k}\"/>`).join(\"\")}\n <path d=\"${path(Z.close,y)}\" fill=\"none\" stroke=\"var(--ink)\" stroke-width=\"2\" data-k=\"c\"/>\n <circle cx=\"${x(n-1).toFixed(1)}\" cy=\"${y(Z.close[n-1]).toFixed(1)}\" r=\"3.5\" fill=\"${Z.partialLast?\"var(--bg)\":\"var(--ink)\"}\" stroke=\"var(--ink)\" stroke-width=\"1.5\"/>\n <line x1=\"0\" x2=\"${W-RP}\" y1=\"${ym(0).toFixed(1)}\" y2=\"${ym(0).toFixed(1)}\" stroke=\"var(--line)\"/>${bars}\n ${Z.macdOk?`<path d=\"${path(Z.dif,ym)}\" fill=\"none\" stroke=\"var(--ink)\" stroke-width=\"1.3\" data-k=\"dif\"/><path d=\"${path(Z.signal,ym)}\" fill=\"none\" stroke=\"#e8590c\" stroke-width=\"1.3\" data-k=\"sig\"/>`:\"\"}\n <text x=\"4\" y=\"${mT+10}\" font-size=\"11\" fill=\"var(--mut)\">MACD</text>`;\n $(\"legend\").innerHTML=`<span data-k=\"c\"><i style=\"background:var(--ink)\"></i>收盤${Z.partialLast?\"（空心點＝未收盤）\":\"\"}</span>${[5,10,20,60].map(k=>`<span data-k=\"ma${k}\"><i style=\"background:${MAC[k]}\"></i>MA${k}</span>`).join(\"\")}<span data-k=\"boll\"><i style=\"border-top:1px dashed var(--mut);height:0\"></i>布林上下軌</span><span data-k=\"dif\"><i style=\"background:var(--ink)\"></i>DIF</span><span data-k=\"sig\"><i style=\"background:#e8590c\"></i>MACD 訊號線</span><span data-k=\"hist\"><i style=\"background:var(--up)\"></i>柱狀體</span>`;\n $(\"legend\").querySelectorAll(\"[data-k]\").forEach(e=>{e.style.cursor=\"pointer\";tcBind(e,e.dataset.k);});\n // 點選或滑過某一天：十字線＋下方顯示當天的收盤、均線、布林、MACD；重畫時保留選取的日期\n s._tc={st,n,N,x,W,RP,Hh,pH,y,ym,Z};s._yStart=Z.close[n-1];\n chartNav(s,d=>{const c=s._tc;if(!c)return;let i=c.Z.dates.indexOf(s._sel);i=i<c.st?c.n-1:Math.max(c.st,Math.min(c.n-1,i+d));s._sel=c.Z.dates[i];tcSel();});\n yHover(s,[{x0:0,x1:W-RP,y0:8,y1:pH-8,lo,hi},Z.macdOk?{x0:0,x1:W-RP,y0:ym(mx),y1:ym(-mx),lo:-mx,hi:mx,f:v=>fmt(v,1)}:null]);\n if(!s._tcBound){s._tcBound=1;s.style.touchAction=\"pan-y\";\n  const pick=ev=>{const c=s._tc;if(!c)return;const r=s.getBoundingClientRect(),px=ev.clientX-r.left;if(px>c.W-c.RP+2)return;const k=Math.max(0,Math.min(c.N-1,Math.floor(px/((c.W-c.RP)/c.N))));s._sel=c.Z.dates[c.st+k];tcSel();};\n  s.addEventListener(\"pointerdown\",e=>{s._drag=1;pick(e);});s.addEventListener(\"pointermove\",e=>{if(s._drag||e.pointerType===\"mouse\")pick(e);});\n  [\"pointerup\",\"pointercancel\",\"pointerleave\"].forEach(t=>s.addEventListener(t,()=>{s._drag=0;}));\n  s.addEventListener(\"mouseover\",e=>{const k=e.target.closest&&e.target.closest(\"[data-k]\");if(k)tcHL(k.dataset.k);});s.addEventListener(\"mouseout\",e=>{if(e.target.closest&&e.target.closest(\"[data-k]\"))tcHL(null);});}\n tcSel();tcHL(null);\n}\n/* 技術指標圖的凸顯：key＝c、ma5/10/20/60、boll、dif、sig、hist，或 macd（DIF＋訊號＋柱）。滑過凸顯，點一下固定，再點一下取消 */\nlet TCSEL=null;\nconst tcMatch=(key,on)=>on===\"macd\"?/^(dif|sig|hist)$/.test(key):key===on;\nfunction tcHL(k){const on=k!=null?k:TCSEL,s=$(\"chart\");if(!s)return;\n s.querySelectorAll(\"[data-k]\").forEach(p=>{const me=on!=null&&tcMatch(p.dataset.k,on);if(p.dataset.w==null)p.dataset.w=p.getAttribute(\"stroke-width\")||\"\";\n  const op0=p.getAttribute(\"opacity\");p.style.opacity=on==null||me?\"\":op0?String(op0*.4):p.dataset.k===\"c\"?\".35\":\".12\";if(p.dataset.w)p.setAttribute(\"stroke-width\",me?(+p.dataset.w+1.6).toFixed(1):p.dataset.w);if(me&&p.tagName===\"path\"&&p.getAttribute(\"fill\")===\"none\")p.parentNode.appendChild(p);});\n document.querySelectorAll(\"#legend [data-k],#tcinfo [data-k],#itab tr[data-k]\").forEach(e=>{const me=on!=null&&(tcMatch(e.dataset.k,on)||e.dataset.k===on||(e.dataset.k===\"macd\"&&/^(dif|sig|hist)$/.test(on)));\n  e.style.fontWeight=me?\"700\":\"\";e.style.opacity=on==null||me?\"\":\".45\";if(e.tagName===\"TR\")e.style.background=me?\"var(--bg)\":\"\";});}\nfunction tcBind(e,k){e.addEventListener(\"mouseenter\",()=>tcHL(k));e.addEventListener(\"mouseleave\",()=>tcHL(null));e.addEventListener(\"click\",()=>{TCSEL=TCSEL===k?null:k;tcHL(null);});}\n/** 選取日的指標數值；價格類（收盤、均線、布林）換算回當天合約的實際價格，帶寬沿用回溯調整序列（與上方表格一致） */\nfunction tcSel(){\n const s=$(\"chart\"),c=s&&s._tc;if(!c)return;const Z=c.Z;let i=Z.dates.indexOf(s._sel);if(i<c.st)i=c.n-1;const sel=i!==c.n-1||!!s._sel;\n const ns=\"http://www.w3.org/2000/svg\";let ln=s.querySelector(\".tc-x\");if(!ln){ln=document.createElementNS(ns,\"line\");ln.setAttribute(\"class\",\"tc-x\");ln.setAttribute(\"stroke\",\"var(--mut)\");ln.setAttribute(\"stroke-dasharray\",\"3 3\");ln.setAttribute(\"pointer-events\",\"none\");s.append(ln);}\n const X=c.x(i).toFixed(1);ln.setAttribute(\"x1\",X);ln.setAttribute(\"x2\",X);ln.setAttribute(\"y1\",4);ln.setAttribute(\"y2\",c.Hh-2);ln.style.display=s._sel?\"\":\"none\";\n let box=$(\"tcinfo\");if(!box){box=el(\"div\",{class:\"ccinfo\",id:\"tcinfo\"});afterFig($(\"fig\"),box);}\n const a=Z.adj?Z.adj[i]||0:0,P=v=>v==null?null:v-a,cl=P(Z.close[i]),pv=i>0&&Z.close[i-1]!=null?Z.close[i-1]-(Z.adj?Z.adj[i]||0:0):null,ch=cl!=null&&pv!=null?cl-pv:null;\n const c2=v=>v==null?\"\":v>0?\"up\":v<0?\"dn\":\"fl\",pct=(v,d=2)=>v==null?\"—\":`${sgn(v)}${v.toFixed(d)}%`;\n const cells=[[\"c\",\"收盤\",fmt(cl),c2(ch)],[\"c\",\"漲跌\",ch==null?\"—\":`${sgn(ch)}${fmt(ch)}（${pct(ch/pv*100)}）`,c2(ch)]];\n for(const k of [5,10,20,60]){const m=P(Z.ma[k][i]),b=m&&cl!=null?(cl/m-1)*100:null;cells.push([`ma${k}`,`MA${k}（乖離）`,m==null?\"資料不足\":`${fmt(m,1)}（${pct(b)}）`,c2(b)]);}\n const u=Z.upper[i],l=Z.lower[i];\n if(u!=null&&l!=null){const bw=(u-l)/((u+l)/2)*100,j=i-5,bw5=j>=0&&Z.upper[j]!=null&&Z.lower[j]!=null?(Z.upper[j]-Z.lower[j])/((Z.upper[j]+Z.lower[j])/2)*100:null,pb=u>l&&Z.close[i]!=null?(Z.close[i]-l)/(u-l)*100:null;\n  cells.push([\"boll\",\"布林上／下軌\",`${fmt(P(u))}～${fmt(P(l))}`],[\"boll\",\"布林帶寬\",`${bw.toFixed(2)}%${bw5==null?\"\":bw<bw5?\"，收窄中\":bw>bw5?\"，擴張中\":\"，持平\"}`],[\"boll\",\"%b（帶內位置）\",pb==null?\"—\":`${pb.toFixed(0)}%${pb>100?\"，突破上軌\":pb<0?\"，跌破下軌\":\"\"}`]);}\n else cells.push([\"boll\",\"布林\",\"資料不足\"]);\n if(Z.macdOk&&Z.dif[i]!=null){const h=Z.hist[i],hp=i>0?Z.hist[i-1]:null;\n  cells.push([\"dif\",\"DIF\",fmt(Z.dif[i],1),c2(Z.dif[i])],[\"sig\",\"訊號線\",fmt(Z.signal[i],1),c2(Z.signal[i])],[\"hist\",\"柱\",`${sgn(h)}${fmt(h,1)}${hp==null?\"\":Math.abs(h)>Math.abs(hp)?(h>=0?\"，紅柱放大\":\"，綠柱放大\"):(h>=0?\"，紅柱縮小\":\"，綠柱縮小\")}`,c2(h)]);}\n box.innerHTML=\"\";box.append(el(\"div\",{class:\"cch\",text:`${Z.dates[i]}${i===c.n-1&&Z.partialLast?\"（盤中，尚未收盤）\":\"\"}${s._sel?\"\":\"　最新一天；點圖上任一天可查看\"}`}));\n const g=el(\"div\",{class:\"ccg\"});for(const [k,lab,v,cl2] of cells){const d=el(\"div\",{},el(\"span\",{text:lab}),el(\"b\",{class:cl2||\"\",text:v}));d.dataset.k=k;d.style.cursor=\"pointer\";tcBind(d,k);g.append(d);}box.append(g);\n if(a)box.append(el(\"div\",{class:\"note\",text:\"價格已換算為當天合約的實際價格；圖上的線是換月回溯調整後的連續序列\"}));\n tcHL(null);\n}\nfunction renderInd(){\n const I=R.indicators,t=$(\"itab\");t.innerHTML=\"\";\n const hd=t.insertRow();for(const h of [\"項目\",\"數值\",\"乖離／狀態\",`${S.pctDays} 日百分位`])hd.append(el(\"th\",{text:h}));\n const row=(a,b,c,d,k,hk)=>{const tr=t.insertRow();if(hk){tr.dataset.k=hk;tr.style.cursor=\"pointer\";tcBind(tr,hk);}for(const [v,cl] of [[a],[b],[c,k],[d]]){const td=tr.insertCell();td.textContent=v;if(cl)td.className=cl;}};\n for(const m of I.ma)row(`MA${m.n}`,fmt(m.value,1),m.bias==null?\"資料不足\":`${sgn(m.bias)}${m.bias.toFixed(2)}%`,m.biasPct==null?\"—\":fmt(m.biasPct,0),cls(m.bias),`ma${m.n}`);\n if(I.macd)row(\"MACD\",`DIF ${fmt(I.macd.dif,1)}／${fmt(I.macd.signal,1)}`,`柱 ${sgn(I.macd.hist)}${fmt(I.macd.hist,1)}`,\"\",cls(I.macd.hist),\"macd\");\n if(I.boll)row(\"布林帶寬\",`${fmt(I.boll.lower)}～${fmt(I.boll.upper)}`,`${fmt(I.boll.bandwidth,2)}%，${I.boll.state}`,I.boll.bwPct==null?\"—\":fmt(I.boll.bwPct,0),\"\",\"boll\");\n row(`ATR(${I.atrPeriod})`,fmt(I.atr,1),\"\",\"\");\n $(\"hsrc\").textContent=`日 K 來源：${H.source}，${H.mode===\"full\"?`日盤＋夜盤全日 K（${H.nightMerged} 根含夜盤）`:\"只含日盤\"}，共 ${H.bars.length} 根；${R.meta.adjusted?`含 ${R.meta.rollovers} 次換月回溯調整；`:\"\"}最後完成 K ${R.meta.lastClosedBar}${R.meta.barClosed?\"\":\"，最新一根為未收盤 K\"}。`;\n $(\"kname\").textContent=R.meta.kline===\"full\"?\"全日 K\":\"日盤 K\";\n drawMain();\n}\nconst ro=new ResizeObserver(()=>{drawMain();drawDed();drawHist();});ro.observe($(\"fig\"));ro.observe($(\"dfig\"));ro.observe($(\"hfig\"));\n\n/* ---------- 風報比試算 ---------- */\n/** 綜合結論：評分是否達進場標準（取自交易計畫）＋風報比是否達標。只是參考，不改變交易建議 */\nfunction rrComb(p,side){\n const P=R.plan||{},rrOk=p&&p.risk>0&&p.ok,rv=p&&(p.rrNet??p.rr)!=null?fmt(p.rrNet??p.rr,2):null,rrTxt=!(p&&p.risk>0)?\"停損位置不合理，無法計算風報比\":rrOk?`淨風報比 1 : ${rv} 達標`:`淨風報比 ${rv==null?\"無法計算\":\"1 : \"+rv} 未達 1 : ${S.rr.min}`;\n if(P.position&&P.position!==\"flat\")return [\"已有持倉：這裡只是試算；持倉請依已保存停損與出場規則\",\"fl\"];\n if(side&&side.plan&&side.plan.side<0)return [\"評分策略只做多：做空方向只供計算參考\",\"fl\"];\n if(R.advice&&R.advice.action===\"stale\")return [`資料過期：無法確認評分是否達進場標準；${rrTxt}`,\"warn\"];\n if(P.signal===\"買進\")return rrOk?[`✔ 評分達進場標準，${rrTxt}`,\"up\"]:[`評分達進場標準，但${rrTxt}，請自行評估`,\"warn\"];\n const g=R.scoreStrategy||{},hit=g.decisionScore!=null&&g.entry!=null&&g.decisionScore>=g.entry;\n if(hit)return [`評分 ${g.decisionScore} 已過門檻 ${g.entry}，但目前不符進場條件（交易建議：${P.signal||\"—\"}，原因見總覽）；${rrTxt}`,\"warn\"];\n return [`評分未達進場標準（${g.decisionScore!=null?\"評分 \"+g.decisionScore+\" ＜ \"+(g.entry??\"門檻\"):\"評分無法計算\"}；交易建議：${P.signal||\"—\"}）；${rrTxt}`,\"fl\"];\n}\nfunction renderRR(){\n const sel=$(\"rdir\").value,auto=R.score!=null&&R.score<=S.thresholds.bear&&R.short?R.short:R.long;\n const side=sel===\"long\"?R.long:sel===\"short\"?(R.short||null):auto;\n const set=(id,t,c)=>{$(id).textContent=t;$(id).className=c||\"\";};\n if(!side){[\"orr\",\"orisk\",\"orew\",\"ostop\",\"otgt\",\"oconc\"].forEach(i=>set(i,\"—\"));set(\"rcomb\",\"\");$(\"rnote\").textContent=\"做空建議已停用。\";return;}\n const p=side.plan,m=(Q&&Q.multiplier)||({TXF:200,MXF:50,TMF:10}[S.product]),lots=nz($(\"rlots\").value)||S.rr.lots;\n set(\"ostop\",fmt(p.stop));set(\"otgt\",fmt(p.target));\n if(!(p.risk>0)){[\"orr\",\"orisk\",\"orew\"].forEach(i=>set(i,\"—\"));set(\"oconc\",\"停損錯邊\",\"dn\");{const [t,c]=rrComb(p,side);set(\"rcomb\",t,\"rcomb \"+c);}$(\"rnote\").textContent=p.side>0?\"做多時停損價要低於進場價。\":\"做空時停損價要高於進場價。\";return;}\n set(\"orr\",p.rr==null?\"—\":\"1 : \"+fmt(p.rrNet??p.rr,2)+(p.rrNet!=null&&p.rrNet!==p.rr?`（未扣成本 ${fmt(p.rr,2)}）`:\"\"),p.ok?\"up\":\"dn\");set(\"orisk\",fmt(p.risk)+\" / \"+fmt(p.risk*m*lots));set(\"orew\",fmt(p.reward)+\" / \"+fmt(p.reward*m*lots));\n set(\"oconc\",p.ok?\"風報比達標\":\"風報比不足\",p.ok?(p.side>0?\"up\":\"dn\"):\"fl\");{const [t,c]=rrComb(p,side);set(\"rcomb\",t,\"rcomb \"+c);}\n $(\"rnote\").textContent=`${p.side>0?\"做多\":\"做空\"} ${lots} 口，每點 ${m} 元。停損：${p.stopWhy}；目標：${p.tgtWhy}${p.targetSource===\"atr\"?\"（ATR 推估，不是實際壓力）\":\"\"}。淨風報比扣除來回手續費、滑價與期交稅；最低要求 1 : ${S.rr.min}。風報比不是評分策略的進場條件，綜合結論只供參考，不會改變交易建議。`;\n}\n\n/* ---------- 多空評分歷史走勢 ---------- */\nlet HS=null,HRANGE=60,HSEL=null;\n/** 依進場時間判斷進場依據：找進場前最後一根已收盤（13:45）的 K 棒，用它的收盤評分對照規則；只填表單，不會自動保存 */\nfunction entryInfer(iso,price,side){\n const H0=histPoints();if(!H0||!R||!R._ctx)return {ok:false,text:\"評分歷史還沒準備好，請稍後再試\"};\n const t=Date.parse(iso);if(!isFinite(t))return {ok:false,text:\"請先填進場時間\"};\n if(side!==\"long\")return {ok:false,text:\"評分策略只做多，空單無法對照進場規則\"};\n const ctx=R._ctx,pts=H0.pts.filter(p=>!p.provisional),SS=S.scoreStrategy,closeT=d=>Date.parse(d+\"T13:45:00+08:00\");\n let k=-1;for(let j=0;j<pts.length;j++)if(closeT(pts[j].d)<=t)k=j;else break;\n if(k<0)return {ok:false,text:\"進場時間早於評分歷史的起點，無法判斷\"};\n const p=pts[k],q=k>0?pts[k-1]:null,act=i=>ctx.bars[i]&&ctx.bars[i].o!=null?ctx.bars[i].o-(ctx.AD?ctx.AD[i]||0:0):null;\n const hitAt=j=>{const a=pts[j],b=j>0?pts[j-1]:null;if(a.score>=SS.entry)return \"score\";if(SS.cross&&b&&b.score<0&&a.score>0)return \"cross\";return null;};\n const RN={score:`評分達標（收盤 ${sgn(p.score)}${fmt(p.score,1)} ≥ 進場門檻 ${SS.entry}）`,cross:`評分負轉正（前一日 ${q?fmt(q.score,1):\"—\"} → ${sgn(p.score)}${fmt(p.score,1)}）`};\n const rule=hitAt(k),base=`決策用 K：${p.d} 收盤（進場前最後一根已收盤的 K）`;\n if(rule){const o=act(p.i+1),gap=o!=null&&price!=null?price-o:null;\n  return {ok:true,rule,score:Math.round(p.score*100)/100,text:`${base}；判斷為「${RN[rule]}」，進場評分 ${fmt(p.score,1)}。${o!=null?`規則成交價（隔一根開盤）${fmt(o)}${gap!=null?`，你的成交價${gap<=0?\"好\":\"差\"} ${fmt(Math.abs(gap))} 點`:\"\"}。`:\"\"}請確認後再按儲存。`};}\n let nx=null;for(let j=k+1;j<pts.length;j++){const h=hitAt(j);if(h){nx={j,h};break;}}\n const nTxt=nx?(()=>{const a=pts[nx.j],o=act(a.i+1),same=a.d===p.d;return `之後第一個規則訊號：${a.d} 收盤${nx.h===\"score\"?\"評分達標\":\"負轉正\"}（${sgn(a.score)}${fmt(a.score,1)}）${o!=null?`，規則成交價 ${fmt(o)}${price!=null?`，你的成交價${price-o<=0?\"好\":\"差\"} ${fmt(Math.abs(price-o))} 點`:\"\"}`:\"\"}`;})():\"之後還沒有出現規則訊號\";\n return {ok:true,rule:\"manual\",score:Math.round(p.score*100)/100,text:`${base}；收盤評分 ${sgn(p.score)}${fmt(p.score,1)}${q?`（前一日 ${fmt(q.score,1)}）`:\"\"}，不符合進場規則 → 判斷為「自行判斷（規則外）」。${nTxt}。評分依目前參數重算；請確認後再按儲存。`};\n}\nfunction histPoints(){\n if(!R||!R._ctx)return null;const ctx=R._ctx,key=R.meta.paramsVersion+\"|\"+ctx.n+\"|\"+ctx.last+\"|\"+ctx.bars[ctx.last].d+\"|\"+(R.scoreHistory.points.at(-1)||{}).score;\n if(HS&&HS.key===key)return HS;\n const h=E.scoreHistory(ctx,0,ctx.last),pts=h.points.filter(p=>p.score!=null);\n const live=R.scoreHistory.points.at(-1);if(live&&(!pts.length||live.i>pts.at(-1).i))pts.push(live);else if(live&&pts.length&&live.i===pts.at(-1).i)pts[pts.length-1]=live;\n HS={key,ver:h.paramsVersion,pts};return HS;\n}\ndocument.querySelectorAll(\"#hrange button\").forEach(b=>b.onclick=()=>{document.querySelectorAll(\"#hrange button\").forEach(x=>x.classList.toggle(\"on\",x===b));\n HRANGE=b.dataset.n===\"c\"?\"c\":+b.dataset.n;$(\"hcustom\").classList.toggle(\"hide\",HRANGE!==\"c\");drawHist();});\n[\"hfrom\",\"hto\"].forEach(id=>$(id).addEventListener(\"change\",drawHist));$(\"hprice\").addEventListener(\"change\",drawHist);\nfunction histView(){const H0=histPoints();if(!H0)return null;let v=H0.pts;\n if(HRANGE===\"c\"){const f=$(\"hfrom\").value,t=$(\"hto\").value;v=v.filter(p=>(!f||p.d>=f)&&(!t||p.d<=t));}else v=v.slice(-HRANGE);return v;}\nfunction renderHist(){\n const H0=histPoints();if(!H0)return;$(\"hver\").textContent=pvS(H0.ver);\n if(!$(\"hfrom\").value&&H0.pts.length){$(\"hfrom\").value=H0.pts[Math.max(0,H0.pts.length-120)].d;$(\"hto\").value=H0.pts.at(-1).d;}\n const m=R.momentum,box=$(\"mom\");box.innerHTML=\"\";\n if(m){for(const [l,v,c] of [[\"目前評分\",m.score],[\"3 日變化\",m.ch3,1],[\"5 日變化\",m.ch5,1],[\"10 日變化\",m.ch10,1],[\"5 日均\",m.ma5],[\"10 日均\",m.ma10],[\"20 日最高\",m.hi20],[\"20 日最低\",m.lo20]])\n  box.append(el(\"div\",{},l,el(\"b\",{class:c&&v!=null?cls(v):\"\",text:v==null?\"—\":(c?sgn(v):\"\")+fmt(v,1)})));\n  $(\"mlabel\").textContent=m.label;$(\"mlabel\").className=\"tag \"+(m.label.includes(\"改善\")?\"up\":m.label.includes(\"惡化\")?\"dn\":\"\");}\n drawHist();\n}\nlet HPX=null;\n/** 某一天的實際價格（連續近月序列換回當時合約價）與評價文字 */\nfunction histDayInfo(p,prev){   // 價格換回當時合約的實際價；漲跌用連續序列計算（避免換月跳空被算成漲跌）\n const ctx=R._ctx,adj=ctx&&ctx.bars[p.i]?ctx.bars[p.i].adj||0:0,T=S.thresholds;\n const lab=p.score==null?\"—\":p.score>=T.strongBull?\"強勢多頭\":p.score>=T.bull?\"偏多\":p.score<=T.strongBear?\"強勢空頭\":p.score<=T.bear?\"偏空\":\"中性\";\n return {px:p.close-adj,ch:prev&&prev.close!=null&&p.close!=null?p.close-prev.close:null,lab};}\nfunction drawHist(){\n const s=$(\"hchart\");const v=histView();if(!v||v.length<2){s.innerHTML=\"\";return;}\n const W=s.clientWidth,Hh=s.clientHeight;if(!W||!Hh)return;\n const showP=$(\"hprice\").checked,RP=W<520?44:50,L=6,top=showP?Math.round(Hh*.38):0,sT=showP?top+14:8,sH=Hh-sT-18,n=v.length;\n const x=k=>L+k/(n-1)*(W-RP-L),ys=val=>sT+(100-val)/200*sH;\n const T=S.thresholds;let o=\"\";\n for(const [val,c,d] of [[0,\"var(--mut)\",\"\"],[T.strongBull,\"var(--up)\",\"4 3\"],[T.bull,\"var(--up)\",\"2 3\"],[T.bear,\"var(--dn)\",\"2 3\"],[T.strongBear,\"var(--dn)\",\"4 3\"]])\n  o+=`<line x1=\"${L}\" x2=\"${W-RP}\" y1=\"${ys(val).toFixed(1)}\" y2=\"${ys(val).toFixed(1)}\" stroke=\"${c}\" stroke-dasharray=\"${d}\" opacity=\".8\"/><text x=\"${W-RP+4}\" y=\"${(ys(val)+4).toFixed(1)}\" font-size=\"10\" fill=\"var(--mut)\">${val>0?\"+\":\"\"}${val}</text>`;\n if(showP){const cs=v.map(p=>p.close),hi=Math.max(...cs),lo=Math.min(...cs),yp=c=>6+(hi-c)/((hi-lo)||1)*(top-12);\n  // 價格線依當天評價上色：偏多（≥ 偏多門檻）紅、偏空（≤ 偏空門檻）綠、其他灰；方便對照價格與評價\n  const zc=sc=>sc==null?\"var(--mut)\":sc>=T.bull?\"var(--up)\":sc<=T.bear?\"var(--dn)\":\"var(--flat)\";\n  for(let k=1;k<n;k++)o+=`<line x1=\"${x(k-1).toFixed(1)}\" y1=\"${yp(v[k-1].close).toFixed(1)}\" x2=\"${x(k).toFixed(1)}\" y2=\"${yp(v[k].close).toFixed(1)}\" stroke=\"${zc(v[k].score)}\" stroke-width=\"2\" stroke-linecap=\"round\"/>`;\n  HPX={yp,top,lo,hi};\n  o=yGrid(L,W-RP,6,top-6,lo,hi===lo?lo+1:hi,3)+o;\n  o+=`<text x=\"${L}\" y=\"${top+10}\" font-size=\"11\" fill=\"var(--mut)\">多空評分</text><text x=\"${L}\" y=\"12\" font-size=\"11\" fill=\"var(--mut)\">價格（依當天評價上色）</text>`;} else HPX=null;\n o+=`<path d=\"${v.map((p,k)=>(k?\"L\":\"M\")+x(k).toFixed(1)+\" \"+ys(p.score).toFixed(1)).join(\"\")}\" fill=\"none\" stroke=\"var(--ink)\" stroke-width=\"2\"/>`;\n const ev=E.scoreEvents(v,T);\n for(const e of ev){const up=e.type===\"neg2pos\"||e.type===\"bullUp\",X=x(e.k),Y=ys(v[e.k].score)+(up?12:-12);\n  o+=`<path d=\"M${X-5} ${Y+(up?4:-4)}L${X+5} ${Y+(up?4:-4)}L${X} ${Y+(up?-4:4)}Z\" fill=\"${up?\"var(--up)\":\"var(--dn)\"}\"/>`;}\n if(v.at(-1).provisional)o+=`<circle cx=\"${x(n-1)}\" cy=\"${ys(v.at(-1).score)}\" r=\"4\" fill=\"var(--bg)\" stroke=\"var(--ink)\" stroke-width=\"1.5\"/>`;\n if(HSEL!=null){const k=v.findIndex(p=>p.d===HSEL);if(k>=0)o+=`<line x1=\"${x(k)}\" x2=\"${x(k)}\" y1=\"4\" y2=\"${Hh-14}\" stroke=\"var(--ink)\" stroke-dasharray=\"2 2\"/>`;}\n o+=`<text x=\"${L}\" y=\"${Hh-2}\" font-size=\"10\" fill=\"var(--mut)\">${v[0].d}</text><text x=\"${W-RP}\" y=\"${Hh-2}\" font-size=\"10\" fill=\"var(--mut)\" text-anchor=\"end\">${v.at(-1).d}</text>`;\n s.innerHTML=o;\n yHover(s,[HPX?{x0:L,x1:W-RP,y0:6,y1:top-6,lo:HPX.lo,hi:HPX.hi===HPX.lo?HPX.lo+1:HPX.hi}:null,{x0:L,x1:W-RP,y0:sT,y1:sT+sH,lo:-100,hi:100,f:v=>`${sgn(v)}${fmt(v,1)}`}]);\n const pick=ev2=>{const r=s.getBoundingClientRect(),k=Math.max(0,Math.min(n-1,Math.round((ev2.clientX-r.left-L)/(W-RP-L)*(n-1))));return k;};\n // 滑過／點選：十字線＋價格線與評分線上的點＋提示框（日期、當時價格與漲跌、當天評分與評價）\n const hov=k=>{let g=s.querySelector(\"#hhov\");if(!g){g=document.createElementNS(\"http://www.w3.org/2000/svg\",\"g\");g.id=\"hhov\";g.setAttribute(\"pointer-events\",\"none\");s.append(g);}\n  const X=x(k).toFixed(1),p=v[k],inf=histDayInfo(p,v[k-1]);let h=`<line x1=\"${X}\" x2=\"${X}\" y1=\"4\" y2=\"${Hh-14}\" stroke=\"var(--mut)\" stroke-dasharray=\"2 2\"/><circle cx=\"${X}\" cy=\"${ys(p.score).toFixed(1)}\" r=\"4\" fill=\"var(--ink)\"/>`;\n  if(HPX)h+=`<circle cx=\"${X}\" cy=\"${HPX.yp(p.close).toFixed(1)}\" r=\"4\" fill=\"${p.score>=S.thresholds.bull?\"var(--up)\":p.score<=S.thresholds.bear?\"var(--dn)\":\"var(--flat)\"}\" stroke=\"var(--card)\" stroke-width=\"1.5\"/>`;\n  g.innerHTML=h;const box=$(\"hinfo\");box.innerHTML=\"\";   // 資訊列固定在圖的上方，不會遮住線\n  box.append(el(\"b\",{text:p.d+(p.provisional?\"（暫時）\":\"\")}),\"　價格 \",el(\"b\",{text:fmt(inf.px)}),inf.ch==null?\"\":el(\"span\",{class:cls(inf.ch),text:`（${sgn(inf.ch)}${fmt(inf.ch)}）`}),\n   \"　評分 \",el(\"b\",{class:cls(p.score),text:`${sgn(p.score)}${fmt(p.score,1)}`}),` ${inf.lab}`);};\n s.onpointermove=ev2=>hov(pick(ev2));\n s.onpointerleave=()=>{const g=s.querySelector(\"#hhov\");if(g)g.innerHTML=\"\";const k=HSEL!=null?v.findIndex(p=>p.d===HSEL):-1;if(k>=0)hov(k);else $(\"hinfo\").textContent=\"滑過或點一下圖上任一天，對照當天價格與評分\";};\n {const k=HSEL!=null?v.findIndex(p=>p.d===HSEL):-1;if(k>=0)hov(k);}\n s.onclick=ev2=>{const k=pick(ev2);HSEL=v[k].d;showHistDay(v[k]);drawHist();};\n s._yStart=v.at(-1).close;\n chartNav(s,d=>{const vv=histView();if(!vv||!vv.length)return;let k=HSEL!=null?vv.findIndex(p=>p.d===HSEL):-1;k=k<0?vv.length-1:Math.max(0,Math.min(vv.length-1,k+d));HSEL=vv[k].d;showHistDay(vv[k]);drawHist();});\n if(HSEL!=null){const k=v.findIndex(p=>p.d===HSEL);if(k>=0)hov(k);}\n const evBox=$(\"hevents\");evBox.innerHTML=\"\";\n if(ev.length){const ul=el(\"ul\",{class:\"chk\"});for(const e of ev.slice(-8).reverse())ul.append(el(\"li\",{},el(\"i\",{class:e.type===\"neg2pos\"||e.type===\"bullUp\"?\"up\":\"dn\",text:e.type===\"neg2pos\"||e.type===\"bullUp\"?\"▲\":\"▼\"}),el(\"span\",{text:`${e.d}　${e.label}（${sgn(v[e.k].score)}${fmt(v[e.k].score,1)}）`})));evBox.append(el(\"h3\",{text:\"區間內的轉折日\"}),ul);}\n}\nfunction showHistDay(p){\n const ctx=R._ctx,box=$(\"hday\");box.innerHTML=\"\";\n {const v=histView()||[],k=v.findIndex(q=>q.d===p.d),inf=histDayInfo(p,k>0?v[k-1]:null);\n  box.append(el(\"p\",{class:\"note\",text:`當天收盤價 ${fmt(inf.px)}${inf.ch==null?\"\":`（${sgn(inf.ch)}${fmt(inf.ch)}）`}；評價：${inf.lab}`}));}\n const fa=p.provisional?{factors:R.factors,score:R.score,coverage:R.coverage}:E.factorsAt(ctx,p.i,{tc:p.i});\n box.append(el(\"h3\",{text:`${p.d}　總分 ${sgn(fa.score)}${fmt(fa.score,1)}（覆蓋率 ${fmt(fa.coverage,0)}%）${p.provisional?\"　暫時\":\"\"}`}));\n const t=el(\"table\",{class:\"ft\"});for(const f of fa.factors){const tr=t.insertRow(),a=tr.insertCell(),b=tr.insertCell();a.append(el(\"b\",{text:f.name}),el(\"span\",{class:\"tag\",text:\"權重 \"+f.weight}),el(\"div\",{class:\"note\",text:f.reason}));\n  b.textContent=!f.enabled?\"停用\":!f.available?\"無資料\":SCORETXT[String(f.score)];b.className=f.available&&f.enabled?cls(f.score):\"fl\";}\n box.append(t);\n}\n\n/* ---------- 三種策略 ---------- */\nconst PILL={\"符合進場條件\":\"ok\",\"接近進場條件\":\"near\",\"風險過高\":\"bad\",\"訊號失效\":\"bad\",\"等待回測\":\"near\"};\nfunction renderStrategies(){\n const box=$(\"stcards\");box.innerHTML=\"\";const g=R.scoreStrategy;if(!g)return;\n $(\"ssrule\").textContent=`規則（收盤策略，與回測一致）：收盤評分 ≥ ${g.entry} → ${g.nextOpen}做多；持有中收盤評分 < ${g.exit} → ${g.nextOpen}平倉；停損＝實際成交價 − ${g.stopATR}×進場前一日 ATR${g.trailATR>0?`，再以 ${g.trailATR}×ATR 移動停損（只收緊）`:\"（固定）\"}。只做多。${g.cross?`另開啟「負轉正」輔助進場：前一收盤評分 < 0、這次 > 0（未達 ${g.entry}）也可考慮買進；評分回到 ${g.exit} 以前，跌破「進場評分 − ${g.crossTol}」出場（證據有限，待驗證）。`:\"\"}${g.useLive?\"目前後台開啟「盤中即時評分」：盤中改用即時評分判斷，這部分沒有歷史盤中資料可回測。\":\"\"}門檻為待驗證參數，不代表勝率。`;\n const sec=(t)=>box.append(el(\"h3\",{text:t}));\n sec(\"① 最新訊號\");let t=el(\"table\",{class:\"zt\"});\n kv(t,\"判斷用評分\",`${g.decisionScore==null?\"—\":sgn(g.decisionScore)+fmt(g.decisionScore,1)}（${g.basis===\"live\"?\"盤中即時\":\"收盤 \"+g.closeDate}）`,cls(g.decisionScore));\n if(g.basis===\"live\")kv(t,\"最後收盤評分\",`${sgn(g.closeScore)}${fmt(g.closeScore,1)}（${g.closeDate}）`);\n else if(g.liveScore!=null)kv(t,\"盤中即時評分\",`${sgn(g.liveScore)}${fmt(g.liveScore,1)}　僅供觀察`,\"fl\");\n kv(t,\"位置\",{entry:`≥ 進場門檻 ${g.entry}`,middle:`介於 ${g.exit}～${g.entry}`,exit:`< 出場門檻 ${g.exit}`,unknown:\"—\"}[g.zone]);\n {const j=g.jump;if(j&&j.on)kv(t,\"快速回升（提醒）\",j.delta==null?\"—\":`${j.days} 日 ${sgn(j.from)}${fmt(j.from,1)} → ${sgn(j.to)}${fmt(j.to,1)}（${sgn(j.delta)}${fmt(j.delta,1)}，門檻 +${j.rise}）${j.hit?\"：觸發，只是提醒、不是買進訊號\":\"\"}`,j.hit?\"warn\":\"fl\");}\n if(g.cross)kv(t,\"負轉正（輔助）\",g.crossNow?`觸發：${g.basis===\"live\"?\"最後收盤\":\"前一收盤\"} ${fmt(g.crossRef,1)} → ${fmt(g.decisionScore,1)}`:`未觸發（${g.basis===\"live\"?\"最後收盤\":\"前一收盤\"} ${g.crossRef==null?\"—\":fmt(g.crossRef,1)}）`,g.crossNow?\"up\":\"fl\");\n kv(t,\"進場資格\",g.eligibility.ok?\"合格\":g.eligibility.blocks.length?\"不合格：\"+g.eligibility.blocks.join(\"、\"):\"評分未達標\",g.eligibility.ok?\"up\":g.eligibility.blocks.length?\"warn\":\"fl\");\n kv(t,\"驗證狀態\",g.validation,g.basis===\"live\"?\"warn\":\"\");box.append(t);\n sec(\"② 你的實際持倉\");t=el(\"table\",{class:\"zt\"});\n if(R.position&&R.position.side===\"long\"&&g.actualStop){const ps=g.actualStop;kv(t,\"多單\",`均價 ${fmt(R.position.avg)}，${R.position.lots} 口${ps.entryDate?`，${ps.entryDate} 進場`:\"\"}`);kv(t,\"停損\",ps.current==null?\"無法計算：\"+ps.atrSource:`${fmt(ps.current)}（${ps.atrSource}）`,ps.current==null?\"warn\":\"\");if(g.stopStatus){const ss=g.stopStatus;kv(t,\"停損狀態\",ss.label+(ss.why?\"：\"+ss.why:ss.notes&&ss.notes.length?\"：\"+ss.notes[0]:\"\")+(ss.status===\"hit\"||ss.status===\"possible\"?\"（只是提醒，不代表已成交）\":\"\"),ss.status===\"notHit\"?\"\":\"warn\");}\n  const cp=g.crossPosition;if(cp)kv(t,\"負轉正出場線\",cp.missing?\"缺進場評分，改用一般出場門檻\":cp.reached?`已回到 ${g.exit} 以上，改用一般出場門檻`:`評分跌破 ${fmt(cp.line,1)} 出場（${cp.known?`進場後收盤評分還沒回到 ${g.exit}`:`進場後還沒有收盤評分，回到 ${g.exit} 以上後改用一般門檻`}）`,cp.missing?\"warn\":\"\");\n  // 只提醒：浮盈與上方壓力（不是停利訊號，出場仍依評分）\n  {const A=g.atr,pnl=R.position.pnlPts,px=R.position.avg+pnl,nv=nearestValid(),av=R.levels&&R.levels.zones&&R.levels.zones.available,ax=v=>A?`，約 ${fmt(v/A,1)}×ATR`:\"\";\n   kv(t,\"目前浮盈（提醒）\",pnl==null?\"—\":`${sgn(pnl)}${fmt(pnl)} 點${ax(pnl)}${A?`（ATR ${fmt(A,0)}）`:\"\"}`,cls(pnl));\n   kv(t,\"上方有效壓力（提醒）\",nv.cur?`現價在 ${zTxt(nv.cur)} 區內`:nv.res?`${zTxt(nv.res)}，距離 ${fmt(nv.res.lo-px)} 點${ax(nv.res.lo-px)}`:av?\"上方沒有有效壓力區\":\"未知\",nv.cur?\"warn\":nv.res?\"up\":\"\");\n   t.append(el(\"tr\",{},el(\"td\",{colspan:\"2\",class:\"note\",text:\"以上兩行只是提醒，不是停利訊號；回測顯示固定停利沒有改善，出場仍依評分。\"})));}}\n else kv(t,\"狀態\",R.position?\"空單（評分策略只做多，見「我的部位」）\":\"沒有填寫：視為空手。只有「我的部位」填寫的才是你的實際持倉。\");box.append(t);\n sec(\"③ 策略假設持倉（只供參考）\");t=el(\"table\",{class:\"zt\"});const h=g.hypothetical;\n if(!h)kv(t,\"狀態\",\"資料不足，無法回放\");\n else{kv(t,\"假設狀態\",h.state===\"long\"?`持有多單：${h.position.signalDate} 訊號、${h.position.entryDate} 開盤成交 ${fmt(h.position.entryPrice)}，停損 ${h.position.stop==null?\"不設\":fmt(h.position.stop)}`:\"空手\",h.state===\"long\"?\"up\":\"fl\");\n  if(h.pending)kv(t,\"待執行\",h.pending.type===\"entry\"?`${h.pending.signalDate} 收盤評分達標，${g.nextOpen}成交`:`${h.pending.signalDate} 收盤觸發出場：${h.pending.reason}，${g.nextOpen}平倉`,\"warn\");\n  if(h.lastTrade)kv(t,\"上一筆\",`${h.lastTrade.entryDate} → ${h.lastTrade.exitDate}，${sgn(h.lastTrade.points)}${fmt(h.lastTrade.points)} 點（${h.lastTrade.reason}）`,cls(h.lastTrade.points));\n  kv(t,\"回放區間\",`${h.window[0]} ～ ${h.window[1]}${h.startSensitive?\"；⚠ 改用較短的起點會得到不同狀態，結果不確定\":\"\"}`,h.startSensitive?\"warn\":\"\");\n  kv(t,\"說明\",h.note);}\n box.append(t);\n}\nconst BT=Backtest;let BTD=null,BTR=null;\nfunction btShow(){if(S&&S.costs&&!btShow._c){btShow._c=1;$(\"bt_comm\").value=S.costs.commission;$(\"bt_tax\").value=S.costs.taxRate;$(\"bt_slip\").value=S.costs.slipPts;}if(S&&$(\"bt_se\").value===\"\"){$(\"bt_se\").value=S.scoreStrategy.entry;$(\"bt_sx\").value=S.scoreStrategy.exit;$(\"bt_stopatr\").value=S.scoreStrategy.stopATR;$(\"bt_trail\").value=S.scoreStrategy.trailATR||0;$(\"bt_cross\").value=S.scoreStrategy.cross?\"1\":\"0\";$(\"bt_ctol\").value=S.scoreStrategy.crossTol??20;}\n if(!$(\"se_p1\").options.length){for(const id of [\"se_p1\",\"se_p2\"]){const sel=$(id);if(id===\"se_p2\")sel.append(el(\"option\",{value:\"\",text:\"（不選）\"}));for(const [p,l] of BT.SENS_PARAMS)sel.append(el(\"option\",{value:p,text:l}));}\n  $(\"se_p1\").onchange=()=>{$(\"se_v1\").value=(BT.SENS_PARAMS.find(x=>x[0]===$(\"se_p1\").value)||[])[2]||\"\";};$(\"se_p2\").onchange=()=>{$(\"se_v2\").value=(BT.SENS_PARAMS.find(x=>x[0]===$(\"se_p2\").value)||[])[2]||\"\";};\n  $(\"se_p1\").value=BT.SENS_PARAMS[0][0];$(\"se_p1\").onchange();$(\"se_p2\").value=BT.SENS_PARAMS[1][0];$(\"se_p2\").onchange();}}\n$(\"bt_prod\").onchange=()=>{$(\"bt_margin\").value={TXF:340000,MXF:85000,TMF:17000}[$(\"bt_prod\").value];};\nconst sleep=ms=>new Promise(r=>setTimeout(r,ms));\nfunction btSettings(){const s=E.clone(S);for(const [id,k] of [[\"bt_se\",\"entry\"],[\"bt_sx\",\"exit\"],[\"bt_stopatr\",\"stopATR\"],[\"bt_ctol\",\"crossTol\"]]){const v=nz($(id).value);if(v!=null)s.scoreStrategy[k]=v;}s.scoreStrategy.cross=$(\"bt_cross\").value===\"1\";return s;}\nfunction btCfg(s,mode,noStop){const SS=s.scoreStrategy;return {product:$(\"bt_prod\").value,mult:{TXF:200,MXF:50,TMF:10}[$(\"bt_prod\").value],capital:nz($(\"bt_cap\").value)||300000,lots:Math.max(1,Math.round(nz($(\"bt_lots\").value)||1)),\n riskPct:nz($(\"bt_risk\").value)??2,marginPerLot:nz($(\"bt_margin\").value)??0,commission:nz($(\"bt_comm\").value)??20,taxRate:nz($(\"bt_tax\").value)??0.00002,slip:nz($(\"bt_slip\").value)??1,minRR:0,\n mode:mode||\"score\",exits:mode===\"buyhold\"?{target:0,trailATR:0,maExit:0,scoreExit:null,structureExit:false,maxHold:0}:\n {target:0,trailATR:noStop?0:(nz($(\"bt_trail\").value)||0),maExit:0,scoreExit:null,structureExit:false,maxHold:Math.round(nz($(\"bt_hold\").value)||0),sarStop:false},\n scoreEntry:SS.entry,scoreExitThr:SS.exit,scoreStopATR:noStop?0:SS.stopATR,scoreCross:!!SS.cross,scoreCrossTol:SS.crossTol??20,minCoverage:s.minCoverage,maxLossNT:(s.risk&&s.risk.maxLossNT)||0,rrMin:s.rr.min,COV:BTD?BTD.ser.COV:undefined,RAW:BTD?BTD.ser.RAW:undefined,KEY:BTD?BTD.ser.KEY:undefined};}\nasync function btData(s){\n const years=Math.max(1,Math.min(8,nz($(\"bt_years\").value)||5)),days=Math.round(years*365.25+470);\n const H2=await getHistory((k,n)=>{$(\"bt_msg\").textContent=`下載歷史 K 線 ${k}/${n}…`;},{days,prod:\"TXF\"});\n if(!H2.raw)throw new Error(\"回測需要期交所日 K（含高低價與成交量），目前抓不到\");\n const cont=E.buildContinuous(H2.raw,s.kline);let saw=[],saN=0;\n if(s.volume.source===\"spot\"){const r=await getSpotAmt(cont.bars[0].d,(k,n)=>{$(\"bt_msg\").textContent=`下載加權指數成交金額 ${k}/${n}…`;});saw=r.warnings;saN=E.attachSpotAmount(cont.bars,r.map);\n  if(saN<cont.bars.length)saw.push(`有 ${cont.bars.length-saN} 天沒有加權指數成交金額，這些日子量價因子不計分（其餘因子權重放大）`);}\n const key=[cont.bars.length,cont.bars.at(-1).d,E.barsHash(cont.bars),E.paramsVersion(s),s.kline,saN].join(\"|\");   // 內容雜湊：歷史修訂也會讓快取失效\n if(BTD&&BTD.key===key)return BTD;\n $(\"bt_msg\").textContent=\"逐日計算歷史評分…\";await sleep(20);\n const ctx=E.prepare(cont.bars,s),ser=BT.series(E,ctx);\n const warm=Math.min(ctx.last,s.pctDays+70);\n const gw=E.gapCheck(cont.bars).filter(g=>g.weekdays>=6).map(g=>g.text+\"（回測結果可能失真；下次按回測會自動重抓失敗的月份）\");\n BTD={key,bars:cont.bars,rollovers:cont.rollovers,ctx,ser,warm,warnings:[...H2.warnings,...gw,...saw],want:years,coverFrom:cont.bars[0].d};\n return BTD;\n}\nfunction btRange(D){const f=$(\"bt_from\").value,t=$(\"bt_to\").value;let i0=D.warm,i1=D.ctx.last;\n if(f){const k=D.bars.findIndex(b=>b.d>=f);if(k>i0)i0=k;}if(t){let k=D.bars.length-1;while(k>0&&D.bars[k].d>t)k--;if(k<i1)i1=k;}return [i0,i1];}\n/* ---------- v4.0 統計驗證 ---------- */\nasync function rsRun(){\n const s=btSettings(),errs=E.validate(s);if(errs.length){$(\"rs_msg\").textContent=\"參數不合法：\"+errs.join(\"；\");return;}\n try{\n  $(\"rs_msg\").textContent=\"準備資料…\";const D=await btData(s),[i0,i1]=btRange(D),out=$(\"rs_out\");out.innerHTML=\"\";\n  const cfg={...btCfg(s,\"score\"),from:i0,to:i1},RS=Research,V4=Eval4,ctx=D.ctx,ser=D.ser;\n  $(\"rs_msg\").textContent=\"計算評價序列…\";await sleep(20);\n  const X=V4.series4(ctx,ser,s),idx=[];for(let i=i0;i<=i1;i++)idx.push(i);\n  const mt=(rows,cols)=>{const t=el(\"table\",{class:\"num\"}),h=t.createTHead().insertRow();for(const c of cols)h.append(el(\"th\",{text:c[0]}));const b=t.createTBody();\n   for(const r of rows){const tr=b.insertRow();for(const c of cols){const v=typeof c[1]===\"function\"?c[1](r):r[c[1]];const td=tr.insertCell();td.textContent=v==null?\"—\":typeof v===\"number\"?fmt(v,Math.abs(v)<100&&v%1?2:0):v;}}return el(\"div\",{class:\"scroll\"},t);};\n  const M=[[\"名稱\",\"name\"],[\"淨損益\",\"net\"],[\"最大回撤\",\"mdd\"],[\"交易\",\"n\"],[\"勝率%\",\"win\"],[\"PF\",\"pf\"],[\"期望值\",\"exp\"],[\"淨利/回撤\",\"calmar\"],[\"樣本\",r=>r.lowN?\"不足\":\"—\"]];\n  $(\"rs_msg\").textContent=\"基準比較…\";await sleep(20);\n  const bm=RS.benchmarks(BT,ctx,ser,X,cfg);\n  out.append(el(\"h3\",{text:\"基準策略比較\"}),mt(bm,M));\n  const v3=bm.find(b=>b.key===\"score\"),v4=bm.find(b=>b.key===\"combo\");\n  if(v3&&v4&&v3.net!=null&&v4.net!=null)out.append(el(\"p\",{class:\"note \"+(v4.net>v3.net&&v4.mdd<=v3.mdd?\"\":\"warn\"),text:v4.net>v3.net&&v4.mdd<=v3.mdd?\"本期間綜合決策淨利較高、回撤不大於評分門檻策略；仍需前後段與更長資料確認。\":\"本期間綜合決策沒有穩定優於評分門檻策略：維持評分門檻為預設。\"}));\n  const sp=[[\"評分門檻\",RS.splitPerf(BT,ctx,ser.SC,cfg,{COV:ser.COV,RAW:ser.RAW,KEY:ser.KEY})],[\"綜合決策\",RS.splitPerf(BT,ctx,X.TS,RS.comboCfg(cfg,X),{})]];\n  out.append(el(\"h3\",{text:`前段 70％與後段 30％（時間切分，預設參數不是在前段挑出來的，不等於獨立驗證）：切點 ${sp[0][1].cut}`}),mt(sp.map(([k,r])=>({name:k,a:r.first.net,b:r.last.net,c:r.first.mdd,d:r.last.mdd})),[[\"策略\",\"name\"],[\"前段淨利\",\"a\"],[\"後段淨利\",\"b\"],[\"前段回撤\",\"c\"],[\"後段回撤\",\"d\"]]));\n  const cs3=RS.costStress(BT,ctx,ser.SC,cfg,{COV:ser.COV,RAW:ser.RAW,KEY:ser.KEY}),cs4=RS.costStress(BT,ctx,X.TS,RS.comboCfg(cfg,X),{});\n  const dcs=el(\"details\",{},el(\"summary\",{text:\"交易成本與滑價壓力測試\"}),mt(cs3.map((r,k)=>({name:`滑價 ${r.slip} 點、手續費 ${r.commission} 元`,a:r.net,b:cs4[k].net})),[[\"成本\",\"name\"],[\"評分門檻淨利\",\"a\"],[\"綜合決策淨利\",\"b\"]]));out.append(dcs);\n  $(\"rs_msg\").textContent=\"因子相關性與消融…\";await sleep(20);\n  const keys=Object.keys(s.weights),cm=RS.corrMatrix(ser.FS,keys,idx),nm=k=>(E.FACTORS.find(f=>f[0]===k)||[k,k])[1];\n  const ct=el(\"table\",{class:\"num\"}),hr=ct.createTHead().insertRow();hr.append(el(\"th\",{text:\"Pearson\"}));keys.forEach(k=>hr.append(el(\"th\",{text:nm(k).slice(0,2)})));const cb=ct.createTBody();\n  keys.forEach((a,i)=>{const tr=cb.insertRow();tr.insertCell().textContent=nm(a);keys.forEach((b,j)=>{const v=cm.pearson[i][j],td=tr.insertCell();td.textContent=v==null?\"—\":v.toFixed(2);if(i!==j&&v!=null&&Math.abs(v)>=0.7)td.className=\"warn\";});});\n  const hiTxt=cm.high.length?cm.high.map(h=>`${nm(h.a)}－${nm(h.b)} ${h.pearson}／${h.spearman}`).join(\"、\"):\"無\";\n  const byR=RS.corrByRegime(ser.FS,keys,idx,X.REG,0.7);\n  out.append(el(\"details\",{},el(\"summary\",{text:`因子相關性（|r| ≥ 0.7：${cm.high.length} 組）`}),el(\"div\",{class:\"scroll\"},ct),el(\"p\",{class:\"note\",text:\"高度相關（Pearson／Spearman）：\"+hiTxt}),\n   el(\"p\",{class:\"note\",text:\"各市場狀態下的高相關組數：\"+(byR.map(g=>`${g.state} ${g.high.length}（${g.n} 天）`).join(\"、\")||\"樣本不足\")}),el(\"p\",{class:\"note\",text:cm.note})));\n  const ab=RS.ablation(BT,ctx,ser,cfg);\n  out.append(el(\"details\",{},el(\"summary\",{text:\"因子消融測試（逐一移除）\"}),mt([{key:\"（全部因子）\",...ab.base},...ab.rows],[[\"移除\",\"key\",],[\"淨損益\",\"net\"],[\"Δ淨利\",\"dNet\"],[\"最大回撤\",\"mdd\"],[\"Δ回撤\",\"dMdd\"],[\"勝率%\",\"win\"],[\"PF\",\"pf\"],[\"期望值\",\"exp\"],[\"交易\",\"n\"],[\"淨利/回撤\",\"calmar\"]].map(c=>c[1]===\"key\"?[\"移除\",r=>r.key===\"（全部因子）\"?r.key:nm(r.key)]:c)),el(\"p\",{class:\"note\",text:ab.note})));\n  $(\"rs_msg\").textContent=\"分數與未來報酬…\";await sleep(20);\n  const fwT=(st,title)=>{const rows=[];for(const b of st.buckets)for(const c of b.h)rows.push({b:b.label,h:c.h+\" 日\",n:c.n,mean:c.mean,median:c.median,up:c.up,mfe:c.mfe,mae:c.mae,low:c.lowN?\"不足\":\"—\"});\n   return el(\"details\",{},el(\"summary\",{text:title}),mt(rows,[[\"分數區間\",\"b\"],[\"期間\",\"h\"],[\"樣本\",\"n\"],[\"平均%\",\"mean\"],[\"中位%\",\"median\"],[\"上漲%\",\"up\"],[\"MFE%\",\"mfe\"],[\"MAE%\",\"mae\"],[\"樣本\",\"low\"]]),el(\"p\",{class:\"note\",text:st.note}));};\n  out.append(fwT(RS.forwardStats(ctx,X.TS,idx),`趨勢評分（${X.model===\"v4c\"?\"候選模型\":\"八因子\"}）區間 × 未來報酬`));\n  out.append(fwT(RS.forwardStats(ctx,X.Q,idx,{buckets:[[0,40],[40,60],[60,75],[75,100.01]]}),\"進場品質區間 × 未來報酬\"));\n  if(s.allowShort)out.append(fwT(RS.forwardStats(ctx,X.TS,idx,{side:-1}),\"趨勢評分 × 做空方向調整後報酬\"));\n  const r3=BT.simulate(ctx,null,ser.SC,cfg),ex=RS.excursions(ctx,r3.trades||[],X.REG);\n  out.append(el(\"details\",{},el(\"summary\",{text:`MFE／MAE（評分門檻策略 ${ex.n} 筆）`}),el(\"p\",{text:`平均 MFE ${ex.avgMfeATR}×ATR、MAE ${ex.avgMaeATR}×ATR；停損後 10 日內回到進場價：${ex.stopRecoverPct==null?\"—\":ex.stopRecoverPct+\"%\"}（${ex.stops} 筆）；非停損出場後 10 日再漲 ${ex.runAfterATR??\"—\"}×ATR（${ex.exits} 筆）`}),\n   mt(ex.stopByRegime,[[\"市場狀態\",\"state\"],[\"獲利筆數\",\"n\"],[\"MAE 80 百分位（ATR）\",\"maeATR80\"],[\"樣本\",r=>r.lowN?\"不足\":\"—\"]]),el(\"p\",{class:\"note\",text:ex.note})));\n  const rp=RS.regimePerf(ctx,r3.trades||[],X.REG);\n  out.append(el(\"details\",{},el(\"summary\",{text:\"依市場狀態與波動分組的績效（評分門檻策略）\"}),mt(rp,[[\"分組\",\"group\"],[\"交易\",\"n\"],[\"淨損益\",\"net\"],[\"勝率%\",\"win\"],[\"PF\",\"pf\"],[\"期望值\",\"exp\"],[\"樣本\",r=>r.lowN?\"不足\":\"—\"]])));\n  $(\"rs_msg\").textContent=`完成：${D.bars[i0].d} ～ ${D.bars[i1].d}。以上皆為單一歷史期間的描述統計，不代表未來績效。`;\n }catch(e){$(\"rs_msg\").textContent=\"失敗：\"+e.message;console.error(e);}\n}\n$(\"rs_run\").onclick=rsRun;\nasync function btRun(){\n const s=btSettings(),errs=E.validate(s);if(errs.length){$(\"bt_msg\").textContent=\"參數不合法：\"+errs.join(\"；\");return;}\n try{\n  const D=await btData(s),[i0,i1]=btRange(D);\n  if(!$(\"bt_from\").value)$(\"bt_from\").value=D.bars[i0].d;if(!$(\"bt_to\").value)$(\"bt_to\").value=D.bars[i1].d;\n  $(\"bt_msg\").textContent=\"模擬交易…\";await sleep(20);\n  const run=(mode,noStop)=>BT.simulate(D.ctx,null,D.ser.SC,{...btCfg(s,mode,noStop),from:i0,to:i1});\n  const res={main:run(\"score\"),nostop:run(\"score\",true),hold:run(\"buyhold\")};\n  if(s.scoreStrategy.cross){const s2=E.clone(s);s2.scoreStrategy.cross=false;res.nocross=BT.simulate(D.ctx,null,D.ser.SC,{...btCfg(s2,\"score\"),from:i0,to:i1});}\n  BTR={res,D,i0,i1,s,cfg:btCfg(s)};\n  $(\"bt_msg\").textContent=`完成：${D.bars[i0].d} ～ ${D.bars[i1].d}（${i1-i0+1} 個交易日，另有 ${i0} 根暖機 K 線不計入績效）`;\n  btRender();\n }catch(e){$(\"bt_msg\").textContent=\"回測失敗：\"+e.message;console.error(e);}\n}\n$(\"bt_run\").onclick=btRun;\nconst MROWS=[[\"初始資金\",\"capital\",0],[\"期末資金\",\"final\",0],[\"累積淨損益\",\"netPnL\",0],[\"累積交易點數（每口）\",\"points\",1],[\"總報酬率 %\",\"totalReturn\",2],[\"年化報酬率 %\",\"annualReturn\",2],[\"交易次數\",\"trades\",0],[\"勝率 %\",\"winRate\",1],[\"平均獲利\",\"avgWin\",0],[\"平均虧損\",\"avgLoss\",0],[\"平均實際盈虧比\",\"payoff\",2],[\"Profit Factor\",\"profitFactor\",2],[\"每筆期望值\",\"expectancy\",0],[\"最大回撤\",\"maxDD\",0],[\"最大回撤 %\",\"maxDDPct\",2],[\"最大連續虧損次數\",\"maxConsecLosses\",0],[\"平均持倉天數\",\"avgHold\",1],[\"市場曝險 %\",\"exposure\",1],[\"交易成本合計\",\"costs\",0],[\"跳空取消進場\",\"canceled\",0],[\"保證金／風險上限不足\",\"marginFail\",0]];\nconst mfmt=(v,d)=>v===Infinity?\"∞（無虧損）\":v==null?\"—\":fmt(v,d);\nfunction card(title,...kids){const c=el(\"div\",{class:\"card\"},el(\"h2\",{text:title}));for(const k of kids)if(k)c.append(k);return c;}\nfunction btRender(){\n const out=$(\"bt_out\");out.innerHTML=\"\";const {res,D,i0,i1}=BTR,m=res.main.metrics,SS=BTR.s.scoreStrategy;\n const warn=[];if(m.trades<30)warn.push(`交易只有 ${m.trades} 筆，樣本數不足，不能宣稱策略具有已驗證的統計優勢。`);\n if(D.bars[0].d>E.addDays(tpeToday(),-Math.round(D.want*365.25)))warn.push(`期交所資料只涵蓋到 ${D.bars[0].d}，少於要求的 ${D.want} 年（含暖機）。`);\n for(const w of D.warnings||[])warn.push(w);for(const w of res.main.warnings||[])warn.push(w);\n if(m.ineligible)warn.push(`有 ${m.ineligible} 天評分達標但不符進場資格（覆蓋率等），未進場。`);\n const wbox=warnBox(warn);\n const t=el(\"table\",{class:\"kv\"});for(const [l,k,d] of MROWS){const tr=t.insertRow();tr.insertCell().textContent=l;const c=tr.insertCell();c.textContent=mfmt(m[k],d);if([\"netPnL\",\"points\",\"totalReturn\",\"expectancy\"].includes(k)&&m[k])c.className=cls(m[k]);}\n out.append(card(`績效：評分策略（≥ ${SS.entry} 進場、< ${SS.exit} 出場、停損 ${SS.stopATR}×ATR${SS.cross?`；含負轉正，容忍 ${SS.crossTol??20} 分`:\"\"}）`,wbox,t,(()=>{if(!SS.cross)return null;const tx=res.main.trades.filter(x=>x.rule===\"cross\"),n=tx.reduce((a,x)=>a+x.net,0);return el(\"p\",{class:\"note\",text:`其中負轉正進場 ${tx.length} 筆，淨損益 ${fmt(n)}，勝率 ${tx.length?fmt(100*tx.filter(x=>x.net>0).length/tx.length,0)+\"%\":\"—\"}。和「只用評分 ≥ ${SS.entry}」比較請看下方績效比較表。`});})(),el(\"p\",{class:\"note\",text:`公式：Profit Factor＝總獲利÷總虧損絕對值；期望值＝勝率×平均獲利−敗率×平均虧損絕對值；最大回撤以逐日盯市資產淨值計算。參數代碼 ${pvS(E.paramsVersion(BTR.s))}／${pvS(E.strategyVersion(BTR.s))}。`})));\n // 策略比較\n const cmp=el(\"table\",{class:\"num\"}),hd=cmp.insertRow();for(const h of [\"策略\",\"淨損益\",\"報酬率\",\"勝率\",\"最大回撤\",\"PF\",\"期望值\",\"交易數\",\"曝險 %\"])hd.append(el(\"th\",{text:h}));\n for(const [k,l] of [[\"main\",`評分策略${SS.cross?\"＋負轉正\":\"\"}（停損 ${SS.stopATR}×ATR）`],[\"nostop\",`評分策略${SS.cross?\"＋負轉正\":\"\"}（不設停損）`],...(res.nocross?[[\"nocross\",`只用評分 ≥ ${SS.entry}（不含負轉正）`]]:[]),[\"hold\",\"持續持有並轉倉\"]]){\n  const x=res[k].metrics,tr=cmp.insertRow();for(const [v,c] of [[l],[fmt(x.netPnL),cls(x.netPnL)],[fmt(x.totalReturn,1)+\"%\"],[x.trades?fmt(x.winRate,0)+\"%\":\"—\"],[fmt(x.maxDD)+\"（\"+fmt(x.maxDDPct,1)+\"%）\"],[mfmt(x.profitFactor,2)],[fmt(x.expectancy)],[fmt(x.trades)],[fmt(x.exposure,0)]]){const td=tr.insertCell();td.textContent=v;if(c)td.className=c;}}\n const skip=res.main.stats.cancelLog,sk=el(\"div\");\n const riskCap=Math.round((nz($(\"bt_cap\").value)||300000)*(nz($(\"bt_risk\").value)??2)/100);\n sk.append(el(\"p\",{class:\"note\",text:`評分達標不一定成交：空手才會接新訊號，隔天開盤還要通過單筆風險上限（目前 ${fmt(riskCap)} 元）與保證金檢查。`}));\n if(skip.length){const ul=el(\"ul\",{class:\"chk\"});for(const x of skip.slice(-10))ul.append(el(\"li\",{},el(\"i\",{class:\"fl\",text:\"✗\"}),el(\"span\",{text:`${x.date} ${x.strategy.split(\"：\")[0]}：${x.reason}`})));sk.append(el(\"h3\",{text:`訊號有、但沒有成交（${skip.length} 次，最近 10 次）`}),ul);}\n if(skip.length)out.append(card(\"有訊號但沒有成交\",sk));\n out.append(card(\"績效比較\",el(\"div\",{class:\"scroll\"},cmp),el(\"p\",{class:\"note\",text:\"三者使用相同初始資金、口數上限、交易成本、轉倉成本與保證金假設。\"})));\n // 圖\n const eq=res.main.equity,dates=eq.map(e=>e.d);\n out.append(card(\"資產淨值走勢\",chartBox(\"c_eq\")),card(\"累積交易點數\",chartBox(\"c_pts\")),card(\"最大回撤走勢\",chartBox(\"c_dd\")),card(\"價格與進出場\",chartBox(\"c_px\"),el(\"p\",{class:\"note\",text:\"▲ 進場　▼ 出場（紅＝獲利、綠＝虧損）\"})),card(\"每月損益\",chartBox(\"c_mon\")),card(\"歷史多空評分與交易訊號\",chartBox(\"c_sc\"),el(\"p\",{class:\"note\",text:`● 紅＝進場訊號日　● 綠＝出場訊號日；紅虛線＝進場門檻 ${SS.entry}、綠虛線＝出場門檻 ${SS.exit}`})));\n const tr=res.main.trades,idxOf=d=>dates.indexOf(d);\n const cum=[];let acc=0,ti=0;for(const e of eq){while(ti<tr.length&&tr[ti].exitDate<=e.d){acc+=tr[ti].points;ti++;}cum.push(acc);}\n const ent=tr.map(x=>idxOf(x.signalDate)).filter(k=>k>=0),exi=tr.map(x=>idxOf(x.exitDate)-1).filter(k=>k>=0);\n const draws=()=>{\n  lineChart($(\"c_eq\"),dates,[{v:eq.map(e=>e.eq),c:\"var(--ink)\"},{v:res.hold.equity.map(e=>e.eq),c:\"var(--mut)\",dash:\"4 3\"}],{legend:[\"評分策略\",\"持續持有\"]});\n  lineChart($(\"c_pts\"),dates,[{v:cum,c:\"var(--ink)\"}],{zero:true});\n  lineChart($(\"c_dd\"),dates,[{v:eq.map(e=>-e.dd),c:\"var(--dn)\",fill:true}],{zero:true});\n  lineChart($(\"c_px\"),dates,[{v:eq.map(e=>e.raw),c:\"var(--mut)\"}],{marks:[...tr.map(x=>({k:idxOf(x.entryDate),y:x.entryPrice,up:true,c:\"var(--ink)\"})),...tr.map(x=>({k:idxOf(x.exitDate),y:x.exitPrice,up:false,c:x.net>0?\"var(--up)\":\"var(--dn)\"}))]});\n  barChart($(\"c_mon\"),res.main.monthly.map(m=>m.month),res.main.monthly.map(m=>m.pnl));\n  lineChart($(\"c_sc\"),dates,[{v:dates.map((_,k)=>D.ser.SC[i0+k]),c:\"var(--ink)\"},{v:dates.map(()=>SS.entry),c:\"var(--up)\",dash:\"3 3\"},{v:dates.map(()=>SS.exit),c:\"var(--dn)\",dash:\"3 3\"}],{fixed:[-100,100],zero:true,marks:[...ent.map(k=>({k,y:D.ser.SC[i0+k],shape:\"o\",c:\"var(--up)\"})),...exi.map(k=>({k,y:D.ser.SC[i0+k],shape:\"o\",c:\"var(--dn)\"}))]});};\n BTR.draws=draws;draws();\n // 交易明細\n const tt=el(\"table\",{class:\"num\"}),h2=tt.insertRow();const TH=[\"訊號日\",\"進場依據\",\"進場日\",\"進場價\",\"出場日\",\"出場價\",\"進場評分\",\"進場 ATR\",\"停損\",\"損益\",\"成本\",\"持倉天數\",\"出場原因\"];for(const h of TH)h2.append(el(\"th\",{text:h}));\n for(const x of tr){const r=tt.insertRow();for(const [v,c] of [[x.signalDate],[x.rule===\"cross\"?\"負轉正\":\"評分達標\"],[x.entryDate],[fmt(x.entryPrice)],[x.exitDate],[fmt(x.exitPrice)],[fmt(x.scoreAtEntry,1)],[fmt(x.atrAtEntry,1)],[x.stop0==null?\"不設\":fmt(x.stop0)],[fmt(x.net),cls(x.net)],[fmt(x.cost)],[x.holdDays],[x.reason]]){const td=r.insertCell();td.textContent=v;if(c)td.className=c;}}\n const ex=el(\"div\",{class:\"btns\"}),b1=el(\"button\",{class:\"btn2\",text:\"匯出 CSV\"}),b2=el(\"button\",{class:\"btn2\",text:\"匯出 JSON\"});ex.append(b1,b2);\n b1.onclick=()=>download(\"taifex-trades.csv\",\"﻿\"+[TH.join(\",\"),...tr.map(x=>[x.signalDate,x.rule===\"cross\"?\"負轉正\":\"評分達標\",x.entryDate,x.entryPrice,x.exitDate,x.exitPrice,x.scoreAtEntry,x.atrAtEntry,x.stop0,x.net,x.cost,x.holdDays,x.reason].map(v=>`\"${String(v??\"\").replace(/\"/g,'\"\"')}\"`).join(\",\"))].join(\"\\n\"),\"text/csv\");\n b2.onclick=()=>download(\"taifex-backtest.json\",JSON.stringify({range:[D.bars[i0].d,D.bars[i1].d],config:BTR.cfg,paramsVersion:E.paramsVersion(BTR.s),strategyVersion:E.strategyVersion(BTR.s),settings:BTR.s,metrics:m,trades:tr},null,1),\"application/json\");\n out.append(card(`交易紀錄（${tr.length} 筆）`,ex,el(\"div\",{class:\"scroll\"},tt)));\n}\nfunction download(name,text,type){try{const a=document.createElement(\"a\");a.href=URL.createObjectURL(new Blob([text],{type}));a.download=name;document.body.append(a);a.click();a.remove();}\n catch(e){navigator.clipboard&&navigator.clipboard.writeText(text);alertMsg(\"無法下載，已改為複製到剪貼簿\");}}\nfunction alertMsg(t){$(\"bt_msg\").textContent=t;}\nfunction chartBox(id){const f=el(\"div\",{class:\"fig sm\"});f.append(document.createElementNS(\"http://www.w3.org/2000/svg\",\"svg\"));f.firstChild.id=id;return f;}\n/* AVWAP 圖：滑到（或點選）某個錨定點時，該線加粗、其他線淡化；點一下可固定，再點一次取消（手機用） */\nlet AVSEL=null;\nfunction avHL(k){const on=k!=null?k:AVSEL;const svg=$(\"ta_c3\");if(!svg)return;\n svg.querySelectorAll(\"path[data-key]\").forEach(p=>{const key=p.getAttribute(\"data-key\"),me=on!=null&&key===String(on);\n  p.style.opacity=on==null?\"1\":me?\"1\":key===\"c\"?\".45\":\".12\";p.setAttribute(\"stroke-width\",me?\"3.2\":\"1.6\");if(me)p.parentNode.appendChild(p);});\n document.querySelectorAll(\"#ta_avleg [data-av],#ta_av tr[data-av]\").forEach(e=>{const me=on!=null&&e.dataset.av===String(on);e.style.fontWeight=me?\"700\":\"\";e.style.opacity=on==null||me?\"1\":\".5\";e.style.background=me&&e.tagName===\"TR\"?\"var(--bg)\":\"\";});}\nfunction avBind(e,k){e.addEventListener(\"mouseenter\",()=>avHL(k));e.addEventListener(\"mouseleave\",()=>avHL(null));e.addEventListener(\"click\",()=>{AVSEL=AVSEL===k?null:k;avHL(null);});}\n/* ---------- 縱軸刻度與水平十字線（所有線圖共用） ---------- */\nfunction niceTicks(lo,hi,n){const span=hi-lo;if(!(span>0)||!isFinite(span))return {ticks:[lo],step:1};const raw=span/(n||4),p=Math.pow(10,Math.floor(Math.log10(raw))),m=raw/p,st=(m<1.5?1:m<3?2:m<7?5:10)*p,t=[];\n for(let v=Math.ceil(lo/st-1e-9)*st;v<=hi+st*1e-9;v+=st)t.push(Math.abs(v)<st*1e-9?0:+v.toPrecision(12));return {ticks:t,step:st};}\nconst yTick=(v,st)=>st>=1?fmt(Math.round(v)):fmt(v,st>=0.1?1:st>=0.01?2:3);\n/** 刻度格線與數字：左右側 side＝\"right\"（預設，寫在右側留白）或 \"left\"（寫在圖內左側） */\nfunction yGrid(x0,x1,y0,y1,lo,hi,n,o={}){const {ticks,step}=niceTicks(lo,hi,n),y=v=>y0+(hi-v)/(hi-lo)*(y1-y0),f=o.f||(v=>yTick(v,step));\n return ticks.map(v=>{const Y=y(v).toFixed(1);return `<line x1=\"${x0}\" x2=\"${x1}\" y1=\"${Y}\" y2=\"${Y}\" stroke=\"var(--line)\" stroke-width=\".8\"/>`+(o.side===\"left\"?`<text x=\"${x0+2}\" y=\"${(+Y-3).toFixed(1)}\" font-size=\"9.5\" fill=\"var(--mut)\" stroke=\"var(--card)\" stroke-width=\"3\" paint-order=\"stroke\">${f(v)}</text>`:`<text x=\"${x1+4}\" y=\"${(+Y+3.5).toFixed(1)}\" font-size=\"10\" fill=\"var(--mut)\">${f(v)}</text>`);}).join(\"\");}\n/** 滑鼠（或手指）所在高度畫一條水平線並標出數值。panels：[{x0,x1,y0,y1,lo,hi,f,side}]，y0 對應 hi、y1 對應 lo */\nfunction yHover(svg,panels){svg._yp=panels.filter(Boolean);yFixed(svg);\n if(svg._ypBound)return;svg._ypBound=1;const NS=\"http://www.w3.org/2000/svg\";\n const hide=()=>{const g=svg.querySelector(\".yh\");if(g)g.remove();};\n svg.addEventListener(\"pointermove\",ev=>{const P=svg._yp||[],r=svg.getBoundingClientRect(),px=ev.clientX-r.left,py=ev.clientY-r.top,p=P.find(q=>py>=q.y0&&py<=q.y1&&px>=q.x0-2);if(!p){hide();yFixed(svg);return;}\n  if(ev.pointerType!==\"mouse\"&&!(ev.buttons||ev.pressure))return;\n  yDraw(svg,p,p.hi-(py-p.y0)/(p.y1-p.y0)*(p.hi-p.lo));});\n svg.addEventListener(\"pointerleave\",()=>{hide();yFixed(svg);});}\n/** 在 panel p 的數值 v 畫水平線與數值標籤 */\nfunction yDraw(svg,p,v){const NS=\"http://www.w3.org/2000/svg\",py=p.y0+(p.hi-v)/(p.hi-p.lo)*(p.y1-p.y0),txt=(p.f||(x=>fmt(x,Math.abs(p.hi-p.lo)<5?2:Math.abs(p.hi-p.lo)<100?1:0)))(v);\n let g=svg.querySelector(\".yh\");if(!g){g=document.createElementNS(NS,\"g\");g.setAttribute(\"class\",\"yh\");g.setAttribute(\"pointer-events\",\"none\");svg.append(g);}\n const left=p.side===\"left\",w=Math.max(30,txt.length*6.2+8),lx=left?p.x0:p.x1+1;\n g.innerHTML=`<line x1=\"${p.x0}\" x2=\"${p.x1}\" y1=\"${py.toFixed(1)}\" y2=\"${py.toFixed(1)}\" stroke=\"var(--ink)\" stroke-width=\".8\" stroke-dasharray=\"3 3\" opacity=\".7\"/><rect x=\"${lx.toFixed(1)}\" y=\"${(py-8).toFixed(1)}\" width=\"${w.toFixed(1)}\" height=\"16\" rx=\"3\" fill=\"var(--ink)\"/><text x=\"${(lx+4).toFixed(1)}\" y=\"${(py+4).toFixed(1)}\" font-size=\"10.5\" font-weight=\"600\" fill=\"var(--bg)\">${txt}</text>`;}\n/** 用 ▲▼ 固定的水平線：重畫圖或滑鼠離開後仍保留 */\nfunction yFixed(svg){const f=svg._yfix,P=svg._yp||[];if(!f||!P[f.pi])return;const p=P[f.pi];f.v=Math.max(p.lo,Math.min(p.hi,f.v));yDraw(svg,p,f.v);}\nfunction yMove(svg,dir){const P=svg._yp||[];if(!P.length)return;let f=svg._yfix;if(!f||!P[f.pi])f=svg._yfix={pi:0,v:null};const p=P[f.pi];\n if(f.v==null)f.v=svg._yStart!=null&&svg._yStart>=p.lo&&svg._yStart<=p.hi?svg._yStart:(p.lo+p.hi)/2;else f.v+=dir*(p.hi-p.lo)/40;yFixed(svg);}\n/** 圖下方的移動按鈕：◀▶ 移動選取的日期、▲▼ 移動水平線。onX(±1) 由各圖自己決定怎麼移動 */\nfunction afterFig(fig,box){const nb=fig.nextElementSibling;(nb&&nb.classList.contains(\"navb\")?nb:fig).after(box);}\nfunction chartNav(svg,onX){svg._onX=onX;if(svg._navb)return;const fig=svg.parentElement,bar=el(\"div\",{class:\"navb\"});\n const mk=(t,title,fn)=>{const b=el(\"button\",{type:\"button\",text:t,title,\"aria-label\":title});b.onclick=fn;bar.append(b);};\n mk(\"◀\",\"前一天\",()=>svg._onX&&svg._onX(-1));mk(\"▶\",\"後一天\",()=>svg._onX&&svg._onX(1));bar.append(el(\"span\",{class:\"sp\"}));mk(\"▲\",\"水平線往上\",()=>yMove(svg,1));mk(\"▼\",\"水平線往下\",()=>yMove(svg,-1));\n fig.after(bar);svg._navb=bar;}\nfunction lineChart(svg,dates,series,o={}){\n const W=svg.clientWidth,Hh=svg.clientHeight;if(!W||!Hh)return;const n=dates.length,L=8,RP=W<520?40:62,T0=8,B0=20;\n let vals=series.flatMap(s=>s.v.filter(v=>v!=null&&isFinite(v)));if(o.marks)vals=vals.concat(o.marks.map(m=>m.y).filter(v=>v!=null));\n let lo=o.fixed?o.fixed[0]:Math.min(...vals),hi=o.fixed?o.fixed[1]:Math.max(...vals);if(o.zero){lo=Math.min(lo,0);hi=Math.max(hi,0);}if(hi===lo){hi+=1;lo-=1;}\n const x=k=>L+k/Math.max(1,n-1)*(W-RP-L),y=v=>T0+(hi-v)/(hi-lo)*(Hh-T0-B0);let g=yGrid(L,W-RP,T0,Hh-B0,lo,hi,4);\n if(o.zero)g+=`<line x1=\"${L}\" x2=\"${W-RP}\" y1=\"${y(0).toFixed(1)}\" y2=\"${y(0).toFixed(1)}\" stroke=\"var(--mut)\"/>`;\n for(const s of series){let d=\"\",pen=false;s.v.forEach((v,k)=>{if(v==null){pen=false;return;}d+=(pen?\"L\":\"M\")+x(k).toFixed(1)+\" \"+y(v).toFixed(1);pen=true;});\n  if(s.fill)g+=`<path d=\"${d}L${x(n-1).toFixed(1)} ${y(0).toFixed(1)}L${x(0).toFixed(1)} ${y(0).toFixed(1)}Z\" fill=\"${s.c}\" opacity=\".15\"/>`;\n  g+=`<path d=\"${d}\" fill=\"none\" stroke=\"${s.c}\" stroke-width=\"1.6\"${s.dash?` stroke-dasharray=\"${s.dash}\"`:\"\"}${s.key!=null?` data-key=\"${s.key}\" style=\"transition:opacity .15s,stroke-width .15s\"`:\"\"}/>`;}\n for(const m of o.marks||[]){if(m.k<0||m.y==null)continue;const X=x(m.k),Y=y(m.y);\n  if(m.shape===\"o\")g+=`<circle cx=\"${X}\" cy=\"${Y}\" r=\"3.5\" fill=\"${m.c}\"/>`;else if(m.shape===\"s\")g+=`<rect x=\"${X-3}\" y=\"${Y-3}\" width=\"6\" height=\"6\" fill=\"${m.c}\"/>`;else if(m.shape===\"d\")g+=`<path d=\"M${X} ${Y-4}L${X+4} ${Y}L${X} ${Y+4}L${X-4} ${Y}Z\" fill=\"${m.c}\"/>`;\n  else g+=`<path d=\"M${X-5} ${Y+(m.up?9:-9)}L${X+5} ${Y+(m.up?9:-9)}L${X} ${Y+(m.up?2:-2)}Z\" fill=\"${m.c}\"/>`;}\n g+=`<text x=\"${L}\" y=\"${Hh-4}\" font-size=\"10\" fill=\"var(--mut)\">${dates[0]||\"\"}</text><text x=\"${W-RP}\" y=\"${Hh-4}\" font-size=\"10\" fill=\"var(--mut)\" text-anchor=\"end\">${dates[n-1]||\"\"}</text>`;\n if(o.legend)g+=o.legend.map((t,k)=>`<text x=\"${L+6+k*80}\" y=\"${T0+10}\" font-size=\"11\" fill=\"${series[k].c}\">${t}</text>`).join(\"\");\n svg.innerHTML=g;yHover(svg,[{x0:L,x1:W-RP,y0:T0,y1:Hh-B0,lo,hi}]);\n const vals2=k=>series.filter(sr=>!sr.v.every(v=>v===sr.v[0])).map((sr,j)=>({c:sr.c,v:sr.v[k],name:o.legend&&o.legend[series.indexOf(sr)]}));\n lcBind(svg,{n,dates,x,L,RP,W,T0,Hh,B0,vals:vals2,f:v=>fmt(v,Math.abs(hi-lo)<5?2:Math.abs(hi-lo)<200?1:0)});}\n/** 折線／長條圖的「選取某一天」：點一下或滑過顯示當天日期與數值，◀▶ 逐日移動 */\nfunction lcBind(svg,c){svg._lc=c;if(svg._k!=null&&svg._k>=c.n)svg._k=null;\n if(!svg._lcBound){svg._lcBound=1;svg.style.touchAction=\"pan-y\";\n  const pick=ev=>{const C=svg._lc;if(!C)return;const r=svg.getBoundingClientRect(),px=ev.clientX-r.left;svg._k=Math.max(0,Math.min(C.n-1,Math.round(C.xi?C.xi(px):(px-C.L)/((C.W-C.RP-C.L)/Math.max(1,C.n-1)))));lcSel(svg);};\n  svg.addEventListener(\"pointerdown\",e=>{svg._drag=1;pick(e);});svg.addEventListener(\"pointermove\",e=>{if(svg._drag||e.pointerType===\"mouse\")pick(e);});\n  [\"pointerup\",\"pointercancel\"].forEach(t=>svg.addEventListener(t,()=>{svg._drag=0;}));}\n chartNav(svg,d=>{const C=svg._lc;if(!C)return;svg._k=svg._k==null?C.n-1:Math.max(0,Math.min(C.n-1,svg._k+d));lcSel(svg);});\n lcSel(svg);}\nfunction lcSel(svg){const C=svg._lc,k=svg._k,NS=\"http://www.w3.org/2000/svg\";let g=svg.querySelector(\".lcx\");if(k==null||!C){if(g)g.remove();return;}\n if(!g){g=document.createElementNS(NS,\"g\");g.setAttribute(\"class\",\"lcx\");g.setAttribute(\"pointer-events\",\"none\");svg.append(g);}\n const X=C.x(k),items=C.vals(k).filter(it=>it.v!=null&&isFinite(it.v)),txt=`${C.dates[k]||\"\"}`;\n let t=`<line x1=\"${X.toFixed(1)}\" x2=\"${X.toFixed(1)}\" y1=\"${C.T0}\" y2=\"${C.Hh-C.B0}\" stroke=\"var(--ink)\" stroke-dasharray=\"3 3\" opacity=\".6\"/>`;\n let parts=`<tspan fill=\"var(--ink)\" font-weight=\"600\">${txt}</tspan>`+items.map(it=>`<tspan fill=\"${it.c}\" dx=\"8\">${it.name?it.name+\" \":\"\"}${C.f(it.v)}</tspan>`).join(\"\");\n t+=`<text x=\"${(C.L+4).toFixed(1)}\" y=\"${(C.T0+12).toFixed(1)}\" font-size=\"11\" stroke=\"var(--card)\" stroke-width=\"3\" paint-order=\"stroke\">${parts}</text>`;g.innerHTML=t;}\nfunction barChart(svg,labels,values){\n const W=svg.clientWidth,Hh=svg.clientHeight;if(!W||!Hh||!values.length)return;const n=values.length,L=8,RP=W<520?40:62,T0=8,B0=20;\n let lo=Math.min(0,...values),hi=Math.max(0,...values);if(hi===lo)hi+=1;const y=v=>T0+(hi-v)/(hi-lo)*(Hh-T0-B0),bw=(W-RP-L)/n;\n let g=`<line x1=\"${L}\" x2=\"${W-RP}\" y1=\"${y(0)}\" y2=\"${y(0)}\" stroke=\"var(--mut)\"/>`;\n values.forEach((v,k)=>{const a=y(Math.max(v,0)),b=y(Math.min(v,0));g+=`<rect x=\"${(L+k*bw+bw*.15).toFixed(1)}\" y=\"${a.toFixed(1)}\" width=\"${Math.max(1,bw*.7).toFixed(1)}\" height=\"${Math.max(.5,b-a).toFixed(1)}\" fill=\"${v>=0?\"var(--up)\":\"var(--dn)\"}\"/>`;});\n g=yGrid(L,W-RP,T0,Hh-B0,lo,hi,4)+g;\n g+=`<text x=\"${L}\" y=\"${Hh-4}\" font-size=\"10\" fill=\"var(--mut)\">${labels[0]}</text><text x=\"${W-RP}\" y=\"${Hh-4}\" font-size=\"10\" fill=\"var(--mut)\" text-anchor=\"end\">${labels[n-1]}</text>`;svg.innerHTML=g;yHover(svg,[{x0:L,x1:W-RP,y0:T0,y1:Hh-B0,lo,hi}]);\n lcBind(svg,{n,dates:labels,x:k=>L+(k+.5)*bw,xi:px=>(px-L)/bw-.5,L,RP,W,T0,Hh,B0,vals:k=>[{c:values[k]>=0?\"var(--up)\":\"var(--dn)\",v:values[k]}],f:v=>fmt(v,Math.abs(hi-lo)<5?2:0)});}\nconst ro2=new ResizeObserver(()=>{if(BTR&&BTR.draws&&!$(\"v3\").classList.contains(\"hide\"))BTR.draws();});ro2.observe($(\"v3\"));\n\n/* 評分有效性 */\n$(\"bt_perf\").onclick=async()=>{\n const s=btSettings();try{const D=await btData(s),[i0,i1]=btRange(D);\n  const p=BT.scorePerformance(D.ctx,D.ser.SC,{from:i0,to:i1,thresholds:{strongBull:50,bull:20,bear:-20,strongBear:-50}});\n  const out=$(\"bt_out\");const t=el(\"table\",{class:\"num\"}),hd=t.insertRow();for(const h of [\"分組\",\"樣本\",\"觀察天數\",\"平均報酬 %\",\"中位數 %\",\"標準差\",\"上漲比例 %\",\"平均 MFE %\",\"平均 MAE %\",\"約略獨立樣本\"])hd.append(el(\"th\",{text:h}));\n  for(const r of p.rows)for(const h of p.horizons){const x=r.h[h],tr=t.insertRow();for(const [v,c] of [[h===p.horizons[0]?r.name:\"\"],[h===p.horizons[0]?r.samples:\"\"],[h+\" 日\"],[x?fmt(x.mean,2):\"—\",x?cls(x.mean):\"\"],[x?fmt(x.median,2):\"—\"],[x?fmt(x.std,2):\"—\"],[x?fmt(x.up,0):\"—\"],[x?fmt(x.mfe,2):\"—\"],[x?fmt(x.mae,2):\"—\"],[x?x.indepApprox:\"—\"]]){const td=tr.insertCell();td.textContent=v;if(c)td.className=c;}}\n  out.prepend(card(`多空評分有效性（${p.from} ～ ${p.to}）`,el(\"div\",{class:\"err\",text:p.note}),el(\"div\",{class:\"scroll\"},t),el(\"p\",{class:\"note\",text:\"報酬＝(N 日後收盤 − 當日收盤) ÷ 當日原始收盤價；MFE／MAE＝之後 N 日內最高價／最低價相對當日收盤的最大有利／不利波動。\"})));\n  $(\"bt_msg\").textContent=\"評分有效性分析完成\";}catch(e){$(\"bt_msg\").textContent=\"分析失敗：\"+e.message;}\n};\n\n/* 樣本外（70／30） */\n$(\"bt_oos\").onclick=async()=>{\n const s=btSettings();try{const D=await btData(s),[i0,i1]=btRange(D),sp=BT.split(i0,i1,0.7),sig=null;\n  const tr=BT.simulate(D.ctx,sig,D.ser.SC,{...btCfg(s),from:sp.train[0],to:sp.train[1]}),te=BT.simulate(D.ctx,sig,D.ser.SC,{...btCfg(s),from:sp.test[0],to:sp.test[1]});\n  const t=el(\"table\",{class:\"num\"}),hd=t.insertRow();for(const h of [\"期間\",\"日期\",\"淨損益\",\"報酬率\",\"勝率\",\"最大回撤\",\"PF\",\"期望值\",\"交易數\"])hd.append(el(\"th\",{text:h}));\n  for(const [l,r,a] of [[\"訓練（前 70%）\",tr,sp.train],[\"樣本外（後 30%）\",te,sp.test]]){const m=r.metrics,row=t.insertRow();for(const [v,c] of [[l],[`${D.bars[a[0]].d} ～ ${D.bars[a[1]].d}`],[fmt(m.netPnL),cls(m.netPnL)],[fmt(m.totalReturn,1)+\"%\"],[m.trades?fmt(m.winRate,0)+\"%\":\"—\"],[fmt(m.maxDD)],[mfmt(m.profitFactor,2)],[fmt(m.expectancy)],[fmt(m.trades)]]){const td=row.insertCell();td.textContent=v;if(c)td.className=c;}}\n  const w=[];if(te.metrics.trades<30)w.push(`樣本外只有 ${te.metrics.trades} 筆交易，樣本數不足，不能宣稱策略具有已驗證的統計優勢。`);\n  $(\"bt_out\").prepend(card(\"樣本外驗證（依時間切分，不打亂）\",warnBox(w),el(\"div\",{class:\"scroll\"},t),el(\"p\",{class:\"note\",text:\"目前參數若是看過樣本外結果後反覆調整得來，樣本外期間就不再是獨立驗證。\"})));\n  $(\"bt_msg\").textContent=\"樣本外驗證完成\";}catch(e){$(\"bt_msg\").textContent=\"驗證失敗：\"+e.message;}\n};\n\n/* 參數敏感度＋Walk-forward */\nasync function sensCompute(){\n const s0=btSettings(),D=await btData(s0),[i0,i1]=btRange(D),sp=BT.split(i0,i1,0.7);\n const parse=t=>t.split(/[,，\\s]+/).map(parseFloat).filter(isFinite);\n const p1=$(\"se_p1\").value,v1=parse($(\"se_v1\").value),p2=$(\"se_p2\").value,v2=p2?parse($(\"se_v2\").value):null;\n const combos=BT.grid(p1,v1,p2||null,v2);const out=[];\n for(let k=0;k<combos.length;k++){\n  $(\"se_msg\").textContent=`計算第 ${k+1}/${combos.length} 組…`;await sleep(0);\n  const s=E.clone(s0);for(const [p,v] of Object.entries(combos[k]))BT.setPath(s,p,v);\n  const errs=E.validate(s);if(errs.length){out.push({combo:combos[k],error:errs[0]});continue;}\n  let ctx=D.ctx,ser=D.ser;if(Object.keys(combos[k]).some(BT.affectsScore)){ctx=E.prepare(D.bars,s);ser=BT.series(E,ctx);}\n  const sig=null,cfg={...btCfg(s),COV:ser.COV,RAW:ser.RAW,KEY:ser.KEY};\n  const tr=BT.simulate(ctx,sig,ser.SC,{...cfg,from:sp.train[0],to:sp.train[1]}).metrics,te=BT.simulate(ctx,sig,ser.SC,{...cfg,from:sp.test[0],to:sp.test[1]}).metrics;\n  out.push({combo:combos[k],s,cfg,tr,te,obj:BT.objective(tr),ctx,ser,sig});\n }\n return {out,D,i0,i1,sp,p1,p2,v1,v2,s0};\n}\n$(\"se_run\").onclick=async()=>{\n try{const r=await sensCompute(),box=$(\"se_out\");box.innerHTML=\"\";const ok=r.out.filter(x=>!x.error);\n  const best=ok.filter(x=>isFinite(x.obj)).sort((a,b)=>b.obj-a.obj)[0];   // 全部未達最低交易數時不挑「最佳」\n  const t=el(\"table\",{class:\"num\"}),hd=t.insertRow();for(const h of [\"參數\",\"訓練 淨損益\",\"訓練 PF\",\"訓練 回撤\",\"訓練 交易\",\"樣本外 淨損益\",\"樣本外 PF\",\"樣本外 回撤\",\"樣本外 交易\",\"相鄰樣本外平均\",\"穩健度\"])hd.append(el(\"th\",{text:h}));\n  const pos=x=>[r.v1.indexOf(x.combo[r.p1]),r.p2?r.v2.indexOf(x.combo[r.p2]):0],cur=p=>p.split(\".\").reduce((o,k)=>o==null?o:o[k],r.s0);\n  const RB=BT.robustness(r.out,k=>{const [a,b]=pos(r.out[k]);return r.out.filter((y,j)=>{if(j===k)return false;const [c,d]=pos(y);return Math.abs(a-c)+Math.abs(b-d)===1;});});\n  const lab=c=>Object.entries(c).map(([p,v])=>`${(BT.SENS_PARAMS.find(x=>x[0]===p)||[p,p])[1]}=${v}${cur(p)===v?\"（目前）\":\"\"}`).join(\"，\");\n  for(const x of r.out){const row=t.insertRow();if(x.error){row.insertCell().textContent=lab(x.combo);const c=row.insertCell();c.colSpan=8;c.textContent=x.error;continue;}\n   const rb=RB[r.out.indexOf(x)]||{};\n   for(const [v,c] of [[lab(x.combo)+(x===best?\"　★\":\"\")],[fmt(x.tr.netPnL),cls(x.tr.netPnL)],[mfmt(x.tr.profitFactor,2)],[fmt(x.tr.maxDD)],[x.tr.trades],[fmt(x.te.netPnL),cls(x.te.netPnL)],[mfmt(x.te.profitFactor,2)],[fmt(x.te.maxDD)],[x.te.trades],[rb.neighborTestMean==null?\"—\":fmt(rb.neighborTestMean)],[rb.label||\"—\",rb.label===\"穩健\"?\"up\":/孤峰|不穩/.test(rb.label||\"\")?\"warn\":\"\"]]){const td=row.insertCell();td.textContent=v;if(c)td.className=c;}}\n  box.append(el(\"div\",{class:\"scroll\"},t));\n  const rob=ok.filter((x,k)=>(RB[r.out.indexOf(x)]||{}).label===\"穩健\");\n  box.append(el(\"p\",{text:rob.length?`穩健區（訓練與樣本外都賺、相鄰數值也都賺且結果相近）：${rob.map(x=>lab(x.combo)).join(\"；\")}。優先在這個範圍內選，而不是挑單一最高點。`:\"沒有任何組合同時符合「訓練、樣本外、相鄰數值都賺」：這組參數對結果很敏感，建議維持預設或擴大資料再測。\"}));\n  if(best)box.append(el(\"p\",{text:`★ 依訓練期間挑出：${lab(best.combo)}（交易 ${best.tr.trades} 筆、淨損益÷回撤 ${fmt(best.obj,2)}）。它在樣本外的淨損益 ${fmt(best.te.netPnL)}、交易 ${best.te.trades} 筆。`}));\n  else box.append(el(\"div\",{class:\"err\",text:\"沒有任何組合在訓練期間達到 10 筆交易，無法挑選參數。\"}));\n  if(ok.some(x=>x.te.trades<30))box.append(el(\"div\",{class:\"err\",text:\"多數組合的樣本外交易少於 30 筆，結果僅供參考，不能宣稱具有統計優勢。\"}));\n  if(r.p2&&r.v2&&r.v2.length){const met=$(\"se_metric\").value,val=x=>!x||x.error?null:met===\"obj\"?(isFinite(x.obj)?x.obj:null):met===\"net\"?x.tr.netPnL:met===\"pf\"?(isFinite(x.tr.profitFactor)?x.tr.profitFactor:null):x.te.netPnL;\n   const vs=ok.map(val).filter(v=>v!=null),mx=Math.max(...vs.map(Math.abs),1e-9);\n   const hm=el(\"div\",{class:\"hm\",style:`grid-template-columns:auto repeat(${r.v2.length},minmax(0,1fr))`});hm.append(el(\"div\",{text:\"\"}));for(const b of r.v2)hm.append(el(\"div\",{class:\"note\",text:String(b)}));\n   for(const a of r.v1){hm.append(el(\"div\",{class:\"note\",text:String(a)}));for(const b of r.v2){const x=r.out.find(o=>o.combo[r.p1]===a&&o.combo[r.p2]===b),v=val(x);\n    const c=el(\"div\",{text:v==null?\"—\":fmt(v,met===\"pf\"||met===\"obj\"?2:0)});if(v!=null)c.style.background=`color-mix(in srgb, ${v>=0?\"var(--up)\":\"var(--dn)\"} ${Math.round(Math.abs(v)/mx*70)}%, var(--bg))`;hm.append(c);}}\n   box.append(el(\"h3\",{text:`熱力圖：列＝${(BT.SENS_PARAMS.find(x=>x[0]===r.p1)||[])[1]}、欄＝${(BT.SENS_PARAMS.find(x=>x[0]===r.p2)||[])[1]}`}),hm);}\n  box.append(el(\"p\",{class:\"note\",text:\"不要只挑歷史報酬最高的組合：同時看最大回撤、交易次數、相鄰參數是否也穩定，以及樣本外結果。\"}));\n  $(\"se_msg\").textContent=`完成 ${r.out.length} 組`;\n }catch(e){$(\"se_msg\").textContent=\"分析失敗：\"+e.message;console.error(e);}\n};\n$(\"se_wf\").onclick=async()=>{\n try{const r=await sensCompute(),box=$(\"se_out\");box.innerHTML=\"\";const ok=r.out.filter(x=>!x.error);\n  const wins=BT.wfWindows(r.D.bars,r.i0,r.i1,24,6);\n  if(wins.length<2){box.append(el(\"div\",{class:\"err\",text:\"資料不足以做 Walk-forward（需要至少 24 個月訓練＋2 段 6 個月測試）。請增加下載年數。\"}));$(\"se_msg\").textContent=\"\";return;}\n  const t=el(\"table\",{class:\"num\"}),hd=t.insertRow();for(const h of [\"訓練期間\",\"測試期間\",\"訓練期挑出的參數\",\"測試 淨損益\",\"測試 交易\",\"測試 回撤\"])hd.append(el(\"th\",{text:h}));\n  let tot=0,ntr=0;const lab=c=>Object.entries(c).map(([p,v])=>`${(BT.SENS_PARAMS.find(x=>x[0]===p)||[p,p])[1]}=${v}`).join(\"，\");\n  $(\"se_msg\").textContent=\"滾動驗證計算中…\";await sleep(0);\n  for(const row0 of BT.walkForward(ok,wins,5)){const W2=row0.win,te=row0.test,u=row0.used;\n   if(te){tot+=te.netPnL;ntr+=te.trades;}\n   const row=t.insertRow();for(const [v,c] of [[`${r.D.bars[W2.train[0]].d}～${r.D.bars[W2.train[1]].d}`],[`${r.D.bars[W2.test[0]].d}～${r.D.bars[W2.test[1]].d}`],[te?`${lab(row0.best.combo)}（實際：進 ${u.scoreEntry}／出 ${u.scoreExitThr}／停損 ${u.scoreStopATR}×ATR）`:\"訓練期所有組合都不足 5 筆交易，不挑參數\"],[te?fmt(te.netPnL):\"—\",te?cls(te.netPnL):\"\"],[te?te.trades:\"—\"],[te?fmt(te.maxDD):\"—\"]]){const td=row.insertCell();td.textContent=v;if(c)td.className=c;}}\n  box.append(el(\"h3\",{text:\"Walk-forward 滾動式樣本外驗證（訓練 24 個月、測試 6 個月、每次前進 6 個月）\"}),el(\"div\",{class:\"scroll\"},t),el(\"p\",{text:`各段樣本外合計淨損益 ${fmt(tot)}、交易 ${ntr} 筆。`}));\n  if(ntr<30)box.append(el(\"div\",{class:\"err\",text:\"樣本外合計交易少於 30 筆，樣本數不足，不能宣稱策略具有已驗證的統計優勢。\"}));\n  $(\"se_msg\").textContent=\"Walk-forward 完成\";\n }catch(e){$(\"se_msg\").textContent=\"分析失敗：\"+e.message;console.error(e);}\n};\n/* ---------- 技術分析頁 ---------- */\nlet TAK=\"rsi\";const AVC=[\"#e09b00\",\"#2f7de1\",\"#9b51e0\",\"#0a9e9e\",\"#e8590c\",\"#c2185b\",\"#5d4037\",\"#607d8b\",\"#43a047\"];\ndocument.querySelectorAll(\"#ta_sel button\").forEach(b=>b.onclick=()=>{document.querySelectorAll(\"#ta_sel button\").forEach(x=>x.classList.toggle(\"on\",x===b));TAK=b.dataset.k;taDraw();});\n$(\"ta_custom\").addEventListener(\"change\",()=>{if(!S)return;S.indicators.avwap.custom=$(\"ta_custom\").value||\"\";run();});\nfunction taRender(){\n if(!R||!R.tech){return;}const T=R.tech,t=T.trend,I=S.indicators;$(\"ta_n\").textContent=I.adx.n;\n const g=$(\"ta_trend\");g.innerHTML=\"\";for(const [l,v,c] of [[\"ADX\",t.adx],[\"+DI\",t.pdi,1],[\"−DI\",t.mdi,-1],[\"DI 差（+DI − −DI）\",t.diDiff,\"s\"],[\"ADX 3 日變化\",t.ch3,\"s\"],[\"5 日變化\",t.ch5,\"s\"],[\"10 日變化\",t.ch10,\"s\"]])\n  g.append(el(\"div\",{},l,el(\"b\",{class:c===\"s\"?cls(v):c===1?\"up\":c===-1?\"dn\":\"\",text:v==null?\"—\":(c===\"s\"?sgn(v):\"\")+fmt(v,1)})));\n $(\"ta_tdesc\").textContent=`${t.cls}；${t.dir}；${t.strength}。${t.lastCross?`最近交叉：${t.lastCross.d} ${t.lastCross.label}。`:\"近 60 日沒有 DI 交叉。\"}`;\n const w=T.weekly;$(\"ta_week\").textContent=`週線 ADX ${fmt(w.adx,1)}（${w.cls}，${w.dir}；+DI ${fmt(w.pdi,1)}、−DI ${fmt(w.mdi,1)}；3 週變化 ${w.ch3==null?\"—\":sgn(w.ch3)+fmt(w.ch3,1)}）。本週 K 若未收完，最後一根屬暫時值。`;\n const m=T.momentum,tb=$(\"ta_mom\");tb.innerHTML=\"\";const hd=tb.insertRow();for(const h of [\"指標\",\"數值\",\"狀態\",\"最近事件\"])hd.append(el(\"th\",{text:h}));\n const row=(a,b,c,d)=>{const r=tb.insertRow();for(const v of [a,b,c,d]){const td=r.insertCell();td.textContent=v??\"—\";td.style.whiteSpace=\"normal\";}};\n row(`RSI(${I.rsi.n})`,fmt(m.rsi.value,1),m.rsi.state+(m.rsi.slope3!=null?`，3 日 ${sgn(m.rsi.slope3)}${fmt(m.rsi.slope3,1)}`:\"\"),m.rsi.cross50);\n row(`KD(${I.kd.n},${I.kd.k},${I.kd.d})`,`K ${fmt(m.kd.k,1)}／D ${fmt(m.kd.d,1)}`,m.kd.dull||\"—\",m.kd.cross);\n row(`CCI(${I.cci.n})`,fmt(m.cci.value,1),`${m.cci.zone}，${m.cci.trend}`,m.cci.zeroCross);\n row(`Williams %R(${I.wr.n})`,fmt(m.wr.value,1),m.wr.state,m.wr.exit);\n row(`Parabolic SAR(${I.sar.af},${I.sar.max})`,fmt(m.sar.value),m.sar.dir,\"\");\n if(m.obv)row(`OBV（MA${I.obv.ma}）`,fmt(m.obv.value),`${m.obv.aboveMa==null?\"—\":m.obv.aboveMa?\"在均線上\":\"在均線下\"}；5／10／20 日方向 ${[m.obv.dir5,m.obv.dir10,m.obv.dir20].map(x=>x==null?\"—\":x>0?\"↑\":x<0?\"↓\":\"→\").join(\" \")}`,\"\");\n else row(\"OBV\",\"—\",\"沒有成交量資料\",\"\");\n const dv=$(\"ta_div\");dv.innerHTML=\"\";if(!T.divergences.length)dv.append(el(\"p\",{class:\"note\",text:`最近 ${I.div.recent} 個交易日內沒有偵測到背離。`}));\n else{const ul=el(\"ul\",{class:\"chk\"});for(const x of T.divergences)ul.append(el(\"li\",{},el(\"i\",{class:x.type.includes(\"Bull\")?\"up\":\"dn\",text:x.type.includes(\"Bull\")?\"▲\":\"▼\"}),el(\"span\",{text:`${x.ind}：${x.label}（${x.from} → ${x.to}）　${x.detail}`})));dv.append(ul);}\n $(\"ta_avnote\").textContent=T.avwap.note+\"。錨定點只用當時已確認的高低點，不會事後挑選。\";\n const at=$(\"ta_av\");at.innerHTML=\"\";const ah=at.insertRow();for(const h of [\"錨定\",\"日期\",\"AVWAP\",\"斜率／日\",\"現價差距\",\"乖離\",\"狀態\",\"回測守穩\"])ah.append(el(\"th\",{text:h}));\n T.avwap.lines.forEach((x,k)=>{const r=at.insertRow();for(const [v,c] of [[x.label],[x.d],[fmt(x.value,1)],[x.slope==null?\"—\":sgn(x.slope)+fmt(x.slope,1),cls(x.slope)],[x.diff==null?\"—\":sgn(x.diff)+fmt(x.diff),cls(x.diff)],[x.bias==null?\"—\":sgn(x.bias)+fmt(x.bias,2)+\"%\"],[x.state,x.state===\"站上\"?\"up\":x.state===\"跌破\"?\"dn\":\"\"],[x.retestHeld?\"是\":\"否\"]]){const td=r.insertCell();td.textContent=v;if(c)td.className=c;}\n  r.cells[0].style.color=AVC[k%AVC.length];r.dataset.av=k;avBind(r,k);});\n $(\"ta_avleg\").innerHTML=\"\";$(\"ta_avleg\").append(el(\"span\",{},el(\"i\",{style:\"background:var(--ink)\"}),\"收盤\"));T.avwap.lines.forEach((x,k)=>{const sp=el(\"span\",{},el(\"i\",{style:`background:${AVC[k%AVC.length]}`}),x.label);sp.dataset.av=k;sp.style.cursor=\"pointer\";avBind(sp,k);$(\"ta_avleg\").append(sp);});\n const v=T.volatility,vb=$(\"ta_vol\");vb.innerHTML=\"\";for(const [l,val] of [[\"波動分類\",v.cls],[\"綜合百分位\",v.score==null?\"—\":fmt(v.score,0)],[\"ATR 百分位\",v.atrPct==null?\"—\":fmt(v.atrPct,0)],[\"布林帶寬百分位\",v.bwPct==null?\"—\":fmt(v.bwPct,0)]])vb.append(el(\"div\",{},l,el(\"b\",{text:val})));\n $(\"ta_volnote\").textContent=`${v.note}。資料覆蓋率 ${fmt(v.coverage,0)}%，尚缺：${v.missing.join(\"、\")}。`;\n taDraw();\n}\nfunction taDraw(){\n if(!R||!R._ctx||$(\"v4\").classList.contains(\"hide\"))return;const ctx=R._ctx,X=ctx.X,n=ctx.bars.length,N=Math.min(120,n),st=n-N,dates=ctx.bars.slice(st).map(b=>b.d),sl=a=>a.slice(st);\n const cr=[];for(let i=st+1;i<n;i++){const a=X.adx.pdi,b=X.adx.mdi;if(a[i-1]!=null&&b[i-1]!=null){if(a[i-1]<=b[i-1]&&a[i]>b[i])cr.push({k:i-st,y:a[i],up:true,c:\"var(--up)\"});if(a[i-1]>=b[i-1]&&a[i]<b[i])cr.push({k:i-st,y:a[i],up:false,c:\"var(--dn)\"});}}\n lineChart($(\"ta_c1\"),dates,[{v:sl(X.adx.adx),c:\"var(--ink)\"},{v:sl(X.adx.pdi),c:\"var(--up)\"},{v:sl(X.adx.mdi),c:\"var(--dn)\"}],{fixed:[0,Math.max(60,...sl(X.adx.adx).filter(v=>v!=null))],marks:cr});\n const I=S.indicators,c2=$(\"ta_c2\");\n if(TAK===\"rsi\")lineChart(c2,dates,[{v:sl(X.rsi),c:\"var(--ink)\"},{v:dates.map(()=>I.rsi.ob),c:\"var(--up)\",dash:\"3 3\"},{v:dates.map(()=>50),c:\"var(--mut)\",dash:\"2 3\"},{v:dates.map(()=>I.rsi.os),c:\"var(--dn)\",dash:\"3 3\"}],{fixed:[0,100]});\n if(TAK===\"kd\")lineChart(c2,dates,[{v:sl(X.kd.K),c:\"var(--ink)\"},{v:sl(X.kd.D),c:\"#e8590c\"},{v:dates.map(()=>I.kd.hi),c:\"var(--up)\",dash:\"3 3\"},{v:dates.map(()=>I.kd.lo),c:\"var(--dn)\",dash:\"3 3\"}],{fixed:[0,100],legend:[\"K\",\"D\"]});\n if(TAK===\"cci\")lineChart(c2,dates,[{v:sl(X.cci),c:\"var(--ink)\"},{v:dates.map(()=>100),c:\"var(--up)\",dash:\"3 3\"},{v:dates.map(()=>-100),c:\"var(--dn)\",dash:\"3 3\"}],{zero:true});\n if(TAK===\"wr\")lineChart(c2,dates,[{v:sl(X.wr),c:\"var(--ink)\"},{v:dates.map(()=>I.wr.ob),c:\"var(--up)\",dash:\"3 3\"},{v:dates.map(()=>I.wr.os),c:\"var(--dn)\",dash:\"3 3\"}],{fixed:[-100,0]});\n if(TAK===\"obv\")lineChart(c2,dates,[{v:sl(X.obv),c:\"var(--ink)\"},{v:sl(X.obvMa),c:\"#e8590c\",dash:\"4 3\"}],{legend:[\"OBV\",\"MA\"]});\n if(TAK===\"sar\")lineChart(c2,dates,[{v:sl(ctx.C),c:\"var(--ink)\"}],{marks:sl(X.sar.sar).map((y,k)=>({k,y,shape:\"o\",c:X.sar.dir[st+k]===1?\"var(--up)\":\"var(--dn)\"}))});\n const lines=(R.tech.avwap.lines||[]).map((a,k)=>({v:dates.map((_,j)=>st+j>=a.i?E.r2(Indicators.avwapAt(X,a.i,st+j)):null),c:AVC[k%AVC.length],key:k}));\n lineChart($(\"ta_c3\"),dates,[{v:sl(ctx.C),c:\"var(--ink)\",key:\"c\"},...lines],{});\n const svg3=$(\"ta_c3\");if(!svg3._avBound){svg3._avBound=1;svg3.addEventListener(\"mouseover\",e=>{const k=e.target.getAttribute&&e.target.getAttribute(\"data-key\");if(k!=null&&k!==\"c\")avHL(+k);});svg3.addEventListener(\"mouseout\",()=>avHL(null));}\n avHL(null);\n}\nconst ro4=new ResizeObserver(()=>taDraw());[\"ta_f1\",\"ta_f2\",\"ta_f3\"].forEach(id=>ro4.observe($(id)));\n$(\"go\").onclick=async()=>{\n $(\"go\").disabled=true;goText(LASTQ?\"更新中…\":\"取得報價中…\");\n try{\n  const t0=performance.now(),qp=fetch(`/api/quote?product=${encodeURIComponent(S.product)}&session=${encodeURIComponent(S.session)}&primary=${encodeURIComponent(S.quotePrimary||\"yahoo\")}`).then(r=>{if(r.status===429)throw new Error(\"HTTP 429 請求太頻繁\");return r.json();});\n  // 快速更新：歷史日 K 與證交所資料 30 分鐘內不重讀，只抓報價（省下解析大量快取的時間）\n  const reuse=H&&H.raw&&HIST_AT&&Date.now()-HIST_AT<30*60e3&&HIST_KEY===S.product+\"|\"+S.history_days+\"|\"+S.volume.source;\n  const hp=reuse?Promise.resolve(H):getHistory((k,n)=>{if(n>1)goText(`下載歷史 K 線 ${k}/${n}…`);});\n  const sp=reuse?Promise.resolve(SA):getSpotAmt(E.addDays(tpeToday(),S.volume.source===\"spot\"?-S.history_days-10:-200)).catch(e=>({map:{},idx:{},warnings:[\"加權指數成交金額下載失敗：\"+e.message]}));   // K 線圖疊加現貨也需要\n  let qErr=null;\n  [Q,H,SA]=await Promise.all([qp.catch(e=>{qErr=e.message;return {errors:[\"報價伺服器連線失敗：\"+e.message],quote:null,session:E.pickSession(S.session,Date.now()),multiplier:{TXF:200,MXF:50,TMF:10}[S.product]};}),hp,sp]);\n  qDiag(Q,performance.now()-t0,qErr);\n  if(!reuse){HIST_AT=Date.now();HIST_KEY=S.product+\"|\"+S.history_days+\"|\"+S.volume.source;if(SA&&H&&H.warnings)H.warnings.push(...SA.warnings);}\n  // 第二層備援：連 Worker 的備援都失敗時，用手機上已下載的期交所日 K\n  if(Q&&!Q.quote&&H&&H.raw){const fb=E.quoteFromDaily(H.raw,S.product);if(fb){Q.quote=fb.latest;Q.fallback=true;Q.errors=[...(Q.errors||[]),\"已改用手機上已下載的期交所每日行情收盤價，不是即時價\"];\n   Q.other={session:Q.session===\"night\"?\"day\":\"night\",quote:Q.session===\"night\"?fb.day:fb.night};}}\n  run();\n }catch(e){$(\"errs\").innerHTML=\"\";MSGS=[];msg(\"連線失敗：\"+e.message,true);}\n $(\"go\").disabled=false;$(\"go\").textContent=\"取得即時報價\";LASTQ=Date.now();qStatus();\n};\n/* ---------- 自動更新報價：開啟時取一次，盤中依設定間隔更新；失敗時自動放慢、恢復後回到設定值；畫面在背景時暫停 ---------- */\nlet LASTQ=0,HIST_AT=0,HIST_KEY=\"\",QT=null,QDELAY=0;const QD=[];   // QD：最近 120 次報價的診斷紀錄\nconst baseMs=()=>Math.max(5,Math.min(60,(S&&S.quoteRefreshSec)||10))*1000;\nfunction goText(t){$(\"go\").textContent=t;$(\"qstat\").textContent=t;}\nfunction qDiag(Q,ms,err){const q=Q&&Q.quote,ok=!!(q&&!err&&(q.yahoo||!Q.fallback||Q.primary!==\"yahoo\"));\n QD.push({t:Date.now(),ms:Math.round(ms),ok,err:err||(!q?(Q&&Q.errors||[])[0]:null),price:q?q.price:null,dt:q?`${q.date}${String(q.time).padStart(6,\"0\").slice(0,4)}`:null,src:q?(q.yahoo?\"Yahoo\":Q.fallback?\"備援\":\"期交所\"):null});if(QD.length>120)QD.shift();\n // 放慢：連續失敗時間隔加倍（最多 60 秒）；成功一次就回到設定值\n const base=baseMs(),fails=(()=>{let n=0;for(let i=QD.length-1;i>=0&&!QD[i].ok;i--)n++;return n;})();QDELAY=fails?Math.min(60e3,base*2**Math.min(fails,4)):base;}\nfunction qStatus(){const open=/open/.test(E.marketState(Date.now())),t=LASTQ?new Date(LASTQ).toLocaleTimeString(\"zh-TW\",{hour12:false}):\"—\",d=Math.round((QDELAY||baseMs())/1000);\n $(\"qstat\").textContent=open?`盤中每 ${d} 秒自動更新${QDELAY>baseMs()?\"（連線不穩，暫時放慢）\":\"\"}｜上次更新 ${t}`:`目前休市，不自動更新｜上次更新 ${t}（重新開啟 App 會再取一次）`;qDiagRender();}\nfunction qSchedule(){clearTimeout(QT);QT=setTimeout(async()=>{await autoQuote(false);qSchedule();},QDELAY||baseMs());}\nasync function autoQuote(force){if($(\"go\").disabled)return;if(!force&&(document.visibilityState!==\"visible\"||!/open/.test(E.marketState(Date.now()))))return;await $(\"go\").onclick();}\ndocument.addEventListener(\"visibilitychange\",()=>{if(document.visibilityState===\"visible\"&&Date.now()-LASTQ>=baseMs())autoQuote(!LASTQ).then(qSchedule);});\ndocument.addEventListener(\"visibilitychange\",()=>{if(document.visibilityState===\"visible\"&&Date.now()-SYLAST>60e3)syPull();});\nsetTimeout(()=>syPull(),1200);\nsetInterval(()=>{if(LASTQ&&!$(\"go\").disabled)qStatus();},60e3);   // 開收盤切換時更新狀態文字\nfunction qDiagRender(){\n const box=$(\"qdiag\");if(!box)return;box.innerHTML=\"\";const R2=QD.slice(-40);if(!R2.length){box.textContent=\"尚無紀錄\";return;}\n const ok=R2.filter(x=>x.ok),lat=ok.map(x=>x.ms).sort((a,b)=>a-b),p=k=>lat.length?lat[Math.min(lat.length-1,Math.floor(lat.length*k))]:null;\n let chg=0,lastP=null,chgT=[];for(const x of R2){if(x.price==null)continue;if(lastP!=null&&x.price!==lastP){chg++;chgT.push(x.t);}lastP=x.price;}\n const gaps=chgT.slice(1).map((t,i)=>(t-chgT[i])/1000).sort((a,b)=>a-b),med=gaps.length?gaps[gaps.length>>1]:null,span=(R2[R2.length-1].t-R2[0].t)/1000;\n const dts=[...new Set(R2.map(x=>x.dt).filter(Boolean))].length,src=[...new Set(R2.map(x=>x.src).filter(Boolean))].join(\"、\");\n const t=el(\"table\",{class:\"kv\"});\n kv(t,\"最近紀錄\",`${R2.length} 次（約 ${Math.round(span)} 秒），來源：${src||\"—\"}`);\n kv(t,\"成功率\",`${ok.length}/${R2.length}${R2.length-ok.length?`（失敗原因：${[...new Set(R2.filter(x=>!x.ok).map(x=>x.err).filter(Boolean))].slice(0,2).join(\"；\")}）`:\"\"}`,ok.length<R2.length?\"warn\":\"\");\n kv(t,\"回應時間\",lat.length?`中位數 ${(p(0.5)/1000).toFixed(2)} 秒、最慢 10% ${(p(0.9)/1000).toFixed(2)} 秒`:\"—\");\n kv(t,\"價格有變動\",`${chg} 次${med!=null?`，中位數每 ${Math.round(med)} 秒變一次`:\"\"}；資料時間（分鐘）共 ${dts} 種`);\n const base=baseMs()/1000,sug=med==null?null:Math.max(5,Math.min(30,Math.round(med/2)));\n kv(t,\"建議\",!/open/.test(E.marketState(Date.now()))?\"休市中，盤中再看\":R2.length<10?\"再累積幾次紀錄\":ok.length<R2.length*0.9?`失敗偏多，建議調慢到 ${Math.min(60,base*2)} 秒`:sug!=null&&sug<base?`價格大約每 ${Math.round(med)} 秒才變一次，可試 ${sug} 秒`:sug!=null&&sug>base*2?`價格變動比更新慢很多，${Math.min(30,sug)} 秒就夠`:`目前 ${base} 秒合適`);\n const day=Math.round(19*3600/base);kv(t,\"每日請求量估計\",`約 ${day.toLocaleString()} 次／裝置（Cloudflare 免費方案每日 10 萬次，含其他請求）`,day>40000?\"warn\":\"\");\n box.append(t);\n}\n\n/* ---------- 市場（多維度資料，獨立評分） ---------- */\nconst pctT=v=>v==null?\"—\":v+\"%\";\nconst MK_KEY=\"taifex_mkt1\";let MK=null,MKR=null;\nconst STK_KEY=\"taifex_stk1\",STK_N=60;   // 個股收盤（站上 MA20／MA60 比例用），另存一個 key，每天約 15KB\nfunction stkLoad(){let c=lsGet(STK_KEY);if(!c||c.v!==1)c={v:1,d:{}};return c;}\nfunction mkLoad(){let c=lsGet(MK_KEY);if(!c||c.v!==1)c={v:1,fut:{},pcr:{},spot:{},bfi:{},brd:{},mon:{}};return c;}\nfunction monthsOf(want,today){return E.monthRanges(want,today);}\nasync function mkMonthly(c,kind,url,parse,store,want,today,warn,tick){   // 依月份下載；過去的月份下載過就不再重抓\n for(const [a,b] of monthsOf(want,today)){const key=kind+\":\"+a.slice(0,7),t=c.mon[key],done=t&&t>Date.parse(b+\"T23:59:59+08:00\")+864e5;\n  if(done||(t&&Date.now()-t<30*60e3)){tick();continue;}\n  try{const r=await fetch(url(a,b));if(!r.ok){let m=\"HTTP \"+r.status;try{m=(await r.json()).error||m}catch(e){}throw new Error(m);}\n   Object.assign(store,await parse(r));c.mon[key]=Date.now();}\n  catch(e){warn.push(`${kind===\"fut\"?\"三大法人期貨\":kind===\"pcr\"?\"PCR\":\"加權指數\"}（${a}～${b}）：${e.message}`);}\n  tick();}\n}\nasync function mkDaily(c,r,store,n,parse,today,warn,tick,bs=4,gap=0){   // 證交所每日一次的資料；休市日記為 null 不再重抓（今天除外）；bs／gap：每批幾筆、批次間隔（毫秒，避免短時間大量請求）\n const days=[];for(let k=0;days.length<n&&k<n*2+10;k++){const d=E.addDays(today,-k),w=new Date(d+\"T00:00:00Z\").getUTCDay();if(w&&w<6)days.push(d);}\n for(let i=0;i<days.length;i+=bs){let net=false;await Promise.all(days.slice(i,i+bs).map(async d=>{\n  if(d in store&&(store[d]!==null||d<today)){tick();return;}net=true;\n  try{const j=await (await fetch(`/api/twse?r=${r}&date=${d.replace(/-/g,\"\")}`)).json();if(j.error)throw new Error(j.error);const x=parse(j);if(x||d<today)store[d]=x;}\n  catch(e){warn.push(`${r===\"BFI82U\"?\"證交所法人買賣超\":r===\"STOCKS\"?\"個股收盤行情\":\"漲跌家數\"} ${d}：${e.message}`);}\n  tick();}));if(net&&gap&&i+bs<days.length)await new Promise(f=>setTimeout(f,gap));}\n return days;\n}\nasync function mkFetch(){\n const M=Market,today=tpeToday(),warn=[],c=mkLoad(),cd=S.market.chipDays,want=E.addDays(today,-cd),spotWant=E.addDays(today,-Math.min(S.history_days,1095));\n const nM=monthsOf(want,today).length*2+monthsOf(spotWant,today).length,total=nM+S.market.bfiDays+S.market.breadthDays+STK_N+M.EXT.length;let k=0;\n const tick=()=>{k++;$(\"mk_bar\").style.width=Math.round(100*k/total)+\"%\";$(\"mk_go\").textContent=`下載中 ${k}/${total}…`;};\n $(\"mk_prog\").classList.remove(\"hide\");\n const fmtD=x=>x.replace(/-/g,\"/\");\n await mkMonthly(c,\"fut\",(a,b)=>`/api/taifex3?r=fut&start=${fmtD(a)}&end=${fmtD(b)}`,async r=>M.parseFutInst(decode(await r.arrayBuffer())),c.fut,want,today,warn,tick);\n await mkMonthly(c,\"pcr\",(a,b)=>`/api/taifex3?r=pcr&start=${fmtD(a)}&end=${fmtD(b)}`,async r=>M.parsePcr(decode(await r.arrayBuffer())),c.pcr,want,today,warn,tick);\n await mkMonthly(c,\"spot\",(a)=>`/api/twse?r=FMTQIK&date=${a.slice(0,7).replace(\"-\",\"\")}01`,async r=>{const d=await r.json();if(d.error)throw new Error(d.error);const fi=(d.fields||[]).findIndex(f=>String(f).includes(\"加權\")),o={};(d.data||[]).forEach(x=>{const iso=M.isoOf(x[0]),v=M.num(x[fi]);if(iso&&v!=null)o[iso]=v;});return o;},c.spot,spotWant,today,warn,tick);\n await mkDaily(c,\"BFI82U\",c.bfi,S.market.bfiDays,M.parseBFI82U,today,warn,tick);\n await mkDaily(c,\"MI_INDEX\",c.brd,S.market.breadthDays,M.parseBreadth,today,warn,tick);\n const sk=stkLoad(),sdays=await mkDaily(sk,\"STOCKS\",sk.d,STK_N,j=>{if(j.stat===\"OK\"&&j.stocks)return j.stocks;if(j.stat&&/沒有符合|查無/.test(j.stat))return null;throw new Error(j.stat||\"格式錯誤\");},today,warn,tick,3,1200);\n const sgaps=sdays.filter(d=>d<today&&!(d in sk.d)).length;\n for(const d of Object.keys(sk.d))if(!sdays.includes(d))delete sk.d[d];\n if(!lsSet(STK_KEY,sk))warn.push(\"瀏覽器空間不足，個股收盤資料無法保存，下次會重新下載。\");\n const keep=E.addDays(today,-1100);for(const st of [c.fut,c.pcr,c.spot,c.bfi,c.brd])for(const d of Object.keys(st))if(d<keep)delete st[d];\n if(!lsSet(MK_KEY,c))warn.push(\"瀏覽器無法儲存市場資料，下次會重新下載。\");\n const ext=[];for(let i=0;i<M.EXT.length;i+=4)ext.push(...await Promise.all(M.EXT.slice(i,i+4).map(async d=>{try{const y=await (await fetch(`/api/ext?symbol=${encodeURIComponent(d.sym)}&range=6mo`)).json();if(y.error)throw new Error(y.error);tick();return M.extItem(d,y,Date.now());}catch(e){tick();return {...d,available:false,error:e.message};}})));\n $(\"mk_prog\").classList.add(\"hide\");MK={c,ext,warn,at:new Date(),stk:M.stockMA(sk.d,sgaps)};\n}\nfunction mkCompute(){\n if(!MK)return null;const M=Market,c=MK.c,raw=H&&H.raw||{},bars=E.buildContinuous(raw,\"day\").bars;\n const q=Q&&Q.quote&&Q.spot!=null?{price:Q.quote.price,spot:Q.spot,spotStale:Q.session===\"night\"||!(Q.spotInfo&&Q.spotInfo.kind===\"即時\")}:null;\n const oi=M.oiAnalysis(raw,bars);\n return {oi,chip:M.chipAnalysis(c.fut,c.bfi,oi,bars),basis:M.basisAnalysis(raw,c.spot,q),breadth:M.breadthAnalysis(c.brd,bars,MK.stk),ext:M.extAnalysis(MK.ext,Date.now()),pcr:M.pcrAnalysis(c.pcr),events:M.events(tpeToday(),S.market.events,60)};\n}\nfunction scoreLine(R0){if(!R0||R0.score==null)return el(\"p\",{class:\"fl\",text:\"評分：無資料\"});\n return el(\"p\",{},el(\"b\",{class:cls(R0.score),text:`${R0.label} ${sgn(R0.score)}${R0.score}`}),el(\"span\",{class:R0.formal?\"note\":\"note\",text:`　資料覆蓋率 ${R0.coverage}%`+(R0.formal?\"\":\"（低於 80%，不作正式訊號）\")}));}\nfunction itemsTable(items){const t=el(\"table\");for(const x of items)kv(t,`${x.label}（${x.w}%）`,x.score==null?`無資料：${x.reason}`:`${sgn(x.score)}${x.score}　${x.reason}`,x.score==null?\"fl\":cls(x.score));return t;}\nfunction unavailable(box,A){box.innerHTML=\"\";box.append(el(\"p\",{class:\"fl\",text:\"無資料：\"+(A&&A.reason||\"尚未下載\")}));}\nfunction mkShow(){if(!S)return;if(MK)mkRender();else{$(\"mk_ev\").innerHTML=\"\";const ev=Market.events(tpeToday(),S.market.events,60);mkEvents(ev);}}\nfunction mkEvents(ev){const b=$(\"mk_ev\");b.innerHTML=\"\";if(!ev.length){b.append(el(\"p\",{class:\"fl\",text:\"未來 60 天沒有已知事件\"}));return;}\n const t=el(\"table\");for(const e of ev)kv(t,`${e.date}（${e.daysLeft===0?\"今天\":e.daysLeft+\" 天後\"}）`,e.name+(e.risk?\"　⚠ \"+e.risk:\"\"),e.risk?\"warn\":\"\");b.append(t,el(\"p\",{class:\"note\",text:\"來源：\"+[...new Set(ev.map(e=>e.source))].join(\"；\")}));}\nfunction mkRender(){\n const A=mkCompute();if(!A)return;MKR=A;const W=$(\"mk_warn\");W.innerHTML=\"\";\n if(MK.warn.length){const d=el(\"details\",{class:\"err\"});d.append(el(\"summary\",{text:`有 ${MK.warn.length} 項資料下載失敗（點開看明細）`}));MK.warn.slice(0,30).forEach(w=>d.append(el(\"div\",{class:\"note\",text:w})));W.append(d);}\n if(!H)W.append(el(\"div\",{class:\"err\",text:\"尚未取得日 K：未平倉與基差需要先在總覽取得報價。\"}));\n mkEvents(A.events);\n // 籌碼\n let b=$(\"mk_chip\");if(!A.chip.available)unavailable(b,A.chip);else{const C=A.chip,f=C.fini;b.innerHTML=\"\";\n  b.append(el(\"p\",{class:\"note\",text:`資料日期 ${C.date}`}),scoreLine(C),itemsTable(C.items));\n  const t=el(\"table\");kv(t,\"外資淨部位（大台約當口數）\",sgn(f.netTxEq)+fmt(f.netTxEq),cls(f.netTxEq));kv(t,\"日變化／5 日／10 日／20 日\",[f.chg1,f.chg5,f.chg10,f.chg20].map(v=>v==null?\"—\":sgn(v)+fmt(v)).join(\"／\"),cls(f.chg5));\n  kv(t,\"5 日／20 日均值\",`${fmt(f.ma5)}／${fmt(f.ma20)}`);kv(t,`歷史百分位／Z-score（${f.samples} 日）`,`${pctT(f.pct252)}／${f.z252??\"—\"}`);\n  kv(t,\"外資大台多單／空單未平倉\",`${fmt(f.txLongOI)}／${fmt(f.txShortOI)} 口`);kv(t,\"外資大台淨部位占全市場 OI\",f.shareOfOI==null?\"—\":f.shareOfOI+\"%\");\n  kv(t,\"投信／自營商淨部位（大台約當）\",`${sgn(C.sitcTxEq)}${fmt(C.sitcTxEq)}／${sgn(C.dealerTxEq)}${fmt(C.dealerTxEq)}`);\n  for(const p of C.byProduct)kv(t,`${{TX:\"大台\",MTX:\"小台\",TMF:\"微台\"}[p.product]}淨未平倉（外資／投信／自營）`,[\"fini\",\"sitc\",\"dealer\"].map(k=>p[k]&&p[k].netOI!=null?sgn(p[k].netOI)+fmt(p[k].netOI):\"—\").join(\"／\")+\" 口\");\n  if(C.spot)kv(t,`現貨外資買賣超（${C.spot.date}）`,`${sgn(C.spot.fini)}${fmt(C.spot.fini/1e8,1)} 億；5 日 ${C.spot.sum5==null?\"—\":fmt(C.spot.sum5/1e8,1)}、10 日 ${C.spot.sum10==null?\"—\":fmt(C.spot.sum10/1e8,1)}、20 日 ${C.spot.sum20==null?\"—\":fmt(C.spot.sum20/1e8,1)} 億`,cls(C.spot.fini));\n  else kv(t,\"現貨外資買賣超\",\"無資料\",\"fl\");\n  b.append(t,el(\"p\",{class:\"note\",text:C.note+\"。期貨三大法人下載端點尚未經實測驗證，若數字明顯異常請回報。\"}));}\n // OI\n b=$(\"mk_oi\");if(!A.oi.available)unavailable(b,A.oi);else{const O=A.oi;b.innerHTML=\"\";const t=el(\"table\");\n  kv(t,`全市場 OI（${O.date}）`,fmt(O.oi)+\" 口\");kv(t,\"日變化\",`${sgn(O.change1)}${fmt(O.change1)}（${sgn(O.changePct1)}${fmt(O.changePct1,2)}%）`,cls(O.change1));kv(t,\"5 日／20 日變化\",`${sgn(O.change5)}${fmt(O.change5)}／${sgn(O.change20)}${fmt(O.change20)}`);\n  kv(t,`歷史百分位／Z-score（${O.samples} 日）`,`${pctT(O.pct252)}／${O.z252??\"—\"}`);kv(t,\"成交量／未平倉量\",fmt(O.volOiRatio,2));kv(t,\"價格與 OI\",O.classify.text,cls(O.classify.s));\n  if(O.settle)kv(t,\"近月結算日\",`${O.settle.settle}（${O.settle.calDays} 天）`,O.settle.calDays<=2?\"warn\":\"\");\n  b.append(t,el(\"p\",{class:\"note\",text:O.note+\"；價格與 OI 關係只是市場行為推測，無法直接辨識主動買賣方。\"}));}\n // 基差\n b=$(\"mk_bs\");if(!A.basis.available)unavailable(b,A.basis);else{const B=A.basis;b.innerHTML=\"\";const t=el(\"table\");\n  if(B.live)kv(t,\"目前基差（估算）\",`${sgn(B.live.basis)}${fmt(B.live.basis,2)} 點（${sgn(B.live.basisPct)}${fmt(B.live.basisPct,2)}%）`,B.live.estimated?\"warn\":cls(B.live.basis));\n  kv(t,`收盤基差（${B.date}，${B.contract}）`,`${sgn(B.basis)}${fmt(B.basis,2)} 點（${sgn(B.basisPct)}${fmt(B.basisPct,2)}%）`,cls(B.basis));\n  kv(t,\"5 日／20 日均值\",`${fmt(B.ma5,2)}／${fmt(B.ma20,2)}`);kv(t,\"近 5／10／20 日變化\",[B.chg5,B.chg10,B.chg20].map(v=>v==null?\"—\":sgn(v)+fmt(v,2)).join(\"／\"));\n  kv(t,`歷史百分位／Z-score（${B.samples} 日）`,`${pctT(B.pct252)}／${B.z252??\"—\"}`);kv(t,\"距結算\",`${B.settle.calDays} 個日曆天（約 ${B.settle.tradeDaysApprox} 個交易日，${B.settle.settle}）`);\n  kv(t,`剩餘天數相近時平均基差（${B.similarN} 筆）`,B.similarAvgPct==null?\"—\":B.similarAvgPct+\"%\");if(B.nextSpread)kv(t,`次月（${B.nextSpread.contract}）− 近月價差`,sgn(B.nextSpread.spread)+fmt(B.nextSpread.spread,2));\n  b.append(t);b.append(warnBox(B.alerts));b.append(el(\"p\",{class:\"note\",text:(B.live?B.live.note+\"。\":\"\")+B.note+\"。\"}));}\n // 廣度\n b=$(\"mk_br\");if(!A.breadth.available)unavailable(b,A.breadth);else{const G=A.breadth,L=G.last;b.innerHTML=\"\";\n  b.append(el(\"p\",{class:\"note\",text:`資料日期 ${G.date}（共 ${G.days} 日）`}),scoreLine(G),itemsTable(G.items));const t=el(\"table\");\n  kv(t,\"上漲／下跌／平盤\",`${L.up}／${L.down}／${L.flat??\"—\"}`);kv(t,\"漲停／跌停\",`${L.limitUp??\"—\"}／${L.limitDown??\"—\"}`);kv(t,\"上漲比例（當日／5 日／20 日）\",`${fmt(L.ratio*100,1)}%／${fmt(G.ma5Ratio,1)}%／${G.ma20Ratio==null?\"—\":fmt(G.ma20Ratio,1)+\"%\"}`,cls(L.ratio-0.5));\n  kv(t,\"上漲／下跌家數比\",fmt(L.down?L.up/L.down:null,2));if(G.divergence)kv(t,\"廣度背離\",G.divergence,\"warn\");\n  const SM=G.stockMA;if(SM&&SM.nhnl)kv(t,\"60 日新高／新低\",`${SM.nhnl.nh}／${SM.nhnl.nl} 檔`,cls(SM.nhnl.nh-SM.nhnl.nl));if(SM&&(SM.ma20||SM.ma60))kv(t,\"站上 MA20／MA60\",`${SM.ma20?SM.ma20.pct+\"%\":\"—\"}／${SM.ma60?SM.ma60.pct+\"%\":\"—\"}（${SM.date}）`,SM.ma20?cls(SM.ma20.pct-50):\"\");\n  b.append(t,el(\"p\",{class:\"note\",text:G.note+`；欄位：${L.column}。站上 MA20／MA60 比例用證交所每日個股收盤行情（一般股票，不含 ETF、特別股）最近 ${STK_N} 個交易日計算，依參考價還原除權息${SM&&SM.adjusted?`（本期 ${SM.adjusted} 檔有還原）`:\"\"}；分數以 50% 為 0、100% 為 +100 線性換算，為待驗證初始值。新高／新低以收盤價計（最新收盤高於／低於前 59 個交易日收盤），分數＝（新高−新低）÷（新高＋新低），合計少於 10 檔時按比例縮小。`}));}\n // 外部\n b=$(\"mk_ext\");const X=A.ext;b.innerHTML=\"\";b.append(scoreLine(X),itemsTable(X.items));\n const t2=el(\"table\");const hr=t2.insertRow();[\"商品\",\"價格\",\"1／5／20 日 %\",\"MA20\",\"狀態\"].forEach(h=>{const c=hr.insertCell();c.textContent=h;c.style.fontWeight=\"700\";});\n for(const x of X.list){const r=t2.insertRow();r.insertCell().textContent=x.name;if(!x.available){const c=r.insertCell();c.colSpan=4;c.textContent=\"無資料\"+(x.error?\"：\"+x.error:\"\");c.className=\"fl\";continue;}\n  r.insertCell().textContent=fmt(x.price,2);const c1=r.insertCell();c1.textContent=[x.chg1,x.chg5,x.chg20].map(v=>v==null?\"—\":sgn(v)+fmt(v,2)).join(\"／\");c1.className=cls(x.chg1);\n  r.insertCell().textContent=x.ma20Dir||\"—\";r.insertCell().textContent=(x.marketOpen?\"交易中（未收盤不計分）\":\"已收盤\")+(x.delayMin!=null?`，最後更新 ${x.delayMin<120?x.delayMin+\" 分鐘\":Math.round(x.delayMin/60)+\" 小時\"}前`:\"\")+(x.hv20!=null?`，HV20 ${x.hv20}%`:\"\");}\n b.append(t2,el(\"p\",{class:\"note\",text:X.source+\"。\"+X.note+\"。\"}));\n // PCR\n b=$(\"mk_pcr\");if(!A.pcr.available)unavailable(b,A.pcr);else{const P=A.pcr;b.innerHTML=\"\";const t=el(\"table\");\n  kv(t,`未平倉量 PCR（${P.date}）`,`${fmt(P.oiPcr,2)}%（百分位 ${pctT(P.oiPcrPct252)}，5 日均 ${fmt(P.oiPcrMa5,2)}%）`);kv(t,\"成交量 PCR\",`${fmt(P.volPcr,2)}%（百分位 ${pctT(P.volPcrPct252)}）`);\n  kv(t,\"賣權／買權未平倉\",`${fmt(P.putOI)}／${fmt(P.callOI)} 口`);kv(t,\"臺指選擇權波動率指數\",\"尚未找到可驗證的官方下載端點，暫缺\",\"fl\");b.append(t,el(\"p\",{class:\"note\",text:P.note+\"。\"}));}\n mkDraw();\n}\nfunction mkDraw(){const A=MKR;if(!A)return;const ink=\"var(--ink)\";\n if(A.chip.available){const s=A.chip.series;lineChart($(\"mk_c1\"),s.map(x=>x.d),[{v:s.map(x=>x.fini),c:ink,fill:true}],{zero:true});}\n if(A.oi.available){const s=A.oi.series;lineChart($(\"mk_c2\"),s.map(x=>x.d),[{v:s.map(x=>x.oi),c:ink}]);}\n if(A.basis.available){const s=A.basis.series;lineChart($(\"mk_c3\"),s.map(x=>x.d),[{v:s.map(x=>x.basis),c:ink,fill:true}],{zero:true});}\n if(A.breadth.available){const s=A.breadth.series;lineChart($(\"mk_c4\"),s.map(x=>x.d),[{v:s.map(x=>x.adl),c:ink}],{zero:true});}\n if(A.pcr.available){const s=A.pcr.series;lineChart($(\"mk_c5\"),s.map(x=>x.d),[{v:s.map(x=>x.oiPcr),c:ink},{v:s.map(x=>x.volPcr),c:\"var(--mut)\",dash:\"3 3\"}]);}\n}\n$(\"mk_go\").onclick=async()=>{$(\"mk_go\").disabled=true;try{if(!H)await $(\"go\").onclick();await mkFetch();mkRender();$(\"mk_msg\").textContent=`更新於 ${MK.at.toLocaleTimeString(\"zh-TW\")}。各項都是獨立評分，不加入多空總分；權重與門檻為待驗證初始值。`;}\n catch(e){$(\"mk_warn\").innerHTML=\"\";$(\"mk_warn\").append(el(\"div\",{class:\"err bad\",text:\"市場資料下載失敗：\"+e.message}));}\n $(\"mk_go\").disabled=false;$(\"mk_go\").textContent=\"下載／更新市場資料\";};\nconst ro5=new ResizeObserver(()=>mkDraw());[\"mk_c1\",\"mk_c2\",\"mk_c3\",\"mk_c4\",\"mk_c5\"].forEach(id=>ro5.observe($(id).parentNode));\nbuildForm();loadSettings();try{psLoad();psRender();}catch(e){psStatus(\"持倉模組初始化失敗：\"+e.message,true);}\nautoQuote(true).then(qSchedule);   // 進入 App 先取一次報價，之後依間隔自動更新\n}\n</script></body></html>\n";
