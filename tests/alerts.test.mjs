// Discord 推播：金鑰保護、同步持倉、停損觸及只通知一次、停損生效前的低點不誤報、報價中斷提醒、收盤摘要
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const here = new URL(".", import.meta.url).pathname, csv = fs.readFileSync(here + "fixtures/daily_cp950.csv");
const Y = { price: 39505, low: 39100, high: 39600, date: "2026/12/01", hm: "09:12" }, SENT = [];
const yhtml = () => `<html><div><span>開盤</span> | ${Y.date} ${Y.hm} <span>更新</span></div><ul><li><span>開盤</span><span>39,350.00</span></li><li><span>成交</span><span>${Y.price.toLocaleString("en")}.00</span></li><li><span>總量</span><span>45,927</span></li><li><span>最高</span><span>${Y.high.toLocaleString("en")}.00</span></li><li><span>最低</span><span>${Y.low.toLocaleString("en")}.00</span></li><li><span>昨收</span><span>39,153.00</span></li></ul></html>`;
globalThis.fetch = async (u, opt = {}) => {
  u = String(u);
  if (u.startsWith("https://discord.test/")) { SENT.push(JSON.parse(opt.body).content); return new Response(null, { status: 204 }); }
  if (u.includes("tw.stock.yahoo.com")) return new Response(yhtml());
  if (u.includes("futDataDown")) { const p = new URLSearchParams(opt.body.toString()), s = p.get("queryStartDate"), e = p.get("queryEndDate");
    const parts = []; let st = 0; for (let i = 0; i <= csv.length; i++) if (i === csv.length || csv[i] === 10) { parts.push(csv.subarray(st, i + 1)); st = i + 1; }
    return new Response(Buffer.concat(parts.filter((l, i) => { if (i === 0) return true; const d = l.subarray(0, 10).toString(); return d >= s && d <= e; }))); }
  if (u.includes("FMTQIK")) return new Response(JSON.stringify({ stat: "OK", fields: ["日期", "成交金額"], data: [] }));
  return new Response("{}", { status: 404 });
};
const src = fs.readFileSync(here + "../worker.js", "utf8"), tmp = "/tmp/worker_alert_test.mjs"; fs.writeFileSync(tmp, src);
const W = (await import(tmp)).default, store = new Map();
const KV = { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => { store.set(k, v); } };
const ENV = { DISCORD_WEBHOOK: "https://discord.test/hook", ALERT_KEY: "k123", ALERTS: KV };
const call = async (path, init = {}, env = ENV) => { const r = await W.fetch(new Request("http://t" + path, init), env); return { status: r.status, body: await r.json() }; };
const H = { "x-alert-key": "k123", "content-type": "application/json" };
const run = now => call(`/api/alerts/run?dry=0&now=${encodeURIComponent(now)}`, { method: "POST", headers: H });
const sync = (position, opts) => call("/api/alerts/config", { method: "POST", headers: H, body: JSON.stringify({ position, opts }) });

