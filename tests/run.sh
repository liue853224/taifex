#!/bin/sh
# 執行全部測試：sh tests/run.sh
cd "$(dirname "$0")/.." && python3 build.py && node --test tests/engine.test.cjs tests/phase2.test.cjs tests/backtest.test.cjs tests/indicators.test.cjs tests/api.test.mjs tests/market.test.cjs tests/levels.test.cjs tests/quotefallback.test.cjs tests/review.test.cjs tests/positions.test.cjs tests/cross.test.cjs tests/spotvol.test.cjs tests/yahootrust.test.cjs tests/v4.test.cjs tests/v41.test.cjs tests/v42.test.cjs tests/alerts.test.mjs tests/ledger.test.cjs tests/v43.test.cjs tests/v431.test.cjs
