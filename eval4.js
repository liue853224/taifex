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