test("推播金鑰：沒設定或錯誤都不能使用；狀態回應不含 Webhook 網址", async () => {
  assert.equal((await call("/api/alerts/status", {}, { ...ENV, ALERT_KEY: undefined })).status, 503);
  assert.equal((await call("/api/alerts/status", { headers: { "x-alert-key": "x" } })).status, 401);
  const s = await call("/api/alerts/status", { headers: H }); assert.equal(s.status, 200); assert.equal(s.body.webhook, true);
  assert.ok(!JSON.stringify(s.body).includes("discord.test"));
  assert.equal((await call("/api/alerts/test", { method: "POST", headers: H })).status, 200); assert.match(SENT.pop(), /測試訊息/);
});
test("盤中跌破已保存停損：通知一次，不重複", async () => {
  SENT.length = 0; store.delete("state");
  // v4.3.1：持倉合約與報價合約（Yahoo 近一依到期規則推定 202612）相同才送「出清訊號」
  await sync({ side: "long", avg: 39800, lots: 1, date: "2026-11-25", stop: 39600, since: "2026-11-25T10:00:00+08:00", contract: "202612" }, { stop: true, summary: false, signal: false, move: false, scoreEvt: false });
  Y.price = 39505; Y.date = "2026/12/01"; Y.hm = "09:12";
  const r = await run("2026-12-01T09:13:00+08:00"); assert.equal(r.body.sent.length, 1); assert.match(SENT[0], /出清訊號（觸及停損）/); assert.match(SENT[0], /不會自動平倉/);
  await run("2026-12-01T09:14:00+08:00"); assert.equal(SENT.length, 1, "同一個停損同一天只通知一次");
  // 持倉沒有合約 → 只能「可能觸及」；合約不同 → 不比較、不通知
  SENT.length = 0; store.delete("state");
  await sync({ side: "long", avg: 39800, lots: 1, date: "2026-11-25", stop: 39600, since: "2026-11-25T10:00:00+08:00" }, { stop: true, summary: false, signal: false, move: false, scoreEvt: false });
  await run("2026-12-01T09:15:00+08:00"); assert.equal(SENT.length, 1); assert.match(SENT[0], /可能觸及停損/); assert.doesNotMatch(SENT[0], /出清訊號/);
  SENT.length = 0; store.delete("state");
  await sync({ side: "long", avg: 39800, lots: 1, date: "2026-11-25", stop: 39600, since: "2026-11-25T10:00:00+08:00", contract: "202701" }, { stop: true, summary: false, signal: false, move: false, scoreEvt: false });
  const r3 = await run("2026-12-01T09:16:00+08:00"); assert.equal(SENT.length, 0); assert.match(r3.body.note || "", /合約/);
});
test("停損今天盤中才上調：不因生效前的盤中低點誤報；現價跌破才通知", async () => {
  SENT.length = 0; store.delete("state");
  await sync({ side: "long", avg: 39000, lots: 1, date: "2026-11-25", stop: 39200, since: "2026-12-01T10:30:00+08:00" }, { stop: true, summary: false, signal: false, move: false, scoreEvt: false });
  Y.price = 39505; Y.low = 39100; Y.hm = "10:40";
  await run("2026-12-01T10:41:00+08:00"); assert.equal(SENT.length, 0);
  Y.price = 39150; Y.hm = "10:45"; await run("2026-12-01T10:46:00+08:00"); assert.equal(SENT.length, 1);
});
test("報價中斷不再通知（只通知摘要與交易訊號）；過期報價不拿來判斷停損", async () => {
  SENT.length = 0; store.delete("state");
  await sync({ side: "long", avg: 39800, lots: 1, date: "2026-11-25", stop: 39600, since: "2026-11-25T10:00:00+08:00" }, { stop: true, summary: false, signal: false, move: false, scoreEvt: false });
  Y.price = 39505; Y.date = "2026/12/01"; Y.hm = "09:00"; const r = await run("2026-12-01T09:40:00+08:00");
  assert.equal(SENT.length, 0); assert.match(r.body.note, /15 分鐘/);
});
test("收盤摘要：14:45 後送一次，含收盤評分與持倉出場判斷", async () => {
  SENT.length = 0; store.delete("state"); store.delete("sig");
  await sync({ side: "long", avg: 39000, lots: 2, date: "2026-11-20", stop: 30000, since: "2026-11-20T09:00:00+08:00", entryRule: "score" }, { stop: true, summary: true, signal: false, move: false, scoreEvt: false });
  Y.date = "2026/12/01"; Y.hm = "13:45"; Y.price = 39505;
  const r = await run("2026-12-01T14:50:00+08:00"); assert.equal(SENT.length, 1, JSON.stringify(r.body)); assert.match(SENT[0], /收盤摘要 2026-12-01/); assert.match(SENT[0], /收盤評分/); assert.match(SENT[0], /多單 2 口/); assert.match(SENT[0], /你的持倉/);
  await run("2026-12-01T14:51:00+08:00"); assert.equal(SENT.length, 1, "一天一次");
  // 休市日：當天沒有報價 → 不送，也不再重試
  SENT.length = 0; store.delete("state"); Y.date = "2026/11/27"; await run("2026-12-01T14:52:00+08:00"); assert.equal(SENT.length, 0);
});
test("沒有綁定 Webhook 或 KV 時，排程不做任何事", async () => {
  SENT.length = 0; let ran = false; await W.scheduled({}, { ALERT_KEY: "k" }, { waitUntil: () => { ran = true; } }); assert.equal(ran, false);
});
test("多裝置同步：版本號防止互相覆蓋；沒傳的項目保留；設定不合法拒收", async () => {
  store.delete("sync");
  const get = () => call("/api/alerts/sync", { headers: H }), put = b => call("/api/alerts/sync", { method: "POST", headers: H, body: JSON.stringify(b) });
  assert.equal((await get()).body.rev, 0);
  const pos = { schema: 1, positions: [{ id: "a", side: "long", lots: 1, avg: 22000 }], history: [] };
  const a = await put({ baseRev: 0, device: "手機", data: { settings: { version: 3 }, positions: pos, alertOpts: { stop: true, summary: false, stale: true } } });
  assert.equal(a.status, 200); assert.equal(a.body.rev, 1);
  const stale = await put({ baseRev: 0, device: "電腦", data: { positions: { schema: 1, positions: [], history: [] } } });
  assert.equal(stale.status, 409); assert.equal(stale.body.conflict, true); assert.equal(stale.body.device, "手機");
  const b = await put({ baseRev: 1, device: "電腦", data: { alertOpts: { stop: false, summary: true, stale: true } } }); assert.equal(b.body.rev, 2);
  const g = (await get()).body; assert.equal(g.data.positions.positions.length, 1, "沒傳持倉時保留雲端原值"); assert.equal(g.data.alertOpts.stop, false); assert.equal(g.device, "電腦");
  assert.equal((await put({ baseRev: 2, data: { settings: { version: 3, minCoverage: 999 } } })).status, 400);
  assert.equal((await call("/api/alerts/sync", { headers: { "x-alert-key": "bad" } })).status, 401);
});

