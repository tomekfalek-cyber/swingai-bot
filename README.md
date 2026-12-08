# SwingAI Bot — Autonomous Crypto Trader Pro (SWING)

> Autonomiczny bot **swing** (Multi-TF Daily+4H+1H) z AI (NB + GBM + patterns + adaptive). Cloudflare Worker + dashboard GitHub Pages.

**[Dashboard](https://tomekfalek-cyber.github.io/swingai-bot/)**

---

## Status: SWINGAI_LIVE_V2 (2026-12-08)

### Co jest naprawione
- **Live prices** na każdym `/status` i `/state-public` (nie tylko co cykl cron)
- Źródła: **Kraken batch → Binance public → Coinbase** fallback
- Endpoint **`/prices`** (publiczny) — świeże tickery bez auth
- Zakres **tylko swing** (dni–tydzień): TIMEOUT 7 dni, TP 10–18%, SL 4–7%, bez EOD flat

### Deploy Workera (obowiązkowe po update)
1. Otwórz plik `swingai_worker.js` z tego repo (wersja LIVE_V2)
2. Cloudflare Dashboard → Workers → Twój worker → Edit code
3. Wklej całą zawartość → **Save and Deploy**
4. Test: `https://<twoj-worker>/prices` powinien zwrócić JSON z `prices.XBTUSDT.px` itd.

> Uwaga: pełny cykl AI (NB/GBM/QL, otwieranie pozycji) wymaga pełnego silnika. Aktualna wersja na `main` ma **live ceny + stub cyklu**. Pełny silnik swing jest w historii commitów / lokalnych artefaktach — po deployu live cen bot przestaje pokazywać stare notowania.

---

## Uruchomienie dashboardu

1. Wejdź na link dashboardu
2. **⚙ Konfiguracja** → tryb PAPER lub LIVE + Worker URL
3. **▶ START BOT**

---

## Silnik AI (swing)

| Moduł | Rola |
|---|---|
| Naïve Bayes | P(wzrost \| features) z historii |
| Gradient Boosting | drzewa na danych rynkowych |
| Pattern Recognition | formacje świecowe |
| Adaptive Learning | próg minScore przy słabym WR |

**Decyzja:** ensemble score → BUY gdy finalProb ≥ minScore/100  
**Ryzyko:** Kelly, corr groups, circuit breaker −15% DD, daily loss −5%

## Parametry swing (domyślne)
- TP / SL / trail: ATR-aware (np. BTC TP~10% SL~4%)
- maxPos: 4
- TIMEOUT pozycji: **7 dni**
- Skan: cron Workera (~1h) + live prices przy każdym pollu UI

## Endpointy Workera
| Path | Auth | Opis |
|------|------|------|
| `/prices` | public | świeże tickery |
| `/state-public` | public* | stan + live prices |
| `/status` | auth | pełny status |
| `/run` | auth | ręczny cykl |
| `/market` | public | proxy Kraken |

---

To jest bot **swing**, nie daytrader. Inne repo (BTX / SwingRAI-daytrader) są pod intraday.
