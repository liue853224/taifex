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
