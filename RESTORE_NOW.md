# PRZYWRÓĆ PEŁNY WORKER (2 minuty)

Plik `swingai_worker.js` na `main` został uszkodzony podczas pushy (limit rozmiaru API).

## Najszybsza naprawa (GitHub Web)

1. Otwórz pełny plik z dobrego commita:
   https://github.com/tomekfalek-cyber/swingai-bot/blob/75f273599eecb38d5867360f2afee1bfade47836/swingai_worker.js

2. Kliknij **Raw** → Ctrl+A → Ctrl+C

3. Wróć do main:
   https://github.com/tomekfalek-cyber/swingai-bot/blob/main/swingai_worker.js

4. Kliknij ikonę ołówka (Edit) → wklej całość → **Commit changes**

5. Cloudflare Worker → wklej ten sam kod → **Save and Deploy**

## Linia komend

```bash
curl -sL "https://raw.githubusercontent.com/tomekfalek-cyber/swingai-bot/75f273599eecb38d5867360f2afee1bfade47836/swingai_worker.js" -o swingai_worker.js
wc -c swingai_worker.js   # ~70–75 KB
git add swingai_worker.js
git commit -m "restore full swingai_worker.js from 75f273599eec"
git push
```

## Co to daje

- Pełny silnik AI (NB + GBM + QL + patterns)
- analyzeSwing, runBotCycle, Revolut X (revxMarketBuy/Sell)
- Kelly, regime, corr groups, circuit breaker

Live prices (enrich na /status) można dołożyć w następnym kroku — najpierw przywróć pełny bot jak był.
