# Live prices (UI)

## Co zrobione
1. **Worker** (`worker_bot.js`): przy kazdym `/status` i `/state-public` odswieza ceny (Kraken → Binance). Endpoint `/prices`.
2. **Dashboard** (`index.html`): co 20s odswieza ceny sygnalow i pozycji przez `getTicker` (to samo zrodlo co wykresy).

## Wazne
- **Nie zmienia decyzji kupna** — tylko wyswietlanie w panelu.
- Bot przy skanie i tak bierze swieze dane.

## Deploy Worker
Jesli `worker_bot.js` na main ma mniej niz ~70 KB, przywroc z:
https://raw.githubusercontent.com/tomekfalek-cyber/swingai-bot/cff59b5b9b3e1379c8bd9ee4e83d60f5e2561038/worker_bot.js
albo wklej plik z artifacts/worker_bot.js (z live prices).

Cloudflare → Edit code → wklej → Save and Deploy.
