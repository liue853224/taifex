// 量價因子改用加權指數成交金額（v3.9）
const test = require("node:test"), assert = require("node:assert/strict");
const E = require("../engine.js");
const { walk2 } = require("./phase2.test.cjs");

// 證交所 FMTQIK 實際回應格式（2026-11，欄位與前 2 筆）
const FM = { fields: ["日期", "成交股數", "成交金額", "成交筆數", "發行量加權股價指數", "漲跌點數"],
  data: [["115/11/02", "10,422,514,115", "799,687,507,911", "4,104,242", "44,920.14", "-291.69"], ["115/11/03", "15,218,510,001", "1,002,035,660,990", "7,682,883", "43,307.54", "-1,612.60"]] };

test("解析 FMTQIK 成交金額：民國日期轉西元、去千分位", () => {
  const m = E.parseFmtqikAmount(FM);
  assert.equal(m["2026-11-02"], 799687507911); assert.equal(m["2026-11-03"], 1002035660990);
  assert.deepEqual(E.parseFmtqikAmount({ fields: ["日期"], data: [] }), {});
});

test("預設用加權指數成交金額；量比依成交金額計算，和期貨量無關", () => {
  const s = E.clone(E.DEFAULTS); assert.equal(s.volume.source, "spot");
  const bars = walk2(500, 7), map = {}; bars.forEach((b, i) => { map[b.d] = 5e11 + (i % 7) * 1e10; });
  map[bars.at(-1).d] = 1.5e12;   // 最後一天成交金額放大
  assert.equal(E.attachSpotAmount(bars, map), bars.length);
  const ctx = E.prepare(bars, s), f = E.factorsAt(ctx, ctx.last, { tc: ctx.last }).F.volume;
  assert.equal(f.available, true); assert.equal(f.source, "spot"); assert.ok(f.ratio > 2, "成交金額放大 → 量比 > 2"); assert.match(f.reason, /加權指數成交金額/);
  // 期貨量大幅變動不影響（spot 模式）
  const b2 = bars.map(b => ({ ...b, v: b.v * 10 })), f2 = E.factorsAt(E.prepare(b2, s), ctx.last, { tc: ctx.last }).F.volume;
  assert.equal(f2.ratio, f.ratio);
  // 改回期貨量
  const sf = E.clone(s); sf.volume.source = "futures"; const f3 = E.factorsAt(E.prepare(bars, sf), ctx.last, { tc: ctx.last }).F.volume;
  assert.equal(f3.source, "futures"); assert.notEqual(f3.ratio, f.ratio);
});

test("缺成交金額：量價因子標示無資料（不當成 0 分），並說明缺哪一天", () => {
  const s = E.clone(E.DEFAULTS), bars = walk2(500, 7), map = {}; bars.forEach(b => { map[b.d] = 6e11; }); delete map[bars.at(-1).d];
  E.attachSpotAmount(bars, map);
  const f = E.factorsAt(E.prepare(bars, s), bars.length - 1, { tc: bars.length - 1 }).F.volume;
  assert.equal(f.available, false); assert.equal(f.score, null); assert.match(f.reason, /尚未公布或下載失敗/);
  s.volume.source = "x"; assert.ok(E.validate(s).some(e => /量能來源/.test(e)));
});
