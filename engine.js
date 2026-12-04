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
