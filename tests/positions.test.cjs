const test = require("node:test"), assert = require("node:assert/strict");
const P = require("../positions.js");
const base = { product: "TMF", contract: "202612", side: "long", lots: 2, avg: 39000, openedAt: "2026-11-27T15:00:00+08:00", stop: { method: "atr", initial: 38200, atr: 400, atrMult: 2, atrSource: "進場日前一交易日" } };

test("持倉：新增、驗證、只允許一筆（多筆規則未定）", () => {
  const r = P.open(P.empty(), base); assert.ok(!r.error, r.error); assert.equal(r.position.stop.current, 38200);
  assert.ok(P.open(r.store, base).error, "已有持倉時不能再新增");
  assert.ok(P.open(P.empty(), { ...base, lots: 0 }).error); assert.ok(P.open(P.empty(), { ...base, stop: { method: "atr", initial: 38200 } }).error, "ATR 停損要存 ATR 與倍數");
  assert.ok(P.open(P.empty(), { ...base, stop: { method: "manual", initial: 39500 } }).error, "多單停損不可高於均價");
});

test("持倉：加碼更新口數與加權均價、不自動改停損；減碼保留均價並記錄已實現損益；平倉移出清單並保留紀錄", () => {
  let { store, position } = P.open(P.empty(), base);
  const a = P.add(store, position.id, 1, 39600, "2026-11-30T09:00:00+08:00"); store = a.store;
  assert.equal(a.position.lots, 3); assert.equal(a.position.avg, 39200); assert.equal(a.position.stop.current, 38200); assert.ok(a.position.stopReview);
  const r = P.reduce(store, position.id, 1, 39800, "2026-11-30T10:00:00+08:00"); store = r.store;
  assert.equal(r.record.pnlPts, 600); assert.equal(r.record.pnlNT, 6000); assert.equal(store.positions[0].lots, 2); assert.equal(store.positions[0].avg, 39200);
  assert.ok(P.reduce(store, position.id, 5, 39800).error);
  const c = P.reduce(store, position.id, 2, 39000, "2026-11-30T11:00:00+08:00"); store = c.store;
  assert.equal(c.closed, true); assert.equal(store.positions.length, 0); assert.equal(store.history.length, 2); assert.equal(c.record.type, "平倉"); assert.equal(c.record.pnlPts, -200);
});

test("持倉：修改、匯出匯入、舊版遷移不推測缺少的欄位", () => {
  let { store, position } = P.open(P.empty(), base);
  const e = P.edit(store, position.id, { avg: 39100, stop: { current: 38500 } }); assert.ok(!e.error); assert.equal(e.position.stop.current, 38500); assert.equal(e.position.stop.initial, 38200);
  const back = P.importJSON(P.exportJSON(e.store)); assert.ok(!back.error); assert.deepEqual(back.store.positions, e.store.positions);
  assert.ok(P.importJSON("{bad").error); assert.ok(P.importJSON(JSON.stringify({ kind: "positions-backup", schema: 1, positions: [{ ...base, lots: -1 }], history: [] })).error);
  const m = P.migrate(null, { side: "long", avg: "39000", lots: "1", date: "2026-11-20" }, { product: "MXF" });
  assert.equal(m.migrated, true); assert.equal(m.store.positions[0].product, "MXF"); assert.equal(m.store.positions[0].stop.initial, null); assert.ok(m.store.positions[0].needsReview);
  assert.equal(P.migrate(e.store).migrated, false);
  assert.equal(P.toEngine(e.store.positions[0]).stopCurrent, 38500);
});

test("復原減碼／平倉紀錄、刪除紀錄", () => {
  const P = require("../positions.js");
  const base = { product: "TMF", contract: "202612", side: "long", lots: 2, avg: 40700, openedAt: "2026-11-30T15:05:00+08:00", stop: { method: "manual", initial: 35726 }, entryRule: "cross", entryScore: -22.2 };
  let st = P.open(P.empty(), base).store; const orig = JSON.parse(JSON.stringify(st.positions[0]));
  // 減碼 1 口 → 復原：持倉完全回到原狀、紀錄刪除
  let r = P.reduce(st, orig.id, 1, 41000, "2026-12-03T10:00:00+08:00"); assert.equal(r.store.positions[0].lots, 1);
  let u = P.undoRecord(r.store, r.record.id); assert.ok(!u.error, u.error);
  assert.equal(u.store.history.length, 0); assert.deepEqual({ ...u.store.positions[0], updatedAt: 0 }, { ...orig, updatedAt: 0 });
  // 平倉 → 復原：重新建立同一筆持倉（含進場依據）
  r = P.reduce(st, orig.id, 2, 42000); assert.equal(r.closed, true); assert.equal(r.store.positions.length, 0);
  u = P.undoRecord(r.store, r.record.id); assert.ok(!u.error, u.error);
  const q = u.store.positions[0]; assert.equal(q.lots, 2); assert.equal(q.entryRule, "cross"); assert.equal(q.entryScore, -22.2); assert.equal(q.stop.current, 35726); assert.equal(q.fills.length, 1);
  // 有其他持倉時不能復原平倉
  const other = P.open(r.store, { ...base, lots: 1 }).store; assert.ok(P.undoRecord(other, r.record.id).error);
  // 只能從最新一筆開始復原
  const a = P.reduce(st, orig.id, 1, 41000).store, b = P.reduce(a, orig.id, 1, 41500);
  assert.ok(P.undoRecord(b.store, b.store.history[0].id).error); assert.ok(!P.undoRecord(b.store, b.store.history[1].id).error);
  // 舊版紀錄（沒有快照）：用成交明細與停損重建，標示需要確認
  const legacy = JSON.parse(JSON.stringify(r.store)); delete legacy.history[0].before;
  const L = P.undoRecord(legacy, legacy.history[0].id); assert.ok(!L.error, L.error);
  assert.equal(L.store.positions[0].lots, 2); assert.equal(L.store.positions[0].avg, 40700); assert.equal(L.store.positions[0].entryRule, null); assert.ok(L.store.positions[0].needsReview);
  assert.equal(L.store.positions[0].fills.filter(f => f.type === "reduce").length, 0);
  // 刪除紀錄：只刪紀錄，不動持倉
  const d = P.deleteRecord(b.store, b.store.history[0].id); assert.equal(d.store.history.length, 1); assert.deepEqual(d.store.positions, b.store.positions);
});
