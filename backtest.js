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
