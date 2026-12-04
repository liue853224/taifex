# 交易評價（台指期多空判斷，Cloudflare Worker）

手機用的台指期多空評分、技術分析、回測與 Discord 推播。

## 結構
- `engine.js` `eval4.js` `levels.js` `indicators.js` `backtest.js` `market.js` `positions.js` `research.js`：計算模組（瀏覽器與 Worker 共用）
- `worker_src.js`：Worker 主程式（API、推播排程、多裝置同步）
- `page.html`：前端頁面
- `icons/`：網站圖示
- `build.py`：把上面全部組成 `worker.js`（部署用的單一檔案）
- `tests/`：測試

## 建置與測試
```sh
sh tests/run.sh      # 會先執行 build.py，再跑全部測試
```

## 部署
推送到 `main` 會觸發 Cloudflare Workers Builds，執行 `npx wrangler deploy`（設定見 `wrangler.jsonc`）。
祕密 `DISCORD_WEBHOOK`、`ALERT_KEY` 只在 Cloudflare 儀表板設定。

## v4.3 變更摘要
- 回測帳務：減碼已實現損益計入整筆交易淨損益；成交帳本（entry/add/roll/reduce/exit）；未實現損益另列；帳務與資金變化核對。
- 停損：保存每次停損的價格、生效與失效時間（異動紀錄）；逐段檢查；狀態分為尚未觸及／已確認觸及／可能觸及／資料不足；觸發只是提醒，不改動持倉。
- 交易計畫共用核心（Backtest.planCore／roundPx／netRR／rrGate）：停損、目標取到跳動單位（保守方向）；正式門檻用淨風報比；目標來源分有效壓力／ATR 推估／順勢／壓力太近。
- 候選進場品質模型（研究用，Eval4.qualityStudy）與三種情境劇本（Eval4.scenarios），都不加進評分。
- 成交量分布：量能守恆與資料檢查，日 K 估算版降權（levels.vpEstWeight，預設 0.5）。
- 報價核對：允許使用（設定）與已核對（時間、合約、時段、日期）分開；交易日曆標示為推估。
- 加碼：Backtest.addOnCheck 共用（停損不放寬、跳空、保證金、風險 %、單筆最大虧損），任一不符就取消。

## v4.3.1 修正摘要
- 報價核對納入正式資格：允許使用＋已核對（時間、合約、時段、日期）＋未過期，盤中評分才可作正式判斷；否則只是暫時評價，正式判斷沿用收盤評分。Yahoo「近一」合約依到期規則（第三個星期三）推定，到期日前後 1 天無法確定。
- 停損確認只用已核對且合約與持倉相同的報價；推播同步持倉合約，合約無法確認只送「可能觸及」。
- 劇本：型態（回測細分正常回測／跌破後站回／支撐失效／支撐重新建立；突破需量能與收盤確認）與交易資格分開。
- 淨風報比：完整精度、跳空用淨值、成交價含滑價不重扣、期交稅用未還原價格；levels／eval4／engine／回測／前端同一套。
- 成交帳本逐筆記錄成交價、基準價、滑價、手續費、期交稅；滑價逐筆加總；完整精度。
- 持倉風險分「停損出場淨損益（成本風險）」與「權益回吐」；只有使用者設定上限時才阻擋。
- qualityStudy 加入 Purged Split，揭露樣本數、期間與缺值處理。
