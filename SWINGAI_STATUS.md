# SwingAI Bot — status LIVE_V2 (2026-12-08)

## Co działa
- Multi-TF swing: Daily + 4H + 1H
- AI ensemble: NB + GBM + QL + patterns
- Kelly sizing, correlation groups, circuit breaker −15%
- ATR-based TP/SL/trail
- **Live prices** na każdym `/status` i `/state-public` (Kraken batch → Binance → Coinbase)
- Endpoint `/prices` (publiczny)
- TIMEOUT pozycji 7 dni (swing)

## Deploy Cloudflare
1. Skopiuj `swingai_worker.js` (Revolut X) lub `worker_bot.js` (MEXC) do edytora Workera
2. Save & Deploy
3. Sprawdź: `GET https://<worker>/prices` → świeże tickery

## Różnica vs daytrader
Ten bot jest **swing** (dni–tydzień), nie daytrade:
- minScore wyższy, TP 10–18%, SL 4–7%
- brak EOD flat
- cykle co ~1h, nie co minuty
