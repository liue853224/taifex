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
