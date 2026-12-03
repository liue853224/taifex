// API 正確性：用模擬的期交所資料跑組好的 worker.js（node --test tests/api.test.mjs）
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const E = require("../engine.js");
const here = new URL(".", import.meta.url).pathname;
const csv = fs.readFileSync(here + "fixtures/daily_cp950.csv");
const lines = new TextDecoder("big5").decode(csv).trim().split(/\r?\n/), last = lines.filter(l => l.includes(",一般,") && /,\d{6}  ,/.test(l)).pop().split(",");
const LAST = parseFloat(last[6]), LASTD = last[0].replace(/\//g, "");
globalThis.fetch = async (u, opt = {}) => {
  u = String(u);
  if (u.includes("getQuoteList")) { const night = JSON.parse(opt.body).MarketType === "1";
    return new Response(JSON.stringify({ RtData: { QuoteList: [{ SymbolID: "TXFL6" + (night ? "-M" : "-F"), DispCName: "臺指期", CLastPrice: String(LAST), CRefPrice: String(LAST), COpenPrice: String(LAST), CHighPrice: String(LAST), CLowPrice: String(LAST), CTotalVolume: "1000", CTime: "134500", CDate: LASTD }] } })); }
  if (u.includes("futDataDown")) { const p = new URLSearchParams(opt.body.toString()), s = p.get("queryStartDate"), e = p.get("queryEndDate");
    const parts = []; let st = 0; for (let i = 0; i <= csv.length; i++) if (i === csv.length || csv[i] === 10) { parts.push(csv.subarray(st, i + 1)); st = i + 1; }
    return new Response(Buffer.concat(parts.filter((l, i) => { if (i === 0) return true; const d = l.subarray(0, 10).toString(); return d >= s && d <= e; }))); }
  if (u.includes("getStockInfo")) return new Response(JSON.stringify({ msgArray: [{ z: "-", d: LASTD }] }));
  if (u.includes("FMTQIK")) return new Response(JSON.stringify({ stat: "OK", fields: ["日期", "發行量加權股價指數"], data: [["115/11/27", "23,000.00"]] }));
  return new Response("{}", { status: 404 });
};
const src = fs.readFileSync(here + "../worker.js", "utf8"), tmp = "/tmp/worker_api_test.mjs"; fs.writeFileSync(tmp, src);
const W = (await import(tmp)).default;
const get = async (path, init) => { const r = await W.fetch(new Request("http://t" + path, init)); return { status: r.status, body: await r.json() }; };

test("API：歷史評分與直接用引擎計算的結果一致，且標示參數版本與時區", async () => {
  const { status, body } = await get("/api/scores/history?days=60");
  assert.equal(status, 200); assert.equal(body.meta.timezone, "Asia/Taipei"); assert.equal(body.paramsVersion, E.paramsVersion(E.clone(E.DEFAULTS)));
  const raw = E.parseDailyCsv(new TextDecoder("big5").decode(csv)), bars = E.buildContinuous(raw, "full").bars, ctx = E.prepare(bars, E.clone(E.DEFAULTS));
  const direct = E.scoreHistory(ctx, bars.length - 60, bars.length - 2).points;
  for (const p of direct) { const a = body.points.find(x => x.date === p.d); assert.ok(a, p.d); assert.equal(a.score, p.score, p.d); }
});
test("API：策略、回測、評分統計、錯誤處理", async () => {
  const st = await get("/api/strategies"); assert.equal(st.status, 200); assert.ok(st.body.scoreStrategy && st.body.advice && !st.body.strategies); assert.ok(st.body.meta.strategyVersion);
  const bt = await get("/api/backtest", { method: "POST", body: JSON.stringify({ years: 1, config: { product: "TMF" } }), headers: { "content-type": "application/json", "cf-connecting-ip": "1.1.1.1" } });
  assert.equal(bt.status, 200); assert.equal(bt.body.config.mult, 10); assert.ok(bt.body.meta.costNote); assert.ok(bt.body.equity.length > 100); assert.ok(bt.body.meta.warmupBars > 0);
  assert.equal((await get("/api/backtest")).status, 405);
  assert.equal((await get("/api/backtest/results")).status, 501);
  const pf = await get("/api/analysis/score-performance?years=1"); assert.equal(pf.status, 200); assert.match(pf.body.note, /重疊/);
  const bad = await get("/api/signals?settings=" + Buffer.from(JSON.stringify({ version: 3, macd: { fast: 40 } })).toString("base64url")); assert.equal(bad.status, 400);
  const txt = JSON.stringify(st.body) + JSON.stringify(bt.body); assert.ok(!/token|apikey|secret/i.test(txt), "不得暴露敏感資訊");
});
test("API：市場資料代理只接受白名單，分析端點獨立不加入總分", async () => {
  assert.equal((await get("/api/ext?symbol=AAPL")).status, 400);
  assert.equal((await get("/api/twse?r=STOCK_DAY&date=20261127")).status, 400);
  assert.equal((await get("/api/taifex3?r=xxx&start=2026/11/01&end=2026/11/27")).status, 400);
  const ev = await get("/api/events?user=2099-01-01%20test"); assert.equal(ev.status, 200); assert.equal(ev.body.meta.inTotalScore, false);
  for (const p of ["/api/chip", "/api/oi", "/api/basis", "/api/breadth", "/api/options", "/api/global-market"]) {
    const r = await get(p, { headers: { "cf-connecting-ip": "9.9.9." + p.length } }); assert.equal(r.status, 200, p); assert.equal(r.body.meta.inTotalScore, false, p);
    assert.ok("available" in r.body || "pcr" in r.body, p);
  }
  assert.equal((await get("/api/volume-profile")).status, 501);
  const ds = await get("/api/data-status"); assert.ok(ds.body.sources.some(s => s.status === "unverified"));
});
test("API：/api/levels 附帶整合支撐壓力區與整合版計畫", async () => {
  const r = await get("/api/levels", { headers: { "cf-connecting-ip": "8.8.8.8" } }); assert.equal(r.status, 200);
  assert.ok(r.body.levels.zones.available); assert.ok(Array.isArray(r.body.levels.zones.supports)); assert.ok(r.body.levels.zonePlan.long.costPoints > 0);
});
test("API：即時報價預設以 Yahoo 為主、期交所為備援；primary=taifex 時期交所優先", async () => {
  const a = (await get("/api/quote?product=TXF&session=day")).body;   // 測試環境的 Yahoo 網頁回 404 → 改用期交所
  assert.equal(a.primary, "yahoo"); assert.ok(a.quote && !a.quote.yahoo); assert.equal(a.fallback, true); assert.ok(a.errors.some(e => /Yahoo 股市報價失敗/.test(e)));
  const b = (await get("/api/quote?product=TXF&session=day&primary=taifex")).body;
  assert.equal(b.primary, "taifex"); assert.ok(b.quote && !b.quote.yahoo); assert.ok(!b.fallback); assert.ok(!b.errors.some(e => /Yahoo/.test(e)));
});