test("盤中買進／賣出訊號：假設空手、連續兩次成立才通知、不重複；收盤摘要確認並列出持倉", async () => {
  SENT.length = 0; store.delete("state"); store.delete("sig");
  await sync(null, { stop: true, summary: true, signal: true, move: false, scoreEvt: false });
  const sig = now => call(`/api/alerts/run?dry=0&sig=1&now=${encodeURIComponent(now)}`, { method: "POST", headers: H });
  Y.date = "2026/12/01"; Y.price = 39505; Y.low = 39100; Y.high = 39600;
  Y.hm = "09:30"; await sig("2026-12-01T09:31:00+08:00"); assert.equal(SENT.length, 0, "第一次成立先不發");
  Y.hm = "09:45"; await sig("2026-12-01T09:46:00+08:00"); assert.equal(SENT.length, 1); assert.match(SENT[0], /買進訊號（盤中暫時）/); assert.match(SENT[0], /假設你是空手/);
  Y.hm = "10:00"; await sig("2026-12-01T10:01:00+08:00"); Y.hm = "10:15"; await sig("2026-12-01T10:16:00+08:00"); assert.equal(SENT.length, 1, "買進後不重複發");
  // 價格大跌 → 評分掉到出場門檻以下 → 連續兩次後發賣出
  Y.price = 8000; Y.low = 7900; Y.high = 39600;
  Y.hm = "10:30"; await sig("2026-12-01T10:31:00+08:00"); Y.hm = "10:45"; await sig("2026-12-01T10:46:00+08:00");
  assert.equal(SENT.length, 2, SENT.join("\n")); assert.match(SENT[1], /賣出訊號（盤中暫時）/);
  // 收盤摘要：含訊號段與持倉段
  Y.price = 8000; Y.hm = "13:45"; await run("2026-12-01T14:50:00+08:00");
  const last = SENT.at(-1); assert.match(last, /收盤摘要 2026-12-01/); assert.match(last, /訊號（假設空手）/); assert.match(last, /你的持倉/); assert.match(last, /盤中的賣出訊號/);
});

