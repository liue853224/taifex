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
