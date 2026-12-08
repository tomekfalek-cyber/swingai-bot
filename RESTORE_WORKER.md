# Jak przywrócić pełny swingai_worker.js

Plik został podzielony (limit API push ~25KB). Złóż:

```bash
cat swingai_worker.part1 swingai_worker.part2 swingai_worker.part3 > swingai_worker.js
wc -c swingai_worker.js   # powinno być ~74851
```

Potem wklej do Cloudflare Worker → Save & Deploy.

Albo pobierz z historii (pełny silnik bez live prices):
https://raw.githubusercontent.com/tomekfalek-cyber/swingai-bot/75f273599e/swingai_worker.js

Wersja LIVE_V2 (te części) = pełny silnik + live prices na /status i /state-public.