test("盤中評分變化：升破進場、跌破出場各通知一次；同一盤不重複；可關閉", async () => {
  SENT.length = 0; store.delete("state"); store.delete("sig");
  await sync(null, { stop: false, summary: false, signal: false, move: false, scoreEvt: true });
  const sig = now => call(`/api/alerts/run?dry=0&sig=1&now=${encodeURIComponent(now)}`, { method: "POST", headers: H });
  Y.date = "2026/12/02"; Y.price = 39505; Y.low = 39100; Y.high = 39600; Y.hm = "09:30";
  await sig("2026-12-02T09:31:00+08:00");
  const n0 = SENT.length;   // 第一次跟最近收盤評分比
  Y.price = 8000; Y.low = 7900; Y.hm = "09:45"; await sig("2026-12-02T09:46:00+08:00");
  assert.ok(SENT.slice(n0).some(m => /盤中評分變化/.test(m) && /跌破出場門檻/.test(m)), SENT.join("\n---\n"));
  assert.match(SENT.at(-1), /僅供參考/);
  const n1 = SENT.length; Y.price = 39505; Y.low = 7900; Y.hm = "10:00"; await sig("2026-12-02T10:01:00+08:00");
  Y.price = 8000; Y.hm = "10:15"; await sig("2026-12-02T10:16:00+08:00");
  assert.ok(!SENT.slice(n1).some(m => /跌破出場門檻/.test(m)), "同一盤同一種只通知一次");
  // 關閉後不送
  SENT.length = 0; store.delete("sig"); await sync(null, { stop: false, summary: false, signal: false, move: false, scoreEvt: false });
  Y.price = 39505; Y.hm = "10:30"; await sig("2026-12-02T10:31:00+08:00"); Y.price = 8000; Y.hm = "10:45"; await sig("2026-12-02T10:46:00+08:00");
  assert.equal(SENT.length, 0);
});

test("盤中急漲急跌：5 分鐘內漲跌 ≥ 0.5% 通知，含起訖時間與報價；同方向 15 分鐘內不重複；換盤重來", async () => {
  SENT.length = 0; store.delete("state"); store.delete("px");
  await sync(null, { stop: false, summary: false, signal: false, scoreEvt: false, move: true, moveWin: 5, movePct: 0.5 });
  Y.date = "2026/12/03"; Y.low = 39000; Y.high = 39800;
  const at = async (hm, px) => { Y.hm = hm; Y.price = px; return run(`2026-12-03T${hm}:30+08:00`); };
  await at("09:00", 39500); await at("09:01", 39510); await at("09:02", 39520); assert.equal(SENT.length, 0, "小幅波動不通知");
  await at("09:04", 39750);   // 09:00 起 4 分鐘 +250（+0.63%）
  assert.equal(SENT.length, 1, SENT.join("\n")); assert.match(SENT[0], /盤中急漲/); assert.match(SENT[0], /09:00 39500 → 09:04 39750/); assert.match(SENT[0], /\+0\.63%/);
  await at("09:06", 39900); assert.equal(SENT.length, 1, "同方向 15 分鐘內不重複");
  await at("09:08", 39600); assert.equal(SENT.length, 2); assert.match(SENT[1], /盤中急跌/);
  const s = await call("/api/alerts/status", { headers: H }); assert.equal(s.body.opts.moveWin, 5); assert.equal(s.body.opts.movePct, 0.5);
  // 選項範圍：超出就夾到 3～30 分鐘、0.2～5%
  await sync(null, { move: true, moveWin: 99, movePct: 0.01 }); const s2 = await call("/api/alerts/status", { headers: H });
  assert.equal(s2.body.opts.moveWin, 30); assert.equal(s2.body.opts.movePct, 0.2);
  // 過期報價（超過 5 分鐘）不比較
  SENT.length = 0; store.delete("px"); await sync(null, { stop: false, summary: false, signal: false, scoreEvt: false, move: true, moveWin: 5, movePct: 0.5 });
  Y.hm = "10:00"; Y.price = 39500; await run("2026-12-03T10:00:30+08:00"); Y.hm = "10:02"; Y.price = 40000; await run("2026-12-03T10:09:00+08:00");
  assert.equal(SENT.length, 0);
});
