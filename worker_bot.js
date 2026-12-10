// SwingAI Bot 24/7 – Cloudflare Worker – MEXC VERSION
// Gielda (egzekucja zlecen): MEXC (spot) | Dane rynkowe (klines/ticker/orderbook): Kraken public API
// Multi-TF (Daily+4H+1H), NB+GBM+QL, PATTERNS, Kelly, ATR-TP/SL, CORR, OBI

// ─────────────────────────────────────────────────────────────────────
// KONFIGURACJA
// ─────────────────────────────────────────────────────────────────────
// Kraken public API jako zrodlo danych – nie blokuje CF Workers
// Pary Kraken: XBTUSDT, ETHUSDT itd. | Handel MEXC: BTCUSDC – mapowanie w mexcSymbol()
// Uwaga: BTC w Kraken = XBT
const PAIRS = ['SOLUSDT', 'XRPUSDT', 'ADAUSDT'];
const FEE   = 0.002;
const TIMEOUT_MS = 7 * 24 * 3600000; // 7 dni

const CORR_GROUPS = [
  ['XBTUSDT'],
  ['ETHUSDT'],
  ['SOLUSDT'],
  ['XRPUSDT','ADAUSDT']
];


const PAIR_PARAMS_DEFAULT = {
  'XBTUSDT':  { tp:0.10, sl:0.04, minScore:62 },
  'ETHUSDT':  { tp:0.12, sl:0.05, minScore:60 },
  'SOLUSDT':  { tp:0.14, sl:0.06, minScore:58 },
  'XRPUSDT':  { tp:0.15, sl:0.06, minScore:58 },
  'ADAUSDT':  { tp:0.14, sl:0.06, minScore:58 }
};

// ─────────────────────────────────────────────────────────────────────
// GŁÓWNY HANDLER
// ─────────────────────────────────────────────────────────────────────
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runBotCycle(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS')
      return new Response(null, { status: 204, headers: corsHeaders() });

    // ── AUTENTYKACJA ──────────────────────────────────────────────────
    // WAZNE: brak domyslnej (hardkodowanej) wartosci - jesli AUTH_SECRET nie jest
    // ustawiony jako Cloudflare secret, isAuth jest ZAWSZE false (nie porownujemy
    // pustych stringow ze soba). Wczesniej fallback 'swingai-secret-2024' byl
    // publicznie znany (m.in. z publicznego repo GitHub), co dawalo kazdemu w
    // internecie pelna kontrole nad botem (zmiana kluczy MEXC, TP/SL, start/stop)
    // mimo PIN-u na '/', bo PIN chronil tylko widok dashboardu, nie te endpointy.
    const AUTH_SECRET = env.AUTH_SECRET || '';
    const authHeader  = request.headers.get('Authorization') || '';
    const authParam   = url.searchParams.get('auth') || '';
    const isAuth = !!AUTH_SECRET && (authHeader === 'Bearer ' + AUTH_SECRET || authParam === AUTH_SECRET);
    const publicPaths = ['/', '/status-public', '/market', '/prices', '/verify-pin', '/change-pin'];
    if (!isAuth && !publicPaths.includes(url.pathname)) {
      return new Response('Unauthorized', { status: 401, headers: corsHeaders() });
    }

    // ── PIN GATE (dostep do dashboardu na '/') ─────────────────────────
    // PIN (hash SHA-256) trzymany w KV pod 'pinHash' - nigdy nie trafia do
    // kodu ani do przegladarki. Po poprawnym PIN-ie Worker ustawia cookie
    // sesji (HttpOnly, 30 dni), ktore przegladarka wysyla automatycznie
    // przy kazdym kolejnym wejsciu na '/'. Limit 5 nieudanych prob / 15 min
    // na IP (CF-Connecting-IP) chroni przed brute-force 8-cyfrowego PIN-u.
    if (url.pathname === '/verify-pin' && request.method === 'POST') {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const rl = await checkPinRateLimit(env, ip);
      if (rl.blocked) {
        return jsonResp({ ok:false, error:'Za wiele nieudanych prob. Sprobuj za 15 minut.' }, 429);
      }
      let pin = '';
      try { const body = await request.json(); pin = String(body.pin || ''); } catch(e) {}
      const storedHash = await env.SWINGAI_KV.get('pinHash');
      const inputHash  = await sha256Hex(pin);
      if (!storedHash || inputHash !== storedHash) {
        await recordPinFail(env, rl.key);
        return jsonResp({ ok:false, error:'Nieprawidlowy PIN' }, 401);
      }
      await clearPinFail(env, rl.key);
      const sid = randomToken(32);
      await env.SWINGAI_KV.put('sess_' + sid, '1', { expirationTtl: 30 * 24 * 3600 });
      const headers = Object.assign({ 'Content-Type': 'application/json' }, corsHeaders());
      headers['Set-Cookie'] = 'swingai_sess=' + sid + '; Path=/; Max-Age=' + (30*24*3600) + '; HttpOnly; Secure; SameSite=Lax';
      return new Response(JSON.stringify({ ok:true }), { headers });
    }

    // Zmiana PIN-u z panelu konfiguracji – wymaga aktywnej sesji (juz zalogowany
    // PIN-em) ORAZ znajomosci aktualnego PIN-u. Ten sam limiter co /verify-pin
    // (per IP), zeby nie dalo sie brute-force'owac aktualnego PIN-u przez ten endpoint.
    if (url.pathname === '/change-pin' && request.method === 'POST') {
      const sessionOk = await isValidSession(env, request);
      if (!sessionOk) return jsonResp({ ok:false, error:'Sesja wygasla – zaloguj sie ponownie' }, 401);
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const rl = await checkPinRateLimit(env, ip);
      if (rl.blocked) return jsonResp({ ok:false, error:'Za wiele nieudanych prob. Sprobuj za 15 minut.' }, 429);
      let oldPin = '', newPin = '';
      try { const body = await request.json(); oldPin = String(body.oldPin || ''); newPin = String(body.newPin || ''); } catch(e) {}
      if (!/^\d{8}$/.test(newPin)) return jsonResp({ ok:false, error:'Nowy PIN musi miec 8 cyfr' }, 400);
      const storedHash = await env.SWINGAI_KV.get('pinHash');
      const oldHash    = await sha256Hex(oldPin);
      if (!storedHash || oldHash !== storedHash) {
        await recordPinFail(env, rl.key);
        return jsonResp({ ok:false, error:'Aktualny PIN nieprawidlowy' }, 401);
      }
      await clearPinFail(env, rl.key);
      const newHash = await sha256Hex(newPin);
      await env.SWINGAI_KV.put('pinHash', newHash);
      return jsonResp({ ok:true });
    }

    if (url.pathname === '/start-paper') {
      const oldCfg = await getConfig(env);
      const cfg = defaultConfig();
      cfg.active = true; cfg.mode = 'paper'; cfg.startedAt = Date.now();
      await env.SWINGAI_KV.put('config', JSON.stringify(cfg));
      // Restart w tym samym trybie (np. po zatrzymaniu przez Cloudflare) ma wznowic
      // dzialanie z otwartymi pozycjami, nie czyscic ich jak przy pierwszym starcie.
      const oldState = await getState(env);
      const freshState = (oldCfg.mode === 'paper')
  ? { ...defaultState(), ...oldState, cycleRunning: false, cycleStartedAt: 0 }
  : defaultState();
      await env.SWINGAI_KV.put('state', JSON.stringify(freshState));
      ctx.waitUntil(runBotCycle(env));
      return new Response(redirectHTML('✅ Bot PAPER uruchomiony!'), { headers: {'Content-Type':'text/html;charset=utf-8'} });
    }

    if (url.pathname === '/start-live') {
      // Wymagane POST + JSON body - klucze API MEXC i AUTH_SECRET nie moga trafiac
      // do URL (query string), bo koncza w historii przegladarki, logach Cloudflare
      // i logach firmowych proxy z TLS inspection (np. Zscaler).
      if (request.method !== 'POST') {
        return jsonResp({ ok:false, error:'Wymagana metoda POST - klucze API nie moga byc w URL' }, 405);
      }
      let b = {};
      try { b = await request.json(); } catch(e) {}
      const cfg = defaultConfig();
      cfg.active = true; cfg.mode = 'mexc'; cfg.startedAt = Date.now();
      cfg.mexcApiKey = b.key  || '';
      cfg.mexcSecret = b.sec  || '';
      cfg.tp    = parseFloat(b.tp    ?? 12) / 100;
      cfg.sl    = parseFloat(b.sl    ?? 5)  / 100;
      cfg.trail = parseFloat(b.trail ?? 6)  / 100;
      cfg.minScore = parseInt(b.score ?? 58);
      cfg.maxPos   = parseInt(b.maxp  ?? 4);
      cfg.posSize  = parseFloat(b.size ?? 15);
      cfg.tgToken  = b.tg   || '';
      cfg.tgChat   = b.tgc  || '';
      const oldCfg = await getConfig(env);
      await env.SWINGAI_KV.put('config', JSON.stringify(cfg));
      // Restart w trybie mexc (np. po zatrzymaniu przez Cloudflare) ma wznowic
      // dzialanie z otwartymi pozycjami; pelny reset stanu tylko przy realnej
      // zmianie trybu (paper -> mexc), bo pozycje z paper tradingu nie odpowiadaja
      // realnym pozycjom na gieldzie.
      const oldState = await getState(env);
      const freshState = (oldCfg.mode === 'mexc')
  ? { ...defaultState(), ...oldState, cycleRunning: false, cycleStartedAt: 0 }
  : defaultState();
      await env.SWINGAI_KV.put('state', JSON.stringify(freshState));
      ctx.waitUntil(runBotCycle(env));
      return jsonResp({ ok:true, msg:'Bot LIVE uruchomiony!' });
    }

    if (url.pathname === '/save-config') {
      // Wymagane POST + JSON body - patrz uzasadnienie w /start-live wyzej.
      if (request.method !== 'POST') {
        return jsonResp({ ok:false, error:'Wymagana metoda POST - klucze API nie moga byc w URL' }, 405);
      }
      let b = {};
      try { b = await request.json(); } catch(e) {}
      const cfg = await getConfig(env);
      // Tryb handlu – zmiana PAPER<->MEXC bez resetu stanu (positions/trades/log),
      // w odroznieniu od /start-live i /start-paper, ktore zerowaly cala historie.
      // Bez tego przelacznik trybu w ustawieniach na dashboardzie nic nie robil –
      // saveSettings() nigdy nie wysylal trybu do Workera, wiec KV zostawal na
      // 'paper' nawet po wybraniu MEXC live w interfejsie.
      if (b.mode === 'paper' || b.mode === 'mexc') cfg.mode = b.mode;
      // Klucze API – zapisz tylko jesli niepuste
      if (b.key)  cfg.mexcApiKey = b.key;
      if (b.sec)  cfg.mexcSecret = b.sec;
      if (b.tg)   cfg.tgToken    = b.tg;
      if (b.tgc)  cfg.tgChat     = b.tgc;
      // Parametry handlowe
      if (b.tp    != null) cfg.tp       = parseFloat(b.tp)    / 100;
      if (b.sl    != null) cfg.sl       = parseFloat(b.sl)    / 100;
      if (b.trail != null) cfg.trail    = parseFloat(b.trail) / 100;
      if (b.score != null) cfg.minScore = parseInt(b.score);
      if (b.maxp  != null) cfg.maxPos   = parseInt(b.maxp);
      if (b.size  != null) cfg.posSize  = parseFloat(b.size);
      await env.SWINGAI_KV.put('config', JSON.stringify(cfg));
      return jsonResp({ok:true, msg:'Konfiguracja zapisana'});
    }

    // Recznie dodaje pozycje do state.positions - do odtworzenia realnej pozycji
    // z gieldy po tym jak /start-live wyzerowal stan bota (bug naprawiony 2026-09-24,
    // ale nie odtwarza danych utraconych PRZED poprawka). Chronione tym samym
    // globalnym AUTH_SECRET co inne endpointy kontrolne (patrz gate na starcie fetch()).
    if (url.pathname === '/add-position' && request.method === 'POST') {
      let b = {};
      try { b = await request.json(); } catch(e) {}
      const sym   = String(b.sym || '').toUpperCase();
      const entry = parseFloat(b.entry);
      const qty   = parseFloat(b.qty);
      if (!sym || !(entry > 0) || !(qty > 0)) {
        return jsonResp({ ok:false, error:'Wymagane: sym, entry (cena wejscia), qty (ilosc) - wszystkie > 0' }, 400);
      }
      const cfg   = await getConfig(env);
      const state = await getState(env);
      if (!Array.isArray(state.positions)) state.positions = [];
      if (state.positions.some(p => p.sym === sym)) {
        return jsonResp({ ok:false, error:'Pozycja ' + sym + ' juz istnieje w state.positions' }, 409);
      }
      const trailDist = (b.trail != null) ? parseFloat(b.trail) / 100 : cfg.trail;
      const tp = (b.tp != null) ? parseFloat(b.tp) : 0; // 0 => checkPositions uzyje entry*(1+cfg.tp)
      const sl = (b.sl != null) ? parseFloat(b.sl) : 0; // 0 => checkPositions uzyje entry*(1-cfg.sl)
      const pos = {
        sym, entry, qty, cp: entry, highP: entry,
        sl, tp, trailDist,
        entryTs: b.entryTs ? Number(b.entryTs) : Date.now(),
        score: 0, finalProb: 0, aiMethod: 'MANUAL', nbFeatures: null, gbmFeatures: null,
        qlSig: null, gbmProb: null, nbLabel: 'NEUTRAL',
        why: 'Recznie odtworzona po utracie stanu (Cloudflare reset)', size: entry * qty, rr: 0
      };
      state.positions.push(pos);
      addLog(state, 'RECZNIE dodano pozycje ' + sym + ' @ ' + entry + ' qty=' + qty, 'warn');
      await env.SWINGAI_KV.put('state', JSON.stringify(state));
      return jsonResp({ ok:true, position: pos });
    }

    if (url.pathname === '/delete-keys') {
      const which = url.searchParams.get('w') || 'all';
      const cfg = await getConfig(env);
      if (which === 'mexc' || which === 'all') {
        cfg.mexcApiKey = ''; cfg.mexcSecret = '';
      }
      if (which === 'tg' || which === 'all') {
        cfg.tgToken = ''; cfg.tgChat = '';
      }
      await env.SWINGAI_KV.put('config', JSON.stringify(cfg));
      const label = which === 'mexc' ? 'klucze MEXC' : which === 'tg' ? 'Telegram' : 'wszystkie klucze';
      return new Response(redirectHTML('🗑️ Usunięto: ' + label), { headers: {'Content-Type':'text/html;charset=utf-8'} });
    }

    if (url.pathname === '/test-exchange') {
      const exUrl = url.searchParams.get('u') || '';
      if (!exUrl) return jsonResp({ error: 'brak parametru u' });
      try {
        const r = await fetchWithTimeout(exUrl, 8000, { headers: { 'Content-Type': 'application/json' } });
        const text = await r.text();
        return jsonResp({ status: r.status, body: text.slice(0, 300) });
      } catch(e) {
        return jsonResp({ status: 0, error: e.message });
      }
    }

    if (url.pathname === '/balance') {
      const cfg   = await getConfig(env);
      const state = await getState(env);
      if (cfg.mode !== 'mexc' || !cfg.mexcApiKey) {
        return jsonResp({ balance: null, mode: cfg.mode });
      }
      // Pobierz świeże saldo z MEXC bezpośrednio – MEXC nie blokuje Cloudflare
      try {
        const fresh = await mexcGetBalance(cfg);
        return jsonResp({ balance: fresh, mode: 'live' });
      } catch(e) {
        return jsonResp({ balance: null, mode: 'live', error: e.message });
      }
    }

    if (url.pathname === '/stop') {
      const cfg = await getConfig(env);
      cfg.active = false;
      await env.SWINGAI_KV.put('config', JSON.stringify(cfg));
      return new Response(redirectHTML('⏹ Bot zatrzymany'), { headers: {'Content-Type':'text/html;charset=utf-8'} });
    }

    if (url.pathname === '/run') {
      const cfg = await getConfig(env);
      if (!cfg.active)
        return new Response(redirectHTML('⚠️ Bot nieaktywny – uruchom najpierw'), { headers: {'Content-Type':'text/html;charset=utf-8'} });
      ctx.waitUntil(runBotCycle(env));
      return new Response(redirectHTML('🚀 Skan uruchomiony! Wróć za 30 sekund...'), { headers: {'Content-Type':'text/html;charset=utf-8'} });
    }

    // /prices – zywe tickery (Kraken batch -> Binance fallback), tylko odczyt, bez zapisu do KV
    if (url.pathname === '/prices') {
      const tickers = await fetchLiveTickers(PAIRS);
      return jsonResp({ ts: Date.now(), prices: tickers });
    }

    if (url.pathname === '/status') {
      const cfg   = await getConfig(env);
      const state = await getState(env);
      // Usuń klucze API z odpowiedzi – nigdy nie eksponuj secretów
      const safeCfg = { ...cfg, mexcApiKey: cfg.mexcApiKey ? '***' : '', mexcSecret: cfg.mexcSecret ? '***' : '', tgToken: cfg.tgToken ? '***' : '' };
      // Zywe ceny tylko w odpowiedzi (kopia stanu) – KV nietkniete
      const liveState = await enrichWithTimeout(state, 4000);
      return jsonResp({ config: safeCfg, state: liveState });
    }

    if (url.pathname === '/tg-updates') {
      const cfg = await getConfig(env);
      const r = await fetchWithTimeout('https://api.telegram.org/bot' + cfg.tgToken + '/getUpdates', 8000);
      const d = await r.json();
      return jsonResp(d);
    }

    if (url.pathname === '/tg-test') {
      const cfg = await getConfig(env);
      const payload = { chat_id: cfg.tgChat, text: 'test', parse_mode: 'HTML' };
      const tgUrl = 'https://api.telegram.org/bot' + cfg.tgToken + '/sendMessage';
      let tgResult;
      try {
        const r = await fetchWithTimeout(tgUrl, 8000, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload) });
        tgResult = await r.json();
      } catch(e) { tgResult = { fetchError: e.message }; }
      return jsonResp({ tokenPrefix: cfg.tgToken.slice(0,12)+'...', chat_id: cfg.tgChat, payload, tgResult });
    }

    if (url.pathname === '/send-welcome') {
      const cfg = await getConfig(env);
      if (!cfg.tgToken || !cfg.tgChat) {
        return jsonResp({ ok: false, error: 'Brak tokenu Telegram w konfiguracji', token: !!cfg.tgToken, chat: !!cfg.tgChat });
      }
      try {
        const tgResp = await fetchWithTimeout(
          'https://api.telegram.org/bot' + cfg.tgToken + '/sendMessage',
          8000,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: cfg.tgChat,
              text: '🤖 Witaj! SwingAI Bot 24/7 aktywny.\n\nPołączenie działa ✅\nPary: BTC ETH SOL XRP ADA\nSkany co 10 min przez Cloudflare Worker.',
              parse_mode: 'HTML'
            })
          }
        );
        const tgJson = await tgResp.json();
        return jsonResp({ ok: tgJson.ok, tg: tgJson });
      } catch(e) {
        return jsonResp({ ok: false, error: e.message });
      }
    }

    if (url.pathname === '/save-tg' && request.method === 'POST') {
      try {
        const body = await request.json();
        const cfg = await getConfig(env);
        const oldToken = cfg.tgToken;
        if (body.tg)  cfg.tgToken = body.tg;
        if (body.tgc) cfg.tgChat  = body.tgc;
        await env.SWINGAI_KV.put('config', JSON.stringify(cfg));
        return jsonResp({ ok: true, wasNew: !oldToken && !!cfg.tgToken });
      } catch(e) {
        return jsonResp({ ok: false, error: e.message });
      }
    }

    // /market – publiczny proxy Kraken dla dashboard (wykresy świecowe)
    if (url.pathname === '/market') {
      const path = url.searchParams.get('path') || '';
      const qs   = url.searchParams.get('qs')   || '';
      if (path.includes('..') || qs.includes('..')) {
        return new Response('Forbidden', { status: 403, headers: corsHeaders() });
      }
      const allowed = ['/0/public/OHLC', '/0/public/Ticker', '/0/public/Depth'];
      if (!allowed.includes(path.split('?')[0])) {
        return new Response('Forbidden', { status: 403, headers: corsHeaders() });
      }
      try {
        const krakenUrl = 'https://api.kraken.com' + path + (qs ? '?' + qs : '');
        const r = await fetchWithTimeout(krakenUrl, 8000, { headers: { 'User-Agent': 'SwingAI/1.0' } });
        const body = await r.text();
        return new Response(body, { status: r.status, headers: { 'Content-Type': 'application/json', ...corsHeaders() } });
      } catch(e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders() } });
      }
    }

    // /status-public – polling UI dashboardu. Mimo nazwy WYMAGA sesji PIN (cookie
    // swingai_sess) - wczesniej byl faktycznie publiczny (kazdy w internecie widzial
    // realne saldo MEXC, dzienny PnL i pozycje bez logowania). Dashboard jest tego
    // samego originu co Worker, wiec przegladarka i tak wysyla cookie sesji automatycznie -
    // ta zmiana nie wymaga zadnej modyfikacji frontendu.
    if (url.pathname === '/status-public') {
      if (!(await isValidSession(env, request))) {
        return new Response('Unauthorized', { status: 401, headers: corsHeaders() });
      }
      const rawState = await getState(env);
      const cfg   = await getConfig(env);
      // Zywe ceny tylko w odpowiedzi (kopia stanu) – KV nietkniete
      const state = await enrichWithTimeout(rawState, 4000);
      const nextCycle = state.nextCycle || (state.lastCycle ? state.lastCycle + 10 * 60 * 1000 : null);
      return jsonResp({
        iter:        state.iter        || 0,
        lastCycle:   state.lastCycle   || null,
        nextCycle:   nextCycle,
        posCount:    (state.positions  || []).length,
        positions:   state.positions   || [],
        active:      cfg.active        || false,
        dailyPnl:    state.dailyPnl    || 0,
        liveBalance: (state.liveBalance != null ? state.liveBalance : null),
        liveBalanceErr: state.liveBalanceErr || null,
        lastFG:      state.lastFG      || { val:50, label:'Neutral' },
        lastSigs:    state.lastSigs    || [],
        livePrices:  state.livePrices  || null,
        livePricesTs: state.livePricesTs || null,
        trades:      (state.trades     || []).slice(0, 60),
        mode:        cfg.mode          || 'paper',
        log:         (state.log        || []).slice(0, 60)
      });
    }

    const sessionOk = await isValidSession(env, request);
    if (!sessionOk) {
      return new Response(pinPageHTML(), { headers: { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders() } });
    }
    const cfg   = await getConfig(env);
    const state = await getState(env);
    return new Response(await dashboardHTML(cfg, state, env), {
      headers: { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders() }
    });
  }
};

// ─────────────────────────────────────────────────────────────────────
// GŁÓWNA LOGIKA CYKLU
// ─────────────────────────────────────────────────────────────────────
async function runBotCycle(env) {
  const cfg   = await getConfig(env);
  if (!cfg.active) return;
  const state = await getState(env);

  // Zabezpieczenie przed rownoleglym uruchomieniem cyklu.
  // Masz kilka niezaleznych zrodel wyzwalajacych /run: wlasny Cron Trigger Workera
  // (co 10 min), watchdog (osobny Cron Trigger pingujacy /run, rowniez co 10 min)
  // i reczny "Wymus skan". Bez tej blokady dwa cykle moga czytac i nadpisywac ten
  // sam klucz KV 'state' rownolegle, co gubi zmiany (otwarte pozycje, iter, log)
  // i objawia sie "zawieszeniem" az do recznego resetu. Blokada jest samoczynnie
  // odblokowujaca sie (stale-lock) na wypadek gdyby poprzedni cykl padl w polowie
  // i nigdy jej nie zdjal.
  const now = Date.now();
  // WAZNE: 5 pairs x 3 interwaly klines + orderbook, kazde z retry do 3 prob na
  // rate-limit Krakena (do +5s backoff na wywolanie) + sleep 400ms miedzy wywolaniami
  // w analyzeSwing + sleep 700ms miedzy parami + checkPositions + F&G + BTC guard +
  // saldo MEXC + Telegram = realistyczny NAJGORSZY (ale wciaz normalny, nie zawieszony)
  // czas 1 cyklu moze dojsc do ok. 5-6 min przy wolnych/rate-limitowanych odpowiedziach
  // API. Cron i watchdog teraz odpalaja co 10 min (zamiast 5) wlasnie po to, zeby ten
  // NAJGORSZY czas mial pewny zapas przed kolejnym triggerem. Prog 8 min wciaz daje
  // bezpieczny margines nad 10-minutowym interwalem triggerow.
  // WAZNE: od niedawna kazde zapytanie do Krakena ma wbudowany retry (do 3 prob,
  // opoznienia 500/1500/3000ms) na wypadek rate-limitu - to dobra poprawka, ale
  // oznacza, ze POJEDYNCZE zapytanie moze teraz trwac do ~29s w najgorszym razie
  // (3x do 8s timeout + odczekiwanie miedzy probami), zamiast max 8s wczesniej.
  // Przy 5 parach x 4 zapytania (Daily+4H+1H+orderbook) = 20 zapytan/cykl, jesli
  // Kraken zacznie limitowac, najgorszy czas SAMEGO pobierania danych moze dojsc
  // do ~10 minut, nie liczac reszty logiki (checkPositions, F&G, BTC guard, MEXC,
  // Telegram). Poprzedni prog 8 min byl za krotki wobec tego nowego najgorszego
  // przypadku - cykl spowolniony przez retry moglby zostac falszywie uznany za
  // "zawieszony" i kolejny trigger (co 10 min) wystartowalby rownolegle, co
  // objawia sie dlugotrwalym (nawet ponad godzine) chaotycznym nakladaniem sie
  // cykli. 20 minut daje bezpieczny zapas (2 pelne interwaly triggera).
  const STALE_LOCK_MS = 20 * 60 * 1000;
  if (state.cycleRunning && (now - (state.cycleStartedAt || 0)) < STALE_LOCK_MS) {
    return; // inny cykl juz trwa - pomijamy ten trigger, nie nadpisujemy jego pracy
  }
  // ZNANE OGRANICZENIE (swiadomie zaakceptowane, nie naprawiane): odczyt stanu
  // (getState wyzej) + ten warunek + poniższy zapis 'cycleRunning=true' NIE sa
  // atomowe (Workers KV nie ma compare-and-swap). Przy bardzo waskim oknie (dwa
  // triggery - cron + recznie /run - trafiajace w te sama milisekunde) obie moglyby
  // przejsc warunek zanim ktorykolwiek zapisze blokade, i odpalic dwa rownolegle
  // cykle nadpisujace ten sam stan. Realne ryzyko jest bardzo niskie (potrzeba
  // dwoch triggerow w tym samym ~10-50ms oknie), a pelne rozwiazanie wymagaloby
  // Durable Objects (plan platny Cloudflare) - poza zakresem obecnej architektury.
  state.cycleRunning   = true;
  state.cycleStartedAt = now;
  await env.SWINGAI_KV.put('state', JSON.stringify(state));

  // Od tego miejsca AZ DO KONCA funkcji dziala try/finally (nizej) - gwarantuje to,
  // ze blokada cycleRunning ZAWSZE zostanie zwolniona, niezaleznie od tego, czy
  // wyjatek wystapi w resecie dziennym, circuit breakerze, ladowaniu modeli AI,
  // czy w glownej logice skanu. Poprzednio tylko sama logika skanu byla chroniona -
  // blad gdziekolwiek indziej zostawialby blokade zaciecionym na 8 minut bez zadnego
  // wpisu w logu tlumaczacego dlaczego.
  try {
    state.iter  = (state.iter || 0) + 1;
    addLog(state, '--- Skan #' + state.iter + ' ---');

    // Daily reset: zeruj dzienny PnL i startBalance o północy UTC
  const todayUTC = new Date().toISOString().slice(0, 10);
  if (state.dailyDate !== todayUTC) {
    state.dailyDate         = todayUTC;
    state.dailyPnl          = 0;
    state.dailyStartBalance = 0;
  }

  // Drawdown Circuit Breaker
  const currentBalance = cfg.mode === 'mexc'
    ? (state.liveBalance > 0 ? state.liveBalance : 0)
    : (state.paperBalance > 0 ? state.paperBalance : (cfg.paperBalance || 1000));
  // Reset peakBalance gdy przełączono z paper na live – nie porównuj $19 live do $1000 paper
  if (cfg.mode === 'mexc' && (!state.peakBalanceMode || state.peakBalanceMode !== 'live')) {
    state.peakBalance = currentBalance > 0 ? currentBalance : 0;
    state.peakBalanceMode = 'live';
    state.drawdownBlock = 0; // skasuj blokadę paper przy starcie live
    addLog(state, 'Circuit breaker reset – nowy peak live: $' + currentBalance.toFixed(2), 'ok');
  } else if (cfg.mode !== 'mexc' && state.peakBalanceMode === 'live') {
    state.peakBalanceMode = 'paper';
    state.peakBalance = currentBalance;
  }
   if (currentBalance > 0) {
    if (!state.peakBalance || state.peakBalance < currentBalance) state.peakBalance = currentBalance;
    const drawdown = state.peakBalance > 0 ? (state.peakBalance - currentBalance) / state.peakBalance : 0;
    const drawdownBlocked = (state.drawdownBlock || 0) > Date.now();
    if (drawdown > 0.15 && !drawdownBlocked) {
      state.drawdownBlock = Date.now() + 24 * 3600000;
      addLog(state, 'Circuit breaker: -15% drawdown ($' + state.peakBalance.toFixed(2) + ' – $' + currentBalance.toFixed(2) + ') – blokada BUY 24h', 'err');
    }
  }

  // Załaduj modele AI z KV
  const nb  = makeNB(state.nb);
  const gbm = makeGBM(state.gbm);
  const ql  = makeQL(state.ql);
  const ew  = state.ensembleW || { score:1, nb:0.8, gbm:0.9, obi:0.3, ql:0.5 };
  const pairParams = state.pairParams || {};
  const adaptiveMinScore = state.adaptiveMinScore || cfg.minScore;

  try {
    // 1. Fear & Greed (z cache 1h w state)
    const fg = await getFearGreed(state);

    // 2. BTC Guard
    const btcDrop = await btcDropGuard();
    if (btcDrop) addLog(state, 'BTC Guard aktywny – brak nowych long na altcoinach', 'warn');

    // 2b. Synchronizuj z realnym kontem MEXC - wykryj pozycje, ktore istnieja na
    // gieldzie (otwarte przez bota LUB recznie przez uzytkownika) ale nie sa w
    // state.positions (np. po utracie stanu przy restarcie/resecie Workera).
    // Dziala co cykl (self-healing) - nie wymaga recznego /add-position.
    await syncPositionsFromExchange(cfg, state);

    // 3. Sprawdź otwarte pozycje
    await checkPositions(cfg, state, env, ql);

          // 4. Skanuj pary - DIAGNOSTYKA
    const sigs = [];
    const currentAccountBalance = cfg.mode === 'mexc' ? (state.liveBalance || 0) : (state.paperBalance || 1000);
    
    for (const sym of PAIRS) {
      try {
        const s = await analyzeSwing(sym, cfg, state, nb, gbm, ql, ew, pairParams, adaptiveMinScore, currentAccountBalance);
        sigs.push(s);
        state.lastSigs = state.lastSigs || [];
      } catch(e) {
        addLog(state, sym + ': ' + e.message, 'warn');
      }
      await sleep(2000);
    }
    
    sigs.sort((a, b) => b.finalProb - a.finalProb);
    state.lastSigs = sigs.map(s => ({
      sym: s.sym, score: s.score, finalProb: s.finalProb,
      price: s.price, rsiD: s.rsiD, rsi4h: s.rsi4h,
      trend: s.trendD >= 1 ? 'UP' : s.trendD === 0 ? 'FLAT' : 'DN',
      buy: s.buy, why: s.why,
      patterns: (s.patterns||[]).map(p => p.name),
      aiMethod: s.aiMethod, regime: s.regime || 'neutral'
    }));
    
    // DIAGNOSTYKA: Pokaż dlaczego bot nie otwiera pozycji
    const buySignals = sigs.filter(s => s.buy).length;
    const bestScore = sigs[0] ? (sigs[0].finalProb*100).toFixed(1) : '0';
    if (buySignals > 0) {
      addLog(state, `✅ Sygnały BUY: ${buySignals}/${sigs.length} (najlepszy: ${bestScore}%)`, 'ok');
    } else {
      addLog(state, `❌ Brak sygnałów BUY. Najlepszy score: ${bestScore}% | Sprawdź minScore w ustawieniach`, 'warn');
    }
       // 5. Otwórz pozycje
    const fallbackBalance = cfg.mode === 'mexc' ? (state.liveBalance > 0 ? state.liveBalance : 1000) : (cfg.paperBalance || 1000);
    const dailyBase = state.dailyStartBalance > 0 ? state.dailyStartBalance : fallbackBalance;
    const dailyLossOk = (state.dailyPnl || 0) > -0.05 * dailyBase;

    if (fg.val < 15) {
      addLog(state, 'F&G=' + fg.val + ' (ekstremalna panika) – blokada BUY', 'warn');
      // explicit return – bez tego blokada była tylko kosmetyczna (logowała warning ale nie zatrzymywała pętli)
    } else if (!dailyLossOk) {
      addLog(state, 'Dzienny limit strat przekroczony (-5% od $' + dailyBase.toFixed(0) + ')', 'err');
    } else if ((state.drawdownBlock || 0) > Date.now()) {
      addLog(state, 'Circuit breaker aktywny – brak nowych pozycji', 'warn');
    } else {
      for (const sig of sigs) {
        if ((state.positions || []).length >= cfg.maxPos) break;
        if (sig.buy) {
          await openTrade(sig, fg, btcDrop, cfg, state, env, nb, gbm, ql, ew);
        }
      }
    }

    // 6. Zapisz modele AI – walk-forward retraining
    const trades = state.trades || [];
    nb.trainFromTrades(trades);

    // Walk-forward: GBM retrenuje co 50 nowych tradów na oknie 200
    const lastRefit = state.lastGbmRefit || 0;
    const tradesSinceRefit = trades.filter(t => { const tsN = typeof t.ts === 'string' ? new Date(t.ts).getTime() : (t.ts||0); return tsN > lastRefit; }).length;
    if ((tradesSinceRefit >= 50 && trades.length >= 20) || (!gbm.trained && trades.length >= 20)) {
      gbm.trainFromTrades(trades.slice(0, 200));
      state.lastGbmRefit = Date.now();
      addLog(state, 'GBM walk-forward refit: ' + Math.min(trades.length,200) + ' tradów, OOS=' + gbm.accuracyOOS + '%', 'ok');
    }

    // Ensemble rebalancing: co 20 tradów aktualizuj wagi na bazie accuracy
    if (trades.length >= 20 && trades.length % 20 === 0) {
      const ewUpd = rebalanceEnsemble(ew, nb, gbm, trades.slice(0, 20));
      if (ewUpd) {
        Object.assign(ew, ewUpd);
        addLog(state, 'Ensemble rebalanced: nb=' + ew.nb.toFixed(2) + ' gbm=' + ew.gbm.toFixed(2), 'ok');
      }
    }

    state.nb  = nb.save();
    state.gbm = gbm.save();
    state.ql  = ql.save();
    state.ensembleW = ew;
    state.pairParams = pairParams;
    state.adaptiveMinScore = computeAdaptiveMinScore(trades, cfg.minScore);

    // Pobierz realne saldo z MEXC i zapisz do cache. WAZNE: kazdy blad jest
    // teraz logowany widocznie - wczesniej byl calkowicie cichy (pusty catch),
    // wiec nieudane pobranie salda (limit API, chwilowa niedostepnosc MEXC,
    // blad podpisu/czasu) moglo powtarzac sie cyklicznie bez zadnego sladu,
    // a dashboard mimo to wygladal normalnie - saldo po prostu nie bylo
    // aktualizowane, bez ostrzezenia.
    if (cfg.mode === 'mexc' && cfg.mexcApiKey && cfg.mexcSecret) {
      try {
        state.liveBalance = await mexcGetBalance(cfg);
        state.liveBalanceErr = null;
      } catch(e) {
        state.liveBalanceErr = e.message;
        addLog(state, 'BŁĄD pobierania salda MEXC: ' + e.message + ' — wyświetlane saldo może być nieaktualne', 'err');
      }
    }

    // Ceny na koniec skanu: aktualne ceny z MEXC dla sygnalow i pozycji (tylko wyswietlanie)
    try { await enrichStateLivePrices(state); } catch(ePx) {}

    state.lastCycle = Date.now();
    state.nextCycle  = Date.now() + 10 * 60 * 1000;
    addLog(state, 'Skan #' + state.iter + ' OK | poz: ' + (state.positions||[]).length + '/' + cfg.maxPos + ' | F&G:' + fg.val, 'ok');

  } catch(e) {
    addLog(state, 'BŁĄD CYKLU: ' + e.message, 'err');
  }
  } catch(e2) {
    // Wyjatek gdziekolwiek POZA glowna logika skanu (reset dzienny, circuit
    // breaker, ladowanie modeli AI) - wczesniej taki blad zostawialby blokade
    // zaciecionym bez zadnego wpisu w logu. Teraz jest zawsze zalogowany.
    addLog(state, 'BŁĄD CYKLU (poza glowna petla): ' + e2.message, 'err');
  } finally {
    // GWARANCJA: blokada zawsze zostaje zwolniona, niezaleznie od tego co
    // wyzej rzucilo wyjatek. To jest siatka bezpieczenstwa uzupelniajaca
    // samoczynne wygasanie po 8 min - teraz nie trzeba nawet czekac.
    state.cycleRunning = false;
    try {
      await env.SWINGAI_KV.put('state', JSON.stringify(state));
    } catch(e3) { /* jesli nawet to sie nie uda, 8-min stale-lock i tak zadziala */ }
  }
}

// ─────────────────────────────────────────────────────────────────────
// ANALIZA TECHNICZNA – MULTI-TF
// ─────────────────────────────────────────────────────────────────────
// VWAP z ostatnich 50 świec 4H
function calcVWAP(highs, lows, closes, volumes) {
  const n = Math.min(50, highs.length);
  let tpVol = 0, vol = 0;
  for (let i = highs.length - n; i < highs.length; i++) {
    const tp = (highs[i] + lows[i] + closes[i]) / 3;
    tpVol += tp * volumes[i];
    vol   += volumes[i];
  }
  return vol > 0 ? tpVol / vol : closes.at(-1);
}

// Wykryj lokalne pivoty S/R z ostatnich 50 świec Daily
function calcSRLevels(highs, lows, price) {
  const n = Math.min(50, highs.length);
  const start = highs.length - n;
  const pivotHighs = [], pivotLows = [];
  for (let i = start + 2; i < highs.length - 2; i++) {
    if (highs[i] > highs[i-1] && highs[i] > highs[i-2] && highs[i] > highs[i+1] && highs[i] > highs[i+2])
      pivotHighs.push(highs[i]);
    if (lows[i] < lows[i-1] && lows[i] < lows[i-2] && lows[i] < lows[i+1] && lows[i] < lows[i+2])
      pivotLows.push(lows[i]);
  }
  // Posortuj i wybierz 3 najblizsze powyzej i 2 ponizej
  const above = pivotHighs.filter(v => v > price).sort((a,b) => a-b).slice(0,3);
  const below = pivotLows.filter(v => v < price).sort((a,b) => b-a).slice(0,2);
  return { above, below, all: [...above, ...below] };
}

// Wykryj rezim rynkowy
function detectRegime(closes, atrD, ema50, ema200) {
  const price = closes.at(-1);
  const atrPct = atrD / price;
  if (atrPct > 0.035) return 'volatile';
  if (Math.abs(ema50/ema200 - 1) < 0.005 && atrPct < 0.02) return 'sideways';
  if (price > ema50 && ema50 > ema200) return 'bull_trend';
  if (price < ema50 && ema50 < ema200) return 'bear_trend';
  return 'neutral';
}

// Sharpe, Sortino, Max Drawdown
function calcStats(trades) {
  if (!trades || trades.length < 5) return { sharpe:0, sortino:0, maxDD:0, winRate:0 };
  const rets = trades.map(t => t.pnlPct / 100);
  const avg = rets.reduce((a,b) => a+b, 0) / rets.length;
  const std = Math.sqrt(rets.reduce((a,b) => a + (b-avg)**2, 0) / rets.length);
  const sharpe = std > 0 ? +(avg / std * Math.sqrt(252)).toFixed(2) : 0;
  const downRets = rets.filter(r => r < 0);
  const downAvg  = downRets.length > 0 ? downRets.reduce((a,b) => a+b, 0) / downRets.length : 0;
  const downStd  = downRets.length > 0 ? Math.sqrt(downRets.reduce((a,b) => a + (b-downAvg)**2, 0) / downRets.length) : 0;
  const sortino = downStd > 0 ? +(avg / downStd * Math.sqrt(252)).toFixed(2) : 0;
  let peak = 1, equity = 1, maxDD = 0;
  for (const r of rets) { equity *= (1 + r); if (equity > peak) peak = equity; const dd = (peak - equity)/peak; if (dd > maxDD) maxDD = dd; }
  const winRate = +(rets.filter(r => r > 0).length / rets.length * 100).toFixed(1);
  return { sharpe, sortino, maxDD: +(maxDD * 100).toFixed(1), winRate };
}

async function analyzeSwing(sym, cfg, state, nb, gbm, ql, ew, pairParams, adaptiveMinScore, accountTotal) {
  // Pobierz timeframe'y sekwencyjnie – Kraken rate limit
  const kd      = await getKlines(sym, 'D',   200);
  await sleep(1000); // Zwiększono z 400ms na 1000ms
  const k4h     = await getKlines(sym, '240', 100);
  await sleep(1000); // Zwiększono z 400ms na 1000ms
  const k1h     = await getKlines(sym, '60',  50);
  await sleep(1000); // Zwiększono z 400ms na 1000ms
  const obiData = await getOrderbook(sym);

  const pk = k => ({
    c: k.map(x => +x[4]),
    h: k.map(x => +x[2]),
    l: k.map(x => +x[3]),
    o: k.map(x => +x[1]),
    v: k.map(x => +x[5])
  });
  const d = pk(kd), h4 = pk(k4h), h1 = pk(k1h);
  const price = d.c.at(-1);

  // ── Wskazniki Daily
  const rsiD   = rsi(d.c, 14);
  const macdD  = macdFull(d.c);
  const bbD    = bband(d.c, 20);
  const ema50  = emaLast(d.c, 50);
  const ema200 = emaLast(d.c, 200);
  const atrD   = atr(d.h, d.l, d.c, 14);
  // VWAP 4H
  const vwap4h = calcVWAP(h4.h, h4.l, h4.c, h4.v);
  // S/R levels
  const srLevels = calcSRLevels(d.h, d.l, price);
  // Market Regime
  const regime = detectRegime(d.c, atrD, ema50, ema200);

  // ── Wskazniki 4H
  const rsi4h  = rsi(h4.c, 14);
  const macd4h = macdFull(h4.c);

  // ── Wskazniki 1H
  const rsi1h  = rsi(h1.c, 14);
  const macd1h = macdFull(h1.c);
  // confirm1h wymagal RSI(1H) < 55 - warunek KUPOWANIA DOLKA. W trendzie
  // wzrostowym RSI(1H) niemal zawsze jest wyzsze, wiec bot dostawal -3 zamiast
  // +5 (8 pkt roznicy PRZECIW wejsciu) dokladnie wtedy, gdy trend byl zdrowy.
  const confirm1h    = macd1h.hist > 0 && rsi1h < 55;            // cofka na 1H
  const confirm1hMom = macd1h.hist > 0 && rsi1h >= 55 && rsi1h <= 72; // zdrowe momentum

  // ── RSI Divergence
  const rsiArrD  = rsiArray(d.c.slice(-40),  14);
  const rsiArr4h = rsiArray(h4.c.slice(-30), 14);
  const divD  = rsiDivergence(d.c.slice(-40),  rsiArrD,  38);
  const div4h = rsiDivergence(h4.c.slice(-30), rsiArr4h, 28);

  // ── Trend
  const trendD = price > ema200 ? (price > ema50 ? 2 : 1) : (price > ema50 ? 0 : -1);

  // ── Volume
  const _vSum20 = d.v.length >= 20 ? d.v.slice(-20).reduce((a,b)=>a+b,0) : 0;
  const volR  = (_vSum20 > 0) ? d.v.at(-1) / (_vSum20/20) : 1;
  const _v4Sum20 = h4.v.length >= 20 ? h4.v.slice(-20).reduce((a,b)=>a+b,0) : 0;
  const vol4R = (_v4Sum20 > 0) ? h4.v.at(-1) / (_v4Sum20/20) : 1;

  // ── Momentum
  const mom5  = d.c.length > 5  ? (price / d.c.at(-6)  - 1) * 100 : 0;
  const mom10 = d.c.length > 10 ? (price / d.c.at(-11) - 1) * 100 : 0;

  // Zdrowy trwajacy trend wzrostowy (uzywane nizej, aby wylaczyc kary
  // "wykupienia" ktore sa mysleniem powrotu do sredniej i sa wprost
  // sprzeczne z wejsciem w KONTYNUACJE trendu - patrz blok nizej).
  const healthyUptrend = trendD === 2 && rsiD >= 50 && rsiD < 70
                      && macdD.hist > 0 && price > vwap4h;

  // ── Scoring
  let score = 0;
  const why = [];

  if      (rsiD <= 25) { score += 30; why.push('RSI-D=' + rsiD.toFixed(0) + ' (extreme OS)'); }
  else if (rsiD <= 32) { score += 24; why.push('RSI-D oversold (' + rsiD.toFixed(0) + ')'); }
  else if (rsiD <= 40) { score += 16; why.push('RSI-D low (' + rsiD.toFixed(0) + ')'); }
  else if (rsiD <= 48) { score += 8; }
  else if (rsiD >= 70) { score -= 15; why.push('RSI-D wykupiony'); }

  if      (rsi4h <= 30) { score += 15; why.push('RSI-4H oversold'); }
  else if (rsi4h <= 40) { score += 10; why.push('RSI-4H low'); }
  else if (rsi4h <= 50) { score += 5; }
  else if (rsi4h >= 70) { score -= 10; why.push('RSI-4H wykupiony'); }

  if      (macdD.hist > 0 && macdD.line < 0) { score += 20; why.push('MACD cross up Daily'); }
  else if (macdD.hist > 0)                    { score += 12; why.push('MACD hist+ Daily'); }
  else if (macdD.hist > -atrD * 0.005)        { score += 4; }
  else                                         { score -= 5; }

  if      (bbD.pos < 0.08) { score += 18; why.push('Cena przy dolnej BB'); }
  else if (bbD.pos < 0.20) { score += 13; why.push('BB dolna strefa'); }
  else if (bbD.pos < 0.35) { score += 6; }
  else if (bbD.pos > 0.85 && !healthyUptrend) { score -= 10; why.push('BB górna – ryzyko'); }

  if      (trendD === 2)  { score += 12; why.push('Ponad EMA50+200 – bull'); }
  else if (trendD === 1)  { score += 8;  why.push('Ponad EMA200'); }
  else if (trendD === 0)  { score += 3; }
  else                    { score -= 20; why.push('Ponizej EMA200 – bessa'); }

  if      (mom5 > 0 && mom10 < 0)    { score += 8; why.push('Momentum odwrócenie'); }
  else if (mom5 < -5 && mom10 < -10) { score += 5; why.push('Oversold momentum'); }
  else if (mom5 > 8 && !healthyUptrend) { score -= 5; why.push('Zbyt szybki wzrost'); }

  if (volR > 1.8 || vol4R > 2.0) { score += 5; why.push('Vol spike x' + Math.max(volR,vol4R).toFixed(1)); }
  else if (volR < 0.4)            { score -= 8; why.push('Niski wolumen'); }

  if (macd4h.hist > 0 && macdD.hist > 0) { score += 5; why.push('MACD 4H+D zgodnosc'); }
  if      (confirm1h)    { score += 5; why.push('1H potwierdza (cofka)'); }
  else if (confirm1hMom) { score += 3; why.push('1H potwierdza (momentum)'); }
  else            { score -= 3; }

  // RSI Divergence
  if      (divD.bull && div4h.bull) { score += 20; why.push('RSI dywergencja bycza D+4H'); }
  else if (divD.bull)               { score += 14; why.push('RSI dywergencja bycza Daily'); }
  else if (div4h.bull)              { score += 8;  why.push('RSI dywergencja bycza 4H'); }
  if (divD.bear)  { score -= 12; why.push('RSI dywergen. niedzwiedzia Daily'); }
  if (div4h.bear) { score -= 7;  why.push('RSI dywergen. niedzwiedzia 4H'); }

  if (trendD === -1 && rsiD > 50) { score = Math.min(score, 15); why.push('BESSA: brak long'); }
  score = Math.max(0, Math.min(100, Math.round(score)));

  // VWAP scoring
  if (price > vwap4h) { score += 8;  why.push('Ponad VWAP'); }
  else                { score -= 5;  why.push('Ponizej VWAP'); }
  score = Math.max(0, Math.min(100, score));

  // ── KONTYNUACJA TRENDU ──────────────────────────────────────────────
  // Caly scoring powyzej to czysty powrot do sredniej: najwieksze premie ida
  // za wyprzedanie (RSI<=25 +30, BB<0.08 +18), a wzrost ceny jest KARANY
  // (RSI>=70 -15, BB>0.85 -10, mom5>8 -5). Efekt: im mocniej rynek rosnie, tym
  // NIZSZY score - bot nie mial zadnej sciezki, zeby wejsc w trwajacy trend
  // wzrostowy, tylko czekal na glebokie cofki. Przy miesiacu wzrostow oznaczalo
  // to zero transakcji. Ten blok daje drugie, kontrolowane wejscie: zdrowy trend
  // (nie skrajnie wykupiony), potwierdzony MACD i VWAP. (healthyUptrend liczony
  // wyzej, przed scoringiem, bo jest tez uzywany do wylaczenia kar za
  // "wykupienie"/"volatile" ktore inaczej anuluja ta premie).
  if (healthyUptrend) {
    // Nie na samej gornej wstędze BB = jest jeszcze przestrzen do TP, a nie
    // kupujemy dokladnie na szczycie wybicia.
    const roomToRun = bbD.pos < 0.75;
    score += roomToRun ? 20 : 16;
    why.push('Kontynuacja trendu wzrostowego' + (roomToRun ? ' (jest przestrzen do TP)' : ' (blisko gornej BB)'));
    score = Math.max(0, Math.min(100, score));
  }

  // S/R scoring
  const srSupport    = srLevels.below.find(s => Math.abs(price/s - 1) <= 0.015);
  const srResistance = srLevels.above.find(r => price > r * 0.985);
  if (srSupport)    { score += 12; why.push('S/R support'); }
  if (srResistance) { score -= 10; why.push('Pod oporem S/R'); }
  score = Math.max(0, Math.min(100, score));

  // Regime scoring
  let regimeMinScoreAdj = 0;
  if (regime === 'sideways')   { regimeMinScoreAdj = 8; }
  if (regime === 'bull_trend') { score += 5; why.push('Rezim: bull trend'); }
  if (regime === 'bear_trend') { score -= 15; why.push('Rezim: bear trend'); }
  // "volatile" = duzy ATR% - to samo w sobie NIE jest ryzykiem gdy towarzyszy
  // mu zdrowy, potwierdzony trend wzrostowy (szybki ruch w gore = wysoka
  // zmiennosc z definicji); kara ma sens tylko dla bezkierunkowej huśtawki.
  if (regime === 'volatile' && !healthyUptrend) { score -= 8;  why.push('Rezim: volatile'); }
  score = Math.max(0, Math.min(100, score));

  // ── Candlestick Patterns
  const patResult = PATTERNS.detect(d.c, d.o, d.h, d.l);
  if (patResult.bullish > 0) {
    const volOk = volR >= 1.3;
    const eff   = volOk ? patResult.bullish : Math.floor(patResult.bullish * 0.5);
    score = Math.min(100, score + Math.min(15, eff * 6));
    patResult.patterns.filter(p=>p.type==='bullish').forEach(p=>why.push(p.name + (volOk?'':' (slaby vol)')));
  }
  if (patResult.bearish > 0) {
    score = Math.max(0, score - Math.min(12, patResult.bearish * 5));
    patResult.patterns.filter(p=>p.type==='bearish').forEach(p=>why.push('⚠  ' + p.name));
  }
  score = Math.max(0, Math.min(100, Math.round(score)));

  // ── OBI (Order Book Imbalance)
  const obiScore = calcOBI(obiData);
  if (obiScore > 0) { score = Math.min(100, score + obiScore); why.push('OBI bycze'); }
  if (obiScore < 0) { score = Math.max(0,   score + obiScore); why.push('OBI niedzwiedzie'); }

  // ── ML Predictions
  const nbFeatures  = nb.discretize({ rsiD, macdHist: macdD.hist, bbPos: bbD.pos, trendD, mom5, confirm1h });
  const bodyRatio  = Math.abs(d.c.at(-1) - d.o.at(-1)) / (d.h.at(-1) - d.l.at(-1) + 0.001);
  const atrPctFeat = Math.min(1, atrD / price / 0.1);
  const emaSlopeD  = Math.max(-1, Math.min(1, (ema50/ema200 - 1) * 10));
  const gbmFeatures = [rsiD/100, macdD.hist>0?1:0, bbD.pos, (trendD+1)/3, mom5/20, mom10/20, confirm1h?1:0, volR/3, obiData.ratio||0.5, bodyRatio, atrPctFeat, emaSlopeD];

  const nbPred  = nb.predict({ rsiD, macdHist: macdD.hist, bbPos: bbD.pos, trendD, mom5, confirm1h });
  const gbmProb = gbm.predict(gbmFeatures);

  const qlSig   = { rsiD, macdHist: macdD.hist, trendD, bbPos: bbD.pos, obiRatio: obiData.ratio || 0.5 };
  const qlSugg  = ql.suggests(qlSig);
  let qlBonus = 0;
  if (qlSugg) {
    if (qlSugg.action === 'BUY'  && qlSugg.confidence > 0.05) { qlBonus =  8; why.push('QL: BUY'); }
    // HOLD jest neutralny – nie karamy za brak sygnalu
    score = Math.max(0, Math.min(100, score + qlBonus));
  }

  // ── Ensemble
  let finalProb = score / 100;
  let aiMethod  = 'Score';
  const obiNorm = ((obiData.ratio || 0.5) - 0.3) / 0.4;

  if (nb.trained && gbm.trained) {
    const wSum = (ew.score + ew.nb + ew.gbm + ew.obi + ew.ql) || 1;
    finalProb = Math.max(0, Math.min(1,
      (score/100 * ew.score + nbPred.prob * ew.nb + gbmProb * ew.gbm +
       Math.max(0, Math.min(1, obiNorm)) * ew.obi +
       (qlSugg && qlSugg.action==='BUY' ? 1 : 0) * ew.ql) / wSum));
    aiMethod = 'Ensemble(Score+NB+GBM+OBI+QL)';
    if (nbPred.label === 'SKIP' && gbmProb < 0.4) why.push('AI odradza wejscie');
  } else if (nb.trained) {
    const wSum = (ew.score + ew.nb + ew.obi) || 1;
    finalProb = (score/100 * ew.score + nbPred.prob * ew.nb + Math.max(0,Math.min(1,obiNorm)) * ew.obi) / wSum;
    aiMethod  = 'Score+NB+OBI';
  }

     // ── Per-pair threshold
  const pp       = pairParams[sym] || PAIR_PARAMS_DEFAULT[sym] || null;
  let minScore = (pp ? pp.minScore : adaptiveMinScore) + regimeMinScoreAdj;
  
  // Dla małych kont obniż próg, aby bot w ogóle handlował
  if (accountTotal < 100) {
    minScore = Math.max(45, minScore - 10); 
  }
  
  const buy = finalProb >= minScore / 100;

  return {
    sym, price,
    rsiD: +rsiD.toFixed(1), rsi4h: +rsi4h.toFixed(1), rsi1h: +rsi1h.toFixed(1), confirm1h,
    macdHist: macdD.hist, macdLine: macdD.line,
    bbPos: bbD.pos, trendD, ema50, ema200, atrD,
    score, finalProb: +finalProb.toFixed(3), buy,
    nbPred, gbmProb: +gbmProb.toFixed(3), qlSugg, aiMethod,
    obiRatio: obiData.ratio || 0.5, obiScore,
    patterns: patResult.patterns,
    srLevels, vwap4h, regime,
    why, nbFeatures, gbmFeatures, qlSig,
    volR: +volR.toFixed(2), vol4R: +vol4R.toFixed(2),
    mom5: +mom5.toFixed(2), mom10: +mom10.toFixed(2)
  };
}

// ─────────────────────────────────────────────────────────────────────
// ZARZADZANIE POZYCJAMI
// ─────────────────────────────────────────────────────────────────────
// ZNANE OGRANICZENIE (swiadomie zaakceptowane, nie naprawiane): SL/TP/trailing sa
// sprawdzane tylko raz na cykl (cron co ~10 min), nie w czasie rzeczywistym. Przy
// duzym ruchu ceny miedzy cyklami realna strata/zysk moze przekroczyc zalozony
// poziom SL/TP, bo bot zobaczy cene dopiero na nastepnym skanie. Pelne rozwiazanie
// (WS + ciagly monitoring) wymagaloby Durable Objects (plan platny Cloudflare) -
// poza zakresem obecnej architektury (Cron Triggers, free tier).
async function checkPositions(cfg, state, env, ql) {
  const updated = [];
  for (const pos of (state.positions || [])) {
    try {
      const price = await getLastPrice(pos.sym);
      pos.cp = price;
      if (price > pos.highP) pos.highP = price;

      const pnlPct = (price - pos.entry) / pos.entry * 100;
      const trail  = pos.highP * (1 - pos.trailDist);
      let reason = null;

      // Timeout 7 dni
      // Po partial TP pos.sl = entry*(1+FEE*2) – break-even powyzej entry dla long.
      // Sprawdzamy bezposrednio cene vs pos.sl zamiast liczyc pnlPct threshold (ktory bylby dodatni i nigdy nie wyzwolilby SL).
      if (Date.now() - pos.entryTs > TIMEOUT_MS) reason = 'TIMEOUT 7d';
      else if (price >= (pos.tp > 0 ? pos.tp : pos.entry * (1 + cfg.tp))) reason = 'TAKE PROFIT';
      else if (price <= (pos.partialClosed ? pos.sl : (pos.sl > 0 ? pos.sl : pos.entry * (1 - cfg.sl)))) reason = 'STOP LOSS';
      else if (price <= trail && pnlPct > 1.5)     reason = 'TRAILING STOP';

            // Partial TP (50% pozycji przy polowie TP)
      const targetTpPct = pos.tp > 0 ? (pos.tp - pos.entry) / pos.entry * 100 : cfg.tp * 100;
       if (!reason && pnlPct >= targetTpPct * 0.5 && !pos.partialClosed) {
         const halfQty = pos.qty / 2;
         const halfSize = pos.size / 2;
         // Prowizja na czesciowym zamknieciu – identycznie jak w closePosition():
         // FEE liczony od wejscia (halfSize) i od wyjscia (halfSize + grossPnl).
         // Bez tego paperBalance byl zawyzany o pominieta prowizje na kazdym partial TP.
         const grossPnl = (price - pos.entry) * halfQty;
         const feeCost  = halfSize * FEE + (halfSize + grossPnl) * FEE;
         const halfPnl  = grossPnl - feeCost;
         let partialOk = true;
         if (cfg.mode === 'mexc' && cfg.mexcApiKey) {
           try {
             await mexcMarketSell(pos.sym, halfQty, cfg);
           } catch(e) {
             addLog(state, 'PARTIAL SELL FAILED ' + pos.sym + ': ' + e.message, 'err');
             partialOk = false;
           }
         }
         if (partialOk) {
           pos.qty = halfQty;
           pos.size = halfSize;
           pos.partialClosed = true;
           pos.sl = pos.entry * (1 + FEE * 2); // break-even po obu prowizjach
           if (cfg.mode === 'paper') {
             state.paperBalance = (state.paperBalance || 0) + halfSize + halfPnl;
           }
           // Partial TP wplywa na dzienny wynik tak samo jak pelne zamkniecie –
           // bez tego dailyLossOk (limit -5%/dzien) i circuit breaker nie widzialy
           // polowy kazdego zysku/straty zrealizowanej przez partial TP.
           state.dailyPnl = (state.dailyPnl || 0) + halfPnl;
           addLog(state, 'PARTIAL TP ' + pos.sym + ' +$' + halfPnl.toFixed(2) + ' (' + pnlPct.toFixed(1) + '%) – reszta jedzie dalej', 'ok');
         }
       }

      if (reason) {
        const closed = await closePosition(pos, price, reason, cfg, state, ql);
        if (closed === false) {
          // SELL FAILED – zachowaj pozycje
          updated.push(pos);
        }
      } else {
        updated.push(pos);
      }
    } catch(e) {
      addLog(state, 'checkPos ' + pos.sym + ': ' + e.message, 'err');
      updated.push(pos);
    }
    await sleep(150);
  }
  state.positions = updated;
}

async function openTrade(sig, fg, btcDrop, cfg, state, env, nb, gbm, ql, ew) {
  if ((state.positions||[]).some(p => p.sym === sig.sym)) return;
  if (((state.cooldown || {})[sig.sym] || 0) > Date.now()) {
    addLog(state, 'Cooldown ' + sig.sym, 'warn'); return;
  }
  if ((state.globalBlockUntil||0) > Date.now()) {
    addLog(state, 'Globalna blokada aktywna', 'warn'); return;
  }
  const pumpReason = isPumpDump(sig);
  if (pumpReason) { addLog(state, 'Pump/dump guard (' + pumpReason + '): ' + sig.sym + ' – pomijam', 'warn'); return; }
  if (isVolumeAnomaly(sig)) { addLog(state, 'Vol anomaly: ' + sig.sym + ' vol=' + sig.volR.toFixed(2) + 'x – pomijam', 'warn'); return; }
  if (isDeadHour()) { addLog(state, 'Dead hour (01-05 UTC): ' + sig.sym + ' – pomijam', 'warn'); return; }

  // BTC Guard
  if (btcDrop && sig.sym !== 'XBTUSDT') {
    addLog(state, 'BTC Guard: pomijam ' + sig.sym, 'warn'); return;
  }

  // Correlation Guard
  if (corrBlocked(sig.sym, state)) return;

  // Fear & Greed penalty
  let adjSig = sig;
  if (fg.val < cfg.fgMin) {
    const newProb = Math.max(0, sig.finalProb - 0.10);
    adjSig = Object.assign({}, sig, { finalProb: newProb, score: Math.max(0, sig.score - 10) });
    const pp = (state.pairParams||{})[sig.sym] || PAIR_PARAMS_DEFAULT[sig.sym];
    const minSc = pp ? pp.minScore : (state.adaptiveMinScore || cfg.minScore);
    if (adjSig.finalProb < minSc / 100) {
      addLog(state, 'F&G=' + fg.val + ' – po karze za slaby score pomijam ' + sig.sym, 'warn'); return;
    }
  }

  // W trybie MEXC nigdy nie licz rozmiaru pozycji od paperBalance (fikcyjne $1000) -
  // jesli saldo live jeszcze nie zostalo pobrane / jest niewiarygodne, bezpieczniej
  // pominac otwarcie pozycji w tym cyklu niz zlozyc realne zlecenie na kwote
  // wyliczona z nieprawdziwego salda. Kolejny cykl (za 10 min) sproboje pobrac
  // saldo ponownie.
  if (cfg.mode === 'mexc' && !(state.liveBalance > 0)) {
    addLog(state, 'Brak wiarygodnego salda MEXC – pomijam otwieranie pozycji dla ' + sig.sym, 'warn');
    return;
  }
  const paperBal = state.paperBalance > 0 ? state.paperBalance : (cfg.paperBalance || 1000);
  const total    = cfg.mode === 'mexc' ? state.liveBalance : paperBal;
  const micro    = isMicroAccount(total);

  // Micro account: max 1 pozycja naraz
  if (micro && (state.positions || []).length >= 1) {
    addLog(state, 'Micro konto – czekam na zamkniecie obecnej pozycji', 'warn'); return;
  }

  // Portfolio Heat check – tylko dla normalnych kont (>= 100$)
  if (!micro) {
    const totalRisk     = (state.positions || []).reduce((s, p) => {
      const slPct = p.partialClosed
        ? 0
        : (p.entry > 0 ? Math.abs((p.sl || 0) - p.entry) / p.entry : cfg.sl);
      return s + (p.size||0) * slPct;
    }, 0);
    const portfolioHeat = totalRisk / (total > 0 ? total : 1);
    if (portfolioHeat > 0.10) {
      addLog(state, 'Portfolio heat >10% – blokada (' + (portfolioHeat*100).toFixed(1) + '%)', 'warn');
      return;
    }
  }

  const posSize  = kellySize(cfg, state, total);
  const minSize  = micro ? 1 : 10;
  if (posSize < minSize) {
    addLog(state, 'Za mala pozycja (' + posSize.toFixed(2) + '$) – pomijam ' + sig.sym, 'warn'); return;
  }
  const levels = calcDynamicLevels(adjSig.price, adjSig.atrD, cfg);

  addLog(state,
    'BUY ' + adjSig.sym + ' @ ' + adjSig.price.toFixed(4) +
    ' | score=' + adjSig.score + ' finalProb=' + (adjSig.finalProb*100).toFixed(1) + '%' +
    ' | $' + posSize.toFixed(2) + ' TP=' + (levels.tp).toFixed(4) +
    ' SL=' + (levels.sl).toFixed(4) + ' R:R=' + levels.rr +
    ' | ' + adjSig.aiMethod + ' | ' + cfg.mode.toUpperCase(), 'ok');
  if (!Array.isArray(state.positions)) state.positions = [];

    if (cfg.mode === 'mexc' && cfg.mexcApiKey) {
    try {
      // mexcMarketBuy oczekuje KWOTY W DOLARACH (quoteOrderQty), nie ilosci
      // monety - poprzednia wersja przeliczala posSize/price na qty i wysylala
      // to jako dolary, co dawaloby np. quoteOrderQty=0.00019 zamiast $15, albo
      // przy tanszych monetach wielokrotnosc zamierzonej wielkosci pozycji.
      const res = await mexcMarketBuy(adjSig.sym, posSize, cfg);
      const execQty = res.qty || (posSize / adjSig.price);
      const execP = res.price || adjSig.price;
      const execSize = execQty * execP;
      const el    = calcDynamicLevels(execP, adjSig.atrD, cfg);
      state.positions.push(buildPosition(adjSig, execP, execQty, el, execSize, ql));
      // Ustaw dailyStartBalance przy pierwszej transakcji live w danym dniu
      if (!state.dailyStartBalance || state.dailyStartBalance <= 0) {
        try {
          const liveBal = await mexcGetBalance(cfg);
          state.dailyStartBalance = (typeof liveBal === 'number' && liveBal > 0) ? liveBal : execSize * (cfg.maxPos || 4);
        } catch(_) {
          state.dailyStartBalance = execSize * (cfg.maxPos || 4);
        }
      }
    } catch(e) {
      addLog(state, 'BUY FAILED ' + adjSig.sym + ': ' + e.message, 'err');
      return;
    }
  } else {
    const qty = posSize / adjSig.price;
    state.positions.push(buildPosition(adjSig, adjSig.price, qty, levels, posSize, ql));
    if (cfg.mode === 'paper') {
      state.paperBalance = Math.max(0, (state.paperBalance || paperBal) - posSize);
    }
    if (!state.dailyStartBalance || state.dailyStartBalance <= 0) {
      state.dailyStartBalance = paperBal;
    }
  }

  const _pairName = adjSig.sym.replace('XBT','BTC').replace('USDT','').replace('USDC','');
  const _modeLabel = cfg.mode === 'mexc' ? 'LIVE (MEXC)' : 'PAPER (symulacja)';
  await tgSend(cfg,
    '🟢 <b>SYGNAL KUPNA – ' + _pairName + '</b>\n\n' +
    '💰 Cena wejscia: <b>$' + adjSig.price.toFixed(4) + '</b>\n' +
    '💵 Rozmiar pozycji: <b>$' + posSize.toFixed(2) + '</b> (Kelly)\n' +
    '🎯 Take Profit: <b>$' + levels.tp.toFixed(4) + '</b>\n' +
    '🛑 Stop Loss: <b>$' + levels.sl.toFixed(4) + '</b>\n' +
    '⚖️ Zysk/Ryzyko: <b>' + levels.rr + '</b>\n\n' +
    '📊 Wynik AI: <b>' + adjSig.score + '/100</b> | Pewnosc: <b>' + (adjSig.finalProb*100).toFixed(1) + '%</b>\n' +
    '🤖 Metoda: ' + adjSig.aiMethod + '\n' +
    '📝 Powody: ' + adjSig.why.slice(0,4).join(', ') + '\n\n' +
    '🔧 Tryb: ' + _modeLabel);
}

function buildPosition(sig, price, qty, levels, size, ql) {
  return {
    sym: sig.sym, entry: price, qty, cp: price, highP: price,
    sl: levels.sl, tp: levels.tp, trailDist: levels.trail,
    entryTs: Date.now(), score: sig.score, finalProb: sig.finalProb,
    aiMethod: sig.aiMethod, nbFeatures: sig.nbFeatures, gbmFeatures: sig.gbmFeatures,
    qlSig: sig.qlSig, gbmProb: sig.gbmProb, nbLabel: sig.nbPred ? sig.nbPred.label : 'NEUTRAL',
    why: sig.why.join(', '), size, rr: levels.rr
  };
}

async function closePosition(pos, price, reason, cfg, state, ql) {
  const grossPnl = (price - pos.entry) * pos.qty;
  const feeCost  = pos.size * FEE + (pos.size + grossPnl) * FEE;
  const pnl      = grossPnl - feeCost;
  const pnlPct   = pnl / pos.size * 100;
  const durH   = ((Date.now() - pos.entryTs) / 3600000).toFixed(1);

  if (cfg.mode === 'mexc' && cfg.mexcApiKey) {
    try {
      await mexcMarketSell(pos.sym, pos.qty, cfg);
    } catch(e) {
      addLog(state, 'SELL FAILED ' + pos.sym + ': ' + e.message, 'err');
      // Zwroc false zeby checkPositions moglo zachowac pozycje w updated[]
      return false;
    }
  } else if (cfg.mode === 'paper') {
    state.paperBalance = (state.paperBalance || 0) + pos.size + pnl;
  }

  state.dailyPnl = (state.dailyPnl || 0) + pnl;
  if (pnl < 0) {
    state.consLoss = (state.consLoss || 0) + 1;
    if (!state.cooldown || typeof state.cooldown !== 'object') state.cooldown = {};
    state.cooldown[pos.sym] = Date.now() + 12 * 3600000;
    if (state.consLoss >= 4) {
      state.globalBlockUntil = Date.now() + 3 * 3600000;
      addLog(state, '4 straty z rzedu – blokada 3h', 'err');
    }
  } else {
    state.consLoss = 0;
  }

  // Q-Learning update – nagroda normalizowana do [-1, +1]
  if (pos.qlSig && ql) {
    const reward = Math.max(-1, Math.min(1, pnlPct / 10));
    ql.update(pos.qlSig, 'BUY', reward, null);
  }

  const trade = {
    sym: pos.sym, entry: pos.entry, exit: price, qty: pos.qty,
    pnl: +pnl.toFixed(4), pnlPct: +pnlPct.toFixed(2),
    durH, reason, score: pos.score, finalProb: pos.finalProb,
    aiMethod: pos.aiMethod, nbFeatures: pos.nbFeatures, gbmFeatures: pos.gbmFeatures,
    nbLabel: pos.nbLabel || 'NEUTRAL', ts: Date.now()
  };
  state.trades = [trade, ...(state.trades || [])].slice(0, 300);
  state.stats = calcStats(state.trades);

  const _closeIcon = pnl >= 0 ? '🟢' : '🔴';
  const _closeSym = pos.sym.replace('XBT','BTC').replace('USDT','').replace('USDC','');
  const _reasonPL = reason === 'TAKE PROFIT' ? 'REALIZACJA ZYSKU' :
    reason === 'STOP LOSS' ? 'STOP LOSS AKTYWOWANY' :
    reason === 'TRAILING STOP' ? 'STOP KROCZACY' :
    reason === 'TIMEOUT 7d' ? 'KONIEC CZASU (7 dni)' : reason;
  addLog(state,
    _closeIcon + ' ' + pos.sym + ' ' + reason +
    ' P/L: ' + (pnl>=0?'+':'') + '$' + pnl.toFixed(2) +
    ' (' + pnlPct.toFixed(2) + '%) | ' + durH + 'h | R:R=' + (pos.rr||'?'),
    pnl >= 0 ? 'ok' : 'err');

  await tgSend(cfg,
    _closeIcon + ' <b>' + _reasonPL + ' – ' + _closeSym + '</b>\n\n' +
    '💰 Wynik: <b>' + (pnl>=0?'+':'') + '$' + pnl.toFixed(2) + ' (' + pnlPct.toFixed(2) + '%)</b>\n' +
    '⏱️ Czas trwania: ' + durH + 'h\n' +
    '📊 Score wejscia: ' + pos.score + '/100\n' +
    '🔧 Tryb: ' + (cfg.mode === 'mexc' ? 'LIVE (MEXC)' : 'PAPER'));
}

// ─────────────────────────────────────────────────────────────────────
// GUARDS – FILTRY BEZPIECZENSTWA
// ─────────────────────────────────────────────────────────────────────
function isPumpDump(sig) {
  if (sig.vol4R > 4.0)  return 'vol4R=' + sig.vol4R.toFixed(1) + 'x';
  if (sig.mom5  > 15)   return 'mom5=' + sig.mom5.toFixed(1) + '%/5d';
  // Blokada "kupowania na gorce": jesli cena urosla juz >22% w ciagu ostatnich
  // 10 dni (mom10), traktujemy to jak rozciagniety ruch - nawet jesli mom5
  // (ostatnie 5 dni) jest umiarkowane, sygnal moze wypadac na koncu, nie na
  // starcie wielodniowego rajdu. Pozostale gwardy (RSI>=70, BB>0.85, itd.)
  // lapia tylko czesc takich przypadkow, bo strefa RSI 49-69 jest neutralna.
  if (sig.mom10 > 22)   return 'mom10=' + sig.mom10.toFixed(1) + '%/10d';
  return null;
}

function isVolumeAnomaly(sig) {
  if (sig.volR < 0.35) return true;
  if (sig.score >= 62 && sig.vol4R < 0.3) return true;
  return false;
}

function isDeadHour() {
  const h = new Date().getUTCHours();
  return h >= 1 && h < 5;
}

async function btcDropGuard() {
  try {
    const r = await fetchWithTimeout('https://api.kraken.com/0/public/Ticker?pair=XBTUSDT');
    const d = await r.json();
    if (d.error && d.error.length > 0) return false;
    const key = Object.keys(d.result || {})[0];
    if (!key) return false;
    const t = d.result[key];
    const open24h = +t.o;
    const last    = +t.c[0];
    if (!open24h) return false;
    return (last - open24h) / open24h * 100 < -5;
  } catch(e) { return false; }
}

function corrBlocked(sym, state) {
  let group = -1;
  for (let i = 0; i < CORR_GROUPS.length; i++) {
    if (CORR_GROUPS[i].indexOf(sym) !== -1) { group = i; break; }
  }
  if (group < 0) return false;
  const openInGroup = (state.positions || []).filter(p => {
    for (let i = 0; i < CORR_GROUPS.length; i++)
      if (CORR_GROUPS[i].indexOf(p.sym) !== -1 && i === group) return true;
    return false;
  }).length;
  return openInGroup >= 1;
}

// ─────────────────────────────────────────────────────────────────────
// RISK MANAGEMENT
// ─────────────────────────────────────────────────────────────────────
// Micro account mode: balance < 100 – 1 pozycja, 90% kapitalu, brak Kelly cap
function isMicroAccount(total) { return (isFinite(total) && total > 0 && total < 100); }

function kellySize(cfg, state, total) {
  const safeTotal = (isFinite(total) && total > 0) ? total : 100;

    // Micro account: inwestuj 90% salda (bufor 10% na oplaty/slippage/precyzje
    // ilosci), bez sztywnego limitu $8 - przy $20 salda dawalo to $8 (40%),
    // czyli i tak najwiecej 1 pozycja (patrz openTrade) prawie 2x mniejsza niz
    // moglaby byc. Bez Kelly cap, bo przy < 5 tradow kellySize nizej i tak by
    // to obcięło do (cfg.posSize||15), co dla mikro-konta jest bez sensu.
  if (isMicroAccount(safeTotal)) {
    const microSize = safeTotal * 0.90;
    return Math.max(5, Math.round(microSize * 100) / 100); // minimum $5 dla MEXC
  }

    // Auto-skalowanie: gdy saldo >= 500$ uzyj 3% kapitalu
  const autoScale = safeTotal >= 500;
  const fixedSize = autoScale
    ? Math.min(safeTotal * 0.03, safeTotal * 0.20)
    : (cfg.posSize || 15); // stala kwota $ (etykieta UI: "Rozmiar pozycji $"), nie procent salda

  const trades    = (state.trades || []).slice(0, 30);
  if (trades.length < 5) {
    return Math.min(fixedSize, Math.max(autoScale ? fixedSize : 10, safeTotal * (cfg.riskPct || 2) / 100));
  }
  const wins   = trades.filter(t => t.pnl > 0);
  const losses = trades.filter(t => t.pnl <= 0);
  const p    = wins.length / trades.length;
  const avgW = wins.length   ? wins.reduce((a,t)=>a+t.pnlPct,0)/wins.length/100   : cfg.tp;
  const avgL = losses.length ? Math.abs(losses.reduce((a,t)=>a+t.pnlPct,0)/losses.length)/100 : cfg.sl;
  const b    = avgW / (avgL > 0 ? avgL : cfg.sl || 0.04);
  if (!isFinite(b) || b <= 0) return Math.min(fixedSize, Math.max(autoScale ? fixedSize : 10, safeTotal * (cfg.riskPct||2)/100));
  let kelly = (b * p - (1 - p)) / b;
  if (kelly <= 0) return Math.min(fixedSize, Math.max(5, safeTotal * 0.02));
  kelly = Math.min(0.05, kelly * 0.5);
  const sz = Math.max(5, Math.round(safeTotal * kelly * 100) / 100);
  return Math.min(fixedSize, sz, safeTotal * 0.20);
}

function calcDynamicLevels(price, atrD, cfg) {
  const atrPct   = atrD / price;
  const tpOffset = Math.max(cfg.tp,   atrPct * 2.5);
  const slOffset = Math.max(cfg.sl,   atrPct * 1.5);
  const trail    = Math.max(cfg.trail, atrPct * 1.2);
  const tp    = price * (1 + tpOffset);
  const sl    = price * (1 - slOffset);
  const rr    = ((tp - price) / (price - sl)).toFixed(1);
  return { tp, sl, trail, rr, atrPct: (atrPct*100).toFixed(2) };
}

function computeAdaptiveMinScore(trades, baseMin) {
  if (!trades || trades.length < 10) return baseMin;
  const recent = trades.slice(0, 20);
  const winRate = recent.filter(t => t.pnl > 0).length / recent.length;
  if (winRate < 0.4) return Math.min(75, baseMin + 5);
  if (winRate > 0.65) return Math.max(50, baseMin - 3);
  return baseMin;
}

// ─────────────────────────────────────────────────────────────────────
// FORMACJE SWIECOWE
// ─────────────────────────────────────────────────────────────────────
const PATTERNS = {
  detect(closes, opens, highs, lows) {
    const n = closes.length;
    if (n < 5) return { patterns:[], score:0, bullish:0, bearish:0 };
    const o=opens, h=highs, l=lows, c=closes;
    const i = n - 1;
    const patterns = [];

    const body  = j => Math.abs(c[j]-o[j]);
    const range = j => h[j]-l[j];
    const isUp  = j => c[j] > o[j];
    const isDown = j => c[j] < o[j];
    const atrVal = (range(i)+range(i-1)+range(i-2))/3 || 1;

    // HAMMER
    const lowerSh = isUp(i) ? o[i]-l[i] : c[i]-l[i];
    const upperSh = isUp(i) ? h[i]-c[i] : h[i]-o[i];
    if (body(i) < atrVal*0.3 && lowerSh > body(i)*2 && upperSh < body(i)*0.5 && isDown(i-1)) {
      patterns.push({ name:'Hammer', type:'bullish', strength:75, desc:'Silne odrzucenie w dol' });
    }
    // BULLISH ENGULFING
    if (isDown(i-1) && isUp(i) && o[i]<c[i-1] && c[i]>o[i-1] && body(i)>body(i-1)*1.1) {
      patterns.push({ name:'Bullish Engulfing', type:'bullish', strength:82, desc:'Popyt przytloczyl podaz' });
    }
    // MORNING STAR
    if (n>=3 && isDown(i-2) && body(i-1)<atrVal*0.25 && isUp(i) && c[i]>(o[i-2]+c[i-2])/2) {
      patterns.push({ name:'Morning Star', type:'bullish', strength:85, desc:'Odwrocenie trendu spadkowego' });
    }
    // DOJI
    if (body(i) < atrVal*0.1 && range(i) > atrVal*0.3) {
      const t = (isDown(i-1)||isDown(i-2)) ? 'bullish' : 'neutral';
      patterns.push({ name:'Doji', type:t, strength:55, desc:'Rynek niezdecydowany' });
    }
    // PIERCING LINE
    if (isDown(i-1) && isUp(i) && o[i]<l[i-1] && c[i]>(o[i-1]+c[i-1])/2 && c[i]<o[i-1]) {
      patterns.push({ name:'Piercing Line', type:'bullish', strength:70, desc:'Kupujacy weszli po bessie' });
    }
    // THREE WHITE SOLDIERS
    if (n>=3 && isUp(i) && isUp(i-1) && isUp(i-2) && c[i]>c[i-1] && c[i-1]>c[i-2] && body(i)>atrVal*0.4 && body(i-1)>atrVal*0.4) {
      patterns.push({ name:'Three White Soldiers', type:'bullish', strength:80, desc:'Silny trend wzrostowy' });
    }
    // SHOOTING STAR
    const upperSh2 = isUp(i) ? h[i]-c[i] : h[i]-o[i];
    const lowerSh2 = isUp(i) ? o[i]-l[i] : c[i]-l[i];
    if (body(i)<atrVal*0.3 && upperSh2>body(i)*2 && lowerSh2<body(i)*0.5 && isUp(i-1)) {
      patterns.push({ name:'Shooting Star', type:'bearish', strength:72, desc:'Ostrzezenie przed korekta' });
    }
    // BEARISH ENGULFING
    if (isUp(i-1) && isDown(i) && o[i]>c[i-1] && c[i]<o[i-1] && body(i)>body(i-1)*1.1) {
      patterns.push({ name:'Bearish Engulfing', type:'bearish', strength:78, desc:'Podaz przejela kontrole' });
    }

    const bullish = patterns.filter(p=>p.type==='bullish').length;
    const bearish = patterns.filter(p=>p.type==='bearish').length;
    const score   = patterns.reduce((s,p)=>s+(p.type==='bullish'?p.strength:-p.strength),0);
    return { patterns, score, bullish, bearish };
  }
};

// ─────────────────────────────────────────────────────────────────────
// MODULY AI/ML
// ─────────────────────────────────────────────────────────────────────
function rebalanceEnsemble(ew, nb, gbm, recentTrades) {
  if (!recentTrades || recentTrades.length < 10) return null;
  const newEw = { score: ew.score, nb: ew.nb, gbm: ew.gbm, obi: ew.obi, ql: ew.ql };

  // NB accuracy: sprawdz czy zapisany nbLabel zgadza sie z wynikiem
  let nbCorrect = 0, nbTotal = 0;
  recentTrades.forEach(t => {
    if (!t.nbLabel) return;
    nbTotal++;
    if ((t.nbLabel === 'BUY' && t.pnl > 0) || (t.nbLabel !== 'BUY' && t.pnl <= 0)) nbCorrect++;
  });
  if (nbTotal >= 5) {
    const nbAcc = nbCorrect / nbTotal;
    newEw.nb = +Math.max(0.3, Math.min(1.5, nbAcc * 2)).toFixed(2);
  }

  // GBM OOS accuracy
  const gbmAcc = gbm.accuracyOOS > 0 ? gbm.accuracyOOS / 100 : 0.5;
  newEw.gbm = +Math.max(0.3, Math.min(1.5, gbmAcc * 2)).toFixed(2);

  newEw.score = 1.0;
  newEw.obi = 0.3;
  return newEw;
}

function makeNB(saved) {
  const nb = {
    model: null, trained: false, trainCount: 0,

    discretize(f) {
      return [
        f.rsiD<=30?0:f.rsiD<=45?1:f.rsiD<=60?2:3,
        f.macdHist>0.001?2:f.macdHist>-0.001?1:0,
        f.bbPos<0.2?0:f.bbPos<0.5?1:f.bbPos<0.8?2:3,
        f.trendD+1,
        f.mom5<-5?0:f.mom5<0?1:f.mom5<5?2:3,
        f.confirm1h?1:0
      ];
    },

    trainFromTrades(trades) {
      if (trades.length < 10) return false;
      const bins = [4,3,4,4,4,2];
      const nF   = 6;
      const counts = { 0:{}, 1:{} };
      const cc     = { 0:0, 1:0 };
      [0,1].forEach(cl => {
        for (let f=0;f<nF;f++) for (let b=0;b<bins[f];b++) counts[cl][f+'_'+b]=1;
      });
      trades.forEach(t => {
        if (!t.nbFeatures) return;
        const lbl = t.pnl > 0 ? 1 : 0;
        cc[lbl]++;
        t.nbFeatures.forEach((bin,f) => { counts[lbl][f+'_'+bin] = (counts[lbl][f+'_'+bin]||0)+1; });
      });
      const total = cc[0]+cc[1];
      if (total < 5) return false;
      this.model = { counts, cc, total, bins, nF };
      this.trained = true; this.trainCount = total;
      return true;
    },

    predict(features) {
      if (!this.trained || !this.model) return { prob:0.5, confidence:'low', label:'NEUTRAL' };
      const m = this.model;
      const bins = this.discretize(features);
      const lp = {};
      [0,1].forEach(cl => {
        let p = Math.log((m.cc[cl]+1)/(m.total+2));
        for (let f=0;f<m.nF;f++) {
          const k = f+'_'+bins[f];
          const cnt = m.counts[cl][k]||1;
          const tot = Object.keys(m.counts[cl]).filter(k2=>k2.startsWith(f+'_')).reduce((s,k2)=>s+(m.counts[cl][k2]||0),0);
          p += Math.log(cnt/Math.max(tot,1));
        }
        lp[cl] = p;
      });
      const mx = Math.max(lp[0],lp[1]);
      const e0=Math.exp(lp[0]-mx), e1=Math.exp(lp[1]-mx);
      const prob = e1/(e0+e1);
      const conf = prob>0.7||prob<0.3?'high':prob>0.6||prob<0.4?'medium':'low';
      return { prob:+prob.toFixed(3), confidence:conf, label:prob>0.55?'BUY':prob<0.45?'SKIP':'NEUTRAL' };
    },

    save() { return { model:this.model, trained:this.trained, trainCount:this.trainCount }; }
  };
  if (saved) { nb.model=saved.model; nb.trained=saved.trained; nb.trainCount=saved.trainCount||0; }
  return nb;
}

function predictFromTrees(trees, lr, x) {
  let F = 0.5;
  trees.forEach(t => { F += lr * (x[t.fi] <= t.th ? t.lVal : t.rVal); });
  return Math.max(0, Math.min(1, F));
}

function makeGBM(saved) {
  const gbm = {
    trees: [], lr: 0.1, trained: false, accuracy: 0, accuracyOOS: 0,

    buildStump(X, residuals) {
      const nF = X[0].length;
      let bestGain=-Infinity, best=null;
      for (let fi=0;fi<nF;fi++) {
        const vals = X.map(x=>x[fi]).sort((a,b)=>a-b);
        for (let ti=1;ti<5;ti++) {
          const th = vals[Math.floor(ti*vals.length/5)];
          const left=[], right=[];
          X.forEach((x,i) => (x[fi]<=th?left:right).push(residuals[i]));
          if (!left.length||!right.length) continue;
          const lM=left.reduce((a,b)=>a+b,0)/left.length;
          const rM=right.reduce((a,b)=>a+b,0)/right.length;
          const gain=left.length*lM*lM+right.length*rM*rM;
          if (gain>bestGain) { bestGain=gain; best={fi,th,lVal:lM,rVal:rM}; }
        }
      }
      return best;
    },

    trainFromTrades(trades) {
      if (trades.length < 20) return false;
      // UWAGA: 'trades' jest w kolejnosci od najnowszej do najstarszej (state.trades
      // przechowuje najnowsza transakcje na indeksie 0). Dla poprawnej walidacji
      // walk-forward trzeba trenowac na STARSZYCH danych i testowac (OOS) na
      // NOWSZYCH - odwrotnie niz w kolejnosci przechowywania. Bez tego .reverse()
      // trening lapal najnowsze dane, a "OOS" test wypadal na najstarszych - czyli
      // odwrotnosc poprawnego walk-forward (sprawdzalo czy model wytrenowany na
      // niedawnych warunkach rynkowych tlumaczy STARE dane, a nie czy generalizuje
      // na NOWE, niewidziane wczesniej dane - co jest realnym celem OOS accuracy).
      const X=[], y=[];
      trades.forEach(t => { if (t.gbmFeatures&&t.gbmFeatures.length===12) { X.push(t.gbmFeatures); y.push(t.pnl>0?1:0); } });
      if (X.length < 20) return false;
      X.reverse(); y.reverse(); // teraz: index 0 = najstarsza, ostatni = najnowsza
      const si = Math.floor(X.length*0.7);
      const Xt=X.slice(0,si), yt=y.slice(0,si);
      this.trees=[];
      let F = new Array(Xt.length).fill(0.5);
      for (let t=0;t<20;t++) {
        const res = yt.map((yi,i)=>yi-F[i]);
        const tree = this.buildStump(Xt, res);
        if (!tree) break;
        this.trees.push(tree);
        F = F.map((fi,i)=>fi+this.lr*(Xt[i][tree.fi]<=tree.th?tree.lVal:tree.rVal));
      }
      const ok = F.filter((f,i)=>(f>0.5?1:0)===yt[i]).length;
      this.accuracy = +(ok/Xt.length*100).toFixed(1);
      // Walk-forward OOS accuracy
      let oosOk = 0;
      for (let i = si; i < X.length; i++) {
        const pred = predictFromTrees(this.trees, this.lr, X[i]);
        if ((pred > 0.5 ? 1 : 0) === y[i]) oosOk++;
      }
      this.accuracyOOS = X.length > si ? +(oosOk / (X.length - si) * 100).toFixed(1) : 0;
      this.trained = true;
      return true;
    },

    predict(x) {
      if (!this.trained||!this.trees.length) return 0.5;
      let F=0.5;
      this.trees.forEach(t => { F+=this.lr*(x[t.fi]<=t.th?t.lVal:t.rVal); });
      return Math.max(0,Math.min(1,F));
    },

    save() { return { trees:this.trees, trained:this.trained, accuracy:this.accuracy, accuracyOOS:this.accuracyOOS||0 }; }
  };
  if (saved) { gbm.trees=saved.trees||[]; gbm.trained=saved.trained||false; gbm.accuracy=saved.accuracy||0; gbm.accuracyOOS=saved.accuracyOOS||0; }
  return gbm;
}

function makeQL(saved) {
  const ql = {
    Q: {}, alpha:0.15, gamma:0.90, epsilon:0.10, trained:false, updates:0,

    stateKey(sig) {
      const r = sig.rsiD<=30?0:sig.rsiD<=45?1:sig.rsiD<=60?2:3;
      const m = sig.macdHist>0?1:0;
      const t = sig.trendD+1;
      const o = sig.obiRatio ? (sig.obiRatio>=0.58?2:sig.obiRatio<=0.42?0:1) : 1;
      const b = sig.bbPos<0.25?0:sig.bbPos<0.5?1:2;
      return r+'_'+m+'_'+t+'_'+o+'_'+b;
    },

    initState(k) { if (!this.Q[k]) this.Q[k]={BUY:0,HOLD:0}; },

    update(sig, action, reward, nextSig) {
      if (!sig) return;
      const k = this.stateKey(sig);
      this.initState(k);
      const old = this.Q[k][action];
      let maxN;
      if (nextSig) {
        const nk=this.stateKey(nextSig); this.initState(nk);
        maxN=Math.max(this.Q[nk].BUY,this.Q[nk].HOLD);
      } else {
        maxN=Math.max(this.Q[k].BUY,this.Q[k].HOLD);
      }
      this.Q[k][action]=old+this.alpha*(reward+this.gamma*maxN-old);
      this.updates++;
      this.trained=this.updates>=10;
      this.epsilon=Math.max(0.10,0.30-this.updates*0.001);
    },

    suggests(sig) {
      if (!this.trained) return null;
      const k=this.stateKey(sig); this.initState(k);
      const diff=this.Q[k].BUY-this.Q[k].HOLD;
      return { action:diff>0?'BUY':'HOLD', confidence:Math.abs(diff), qBuy:+this.Q[k].BUY.toFixed(4), qHold:+this.Q[k].HOLD.toFixed(4) };
    },

    save() { return { Q:this.Q, updates:this.updates, epsilon:this.epsilon }; }
  };
  if (saved) { ql.Q=saved.Q||{}; ql.updates=saved.updates||0; ql.epsilon=saved.epsilon||0.10; ql.trained=ql.updates>=10; }
  return ql;
}

// ─────────────────────────────────────────────────────────────────────
// WSKAZNIKI TECHNICZNE
// ─────────────────────────────────────────────────────────────────────
function emaArr(arr, p) {
  if (!arr||!arr.length) return [0];
  const k=2/(p+1);
  if (arr.length<p) { const sma=arr.reduce((a,b)=>a+b,0)/arr.length; return arr.map(()=>sma); }
  let prev=arr.slice(0,p).reduce((a,b)=>a+b,0)/p;
  const o=new Array(p).fill(prev);
  for (let i=p;i<arr.length;i++) { prev=arr[i]*k+prev*(1-k); o.push(prev); }
  return o;
}
function emaLast(arr, p) { const a=emaArr(arr,p); return a.length?a.at(-1):0; }

function rsi(c, p=14) {
  if (c.length<p+1) return 50;
  let avgG=0,avgL=0;
  for (let i=1;i<=p;i++) { const d=c[i]-c[i-1]; if(d>0)avgG+=d; else avgL-=d; }
  avgG/=p; avgL/=p;
  for (let i=p+1;i<c.length;i++) {
    const d=c[i]-c[i-1];
    if(d>0){avgG=(avgG*(p-1)+d)/p;avgL=avgL*(p-1)/p;}
    else{avgG=avgG*(p-1)/p;avgL=(avgL*(p-1)-d)/p;}
  }
  if (avgL===0) return avgG>0?100:50;
  const ratio=avgG/avgL;
  if (!isFinite(ratio)) return 50;
  return 100-100/(1+ratio);
}

function rsiArray(closes, period=14) {
  const n=closes.length, result=new Array(n).fill(50);
  if (n<period+1) return result;
  let avgG=0,avgL=0;
  for (let i=1;i<=period;i++){const d=closes[i]-closes[i-1];if(d>0)avgG+=d;else avgL-=d;}
  avgG/=period; avgL/=period;
  const rv=avgL===0?(avgG>0?100:50):100-100/(1+avgG/avgL);
  result[period]=isFinite(rv)?rv:50;
  for (let j=period+1;j<n;j++){
    const dj=closes[j]-closes[j-1];
    if(dj>0){avgG=(avgG*(period-1)+dj)/period;avgL=avgL*(period-1)/period;}
    else{avgG=avgG*(period-1)/period;avgL=(avgL*(period-1)-dj)/period;}
    const rv2=avgL===0?(avgG>0?100:50):100-100/(1+avgG/avgL);
    result[j]=isFinite(rv2)?rv2:50;
  }
  return result;
}

function rsiDivergence(prices, rsiArr, lookback=20) {
  const n = prices.length;
  if (n < lookback) return { bull: false, bear: false };
  const pS = prices.slice(-lookback), rS = rsiArr.slice(-lookback);
  const len = pS.length;

  // Znajdz dwa lokalne minima ceny w oknie (bycza dywergencja)
  // i dwa lokalne maksima ceny (niedzwiedzia dywergencja)
  const localMins = [], localMaxs = [];
  for (let i = 1; i < len - 1; i++) {
    if (pS[i] < pS[i-1] && pS[i] < pS[i+1]) localMins.push(i);
    if (pS[i] > pS[i-1] && pS[i] > pS[i+1]) localMaxs.push(i);
  }

  let bull = false, bear = false;

  // Bycza: drugie minimum ceny NIZSZE niz pierwsze, ale RSI przy drugim WYZSZE
  if (localMins.length >= 2) {
    const i1 = localMins[localMins.length - 2];
    const i2 = localMins[localMins.length - 1];
    if (pS[i2] < pS[i1] * 0.999 && rS[i2] > rS[i1] + 3) bull = true;
  }

  // Niedzwiedzia: drugie maksimum ceny WYZSZE niz pierwsze, ale RSI przy drugim NIZSZE
  if (localMaxs.length >= 2) {
    const i1 = localMaxs[localMaxs.length - 2];
    const i2 = localMaxs[localMaxs.length - 1];
    if (pS[i2] > pS[i1] * 1.001 && rS[i2] < rS[i1] - 3) bear = true;
  }

  return { bull, bear };
}

function macdFull(c) {
  if (c.length<35) return {line:0,signal:0,hist:0};
  const e12=emaArr(c,12), e26=emaArr(c,26);
  const ml=e12.map((v,i)=>i<26?0:v-e26[i]);
  const sl=emaArr(ml.slice(26),9);
  const n=ml.length-1, sn=sl.length-1;
  return {line:ml[n], signal:sn>=0?sl[sn]:0, hist:ml[n]-(sn>=0?sl[sn]:0)};
}

function bband(c, p=20) {
  if (!c||!c.length) return {upper:0,mid:0,lower:0,pos:0.5};
  if (c.length<p) {const v=c.at(-1)||0;return{upper:v*1.02,mid:v,lower:v*0.98,pos:0.5};}
  const sl=c.slice(-p), m=sl.reduce((a,b)=>a+b,0)/p;
  // Standardowa definicja Bollinger Bands uzywa odchylenia POPULACYJNEGO (dzielenie
  // przez p), nie probkowego (p-1, poprawka Bessela). Wczesniej uzywano p-1, co
  // systematycznie poszerzalo wstegi wzgledem podrecznikowej definicji Bollingera.
  const std=Math.sqrt(sl.reduce((a,b)=>a+(b-m)**2,0)/p);
  const up=m+2*std, lo=m-2*std;
  const pos=up===lo?0.5:Math.max(0,Math.min(1,(c.at(-1)-lo)/(up-lo)));
  return {upper:up,mid:m,lower:lo,pos,range:up-lo};
}

function atr(h, l, c, p=14) {
  if (h.length<p+1) return 0;
  const trs=[];
  for (let i=1;i<h.length;i++) trs.push(Math.max(h[i]-l[i],Math.abs(h[i]-c[i-1]),Math.abs(l[i]-c[i-1])));
  if (trs.length<p) return trs.reduce((a,b)=>a+b,0)/(trs.length||1);
  // Kanoniczna definicja ATR (Wilder) uzywa wygladzania analogicznego do RSI w tym
  // pliku, nie prostej sredniej kroczacej ostatnich p wartosci. Prosta SMA (jak
  // bylo wczesniej) daje inna (bardziej "skacząca") wartosc zmiennosci niz
  // standardowy ATR, a to bezposrednio wplywa na obliczane odleglosci TP/SL/trailing.
  let a = trs.slice(0,p).reduce((x,y)=>x+y,0)/p;
  for (let i=p;i<trs.length;i++) a = (a*(p-1)+trs[i])/p;
  return a;
}

// ─────────────────────────────────────────────────────────────────────
// MARKET DATA – KRAKEN (z retry + backoff na rate limit)
// ─────────────────────────────────────────────────────────────────────
function fetchWithTimeout(url, ms, opts) {
  ms = ms || 8000;
  const ctrl = new AbortController();
  const tid  = setTimeout(() => ctrl.abort(), ms);
  const fetchOpts = Object.assign({}, opts || {}, { signal: ctrl.signal });
  return fetch(url, fetchOpts).finally(() => clearTimeout(tid));
}

// Kraken zwraca blad "EGeneral:Too many requests" jako JSON 200 (nie HTTP 429),
// dlatego retry musi sprawdzac d.error, nie tylko r.ok. Bez tego kazdy rate-limit
// hit na BTC (najczesciej odpytywana para) po prostu wywalal cala analize tej
// pary z cyklu (catch w petli PAIRS logowal warning i szedl dalej) - bot regularnie
// "nie widzial" sygnalow na BTC. 3 próby z rosnacym opóźnieniem (500/1500/3000ms)
// dają Krakenowi czas na odblokowanie limitu zanim poddamy sie calkowicie.
async function fetchKrakenWithRetry(url, tries) {
  tries = tries || 3;
  const delays = [500, 1500, 3000];
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const r = await fetchWithTimeout(url, 8000);
      if (!r.ok) { lastErr = new Error('HTTP ' + r.status); }
      else {
        const d = await r.json();
        if (d.error && d.error.length > 0 && /too many requests/i.test(d.error[0])) {
          lastErr = new Error('Kraken: ' + d.error[0]);
        } else {
          return d;
        }
      }
    } catch(e) { lastErr = e; }
    if (attempt < tries - 1) await sleep(delays[attempt] || 3000);
  }
  throw lastErr || new Error('Kraken: nieznany blad');
}

async function getKlines(sym, interval, limit) {
  // Kraken public API – nie blokuje CF Workers
  // Interwaly: 1440=Daily, 240=4H, 60=1H, 30=30m, 15=15m (minuty)
  const ivMap = { 'D':'1440', '240':'240', '60':'60', '30':'30', '15':'15' };
  const iv = ivMap[interval] || '1440';
  const d = await fetchKrakenWithRetry(
    `https://api.kraken.com/0/public/OHLC?pair=${sym}&interval=${iv}&count=${limit}`
  );
  if (d.error && d.error.length > 0) throw new Error('getKlines Kraken: ' + d.error[0] + ' ' + sym);
  const key = Object.keys(d.result || {}).find(k => k !== 'last');
  if (!key) throw new Error('getKlines: brak danych ' + sym);
  const list = d.result[key];
  if (!Array.isArray(list) || list.length === 0) throw new Error('getKlines: pusta lista ' + sym);
  // Kraken: [time, open, high, low, close, vwap, volume, count]
  return list.map(k => [+k[0]*1000, +k[1], +k[2], +k[3], +k[4], +k[6]]);
}

async function getLastPrice(sym) {
  const d = await fetchKrakenWithRetry(`https://api.kraken.com/0/public/Ticker?pair=${sym}`);
  if (d.error && d.error.length > 0) throw new Error('getPrice Kraken: ' + d.error[0]);
  const key = Object.keys(d.result || {})[0];
  if (!key) throw new Error('getPrice: brak danych ' + sym);
  return +d.result[key].c[0];
}

// ─────────────────────────────────────────────────────────────────────
// ZYWE CENY (tylko do wyswietlania – silnik skanu/decyzji bez zmian)
// ─────────────────────────────────────────────────────────────────────
function binanceSym(sym) {
  return String(sym || '').replace(/^XBT/, 'BTC');
}

async function fetchLiveTickers(syms) {
  const list = (syms && syms.length) ? Array.from(new Set(syms)) : PAIRS.slice();
  const out = {};
  const now = Date.now();
  // 1) MEXC – gielda na ktorej bot handluje (to samo co widzisz w aplikacji MEXC)
  await Promise.all(list.map(async (sym) => {
    try {
      const r = await fetchWithTimeout(
        'https://api.mexc.com/api/v3/ticker/price?symbol=' + encodeURIComponent(mexcSymbol(sym)),
        5000
      );
      if (!r.ok) return;
      const d = await r.json();
      const px = +d.price;
      if (px > 0) out[sym] = { px: px, src: 'mexc', ts: now };
    } catch (e0) {}
  }));
  // 2) Kraken batch dla brakujacych
  const needKraken = list.filter(s => !out[s]);
  if (needKraken.length) try {
    const r = await fetchWithTimeout(
      'https://api.kraken.com/0/public/Ticker?pair=' + encodeURIComponent(needKraken.join(',')),
      7000,
      { headers: { 'User-Agent': 'SwingAI/1.1' } }
    );
    if (r.ok) {
      const d = await r.json();
      if (!d.error || !d.error.length) {
        const res = d.result || {};
        for (const sym of needKraken) {
          let row = res[sym];
          if (!row) {
            const base = sym.replace('USDT', '');
            const k = Object.keys(res).find(x => x === sym || x.indexOf(base) >= 0);
            row = k ? res[k] : null;
          }
          if (row && row.c && row.c[0]) {
            const px = +row.c[0];
            if (px > 0) out[sym] = { px: px, src: 'kraken', ts: now };
          }
        }
      }
    }
  } catch (e) {}
  const missing = list.filter(s => !out[s]);
  if (missing.length) {
    await Promise.all(missing.map(async (sym) => {
      try {
        const r = await fetchWithTimeout(
          'https://api.binance.com/api/v3/ticker/price?symbol=' + encodeURIComponent(binanceSym(sym)),
          5000,
          { headers: { 'User-Agent': 'SwingAI/1.1' } }
        );
        if (!r.ok) return;
        const d = await r.json();
        const px = +d.price;
        if (px > 0) out[sym] = { px: px, src: 'binance', ts: now };
      } catch (e2) {}
    }));
  }
  return out;
}

// Jak enrichStateLivePrices, ale z limitem czasu: gdy zrodla cen sa wolne, zwraca stan bez zmian
// (saldo i reszta odpowiedzi zawsze dochodza do dashboardu).
async function enrichWithTimeout(state, ms) {
  const orig = { ...state };
  try {
    return await Promise.race([
      enrichStateLivePrices({ ...state }),
      new Promise(res => setTimeout(() => res(orig), ms || 4000))
    ]);
  } catch (e) { return orig; }
}

// Zwraca stan z odswiezonymi cenami (sigs + pozycje). NIE zapisuje do KV.
async function enrichStateLivePrices(state) {
  try {
    const syms = new Set(PAIRS);
    (state.positions || []).forEach(p => { if (p && p.sym) syms.add(p.sym); });
    (state.lastSigs || []).forEach(s => { if (s && s.sym) syms.add(s.sym); });
    const tickers = await fetchLiveTickers(Array.from(syms));
    if (state.lastSigs && state.lastSigs.length) {
      state.lastSigs = state.lastSigs.map(s => {
        const tt = tickers[s.sym];
        return (tt && tt.px > 0) ? { ...s, price: tt.px, priceSrc: tt.src, priceTs: tt.ts } : s;
      });
    }
    if (state.positions && state.positions.length) {
      state.positions = state.positions.map(p => {
        const tt = tickers[p.sym];
        return (tt && tt.px > 0) ? { ...p, cp: tt.px, priceSrc: tt.src, priceTs: tt.ts } : p;
      });
    }
    state.livePrices = tickers;
    state.livePricesTs = Date.now();
  } catch (e) {
    state.livePricesError = String(e.message || e);
  }
  return state;
}

async function getOrderbook(sym) {
  try {
    const d = await fetchKrakenWithRetry(`https://api.kraken.com/0/public/Depth?pair=${sym}&count=10`, 2);
    if (d.error && d.error.length > 0) return { ratio: 0.5 };
    const key = Object.keys(d.result || {})[0];
    if (!key) return { ratio: 0.5 };
    const bids = d.result[key].bids.reduce((s, x) => s + +x[1], 0);
    const asks = d.result[key].asks.reduce((s, x) => s + +x[1], 0);
    const total = bids + asks;
    return { ratio: total > 0 ? bids / total : 0.5, bids, asks };
  } catch(e) { return { ratio: 0.5 }; }
}

function calcOBI(obiData) {
  const r = obiData.ratio || 0.5;
  if (r >= 0.65) return 4;
  if (r >= 0.58) return 2;
  if (r <= 0.35) return -4;
  if (r <= 0.42) return -2;
  return 0;
}

async function getFearGreed(state) {
  const cache = state.lastFG || { val: 50, label: 'Neutral', ts: 0 };
  if (Date.now() - (cache.ts || 0) < 3600000) return cache;
  try {
    const r = await fetchWithTimeout('https://api.alternative.me/fng/?limit=1', 5000);
    const d = await r.json();
    if (!d.data || !d.data[0]) return cache;
    const val = +d.data[0].value;
    if (!isFinite(val)) return cache;
    const fg = { val, label: d.data[0].value_classification || 'Neutral', ts: Date.now() };
    state.lastFG = fg;
    return fg;
  } catch(e) { return cache; }
}

// ─────────────────────────────────────────────────────────────────────
// MEXC TRADING
// ─────────────────────────────────────────────────────────────────────
async function mexcSign(params, cfg) {
  const ts = String(Date.now());
  const qs = params + '&timestamp=' + ts;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(cfg.mexcSecret),
    { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(qs));
  const sigHex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2,'0')).join('');
  return { qs: qs + '&signature=' + sigHex, apiKey: cfg.mexcApiKey };
}

// mexcSymbol: konwertuje symbol Kraken (XBTUSDT) na symbol MEXC spot (BTCUSDC)
function mexcSymbol(sym) { return sym.replace('_','').replace('XBT','BTC').replace('USDT','USDC'); }

// MEXC wymaga roznej precyzji ilosci dla kazdej pary
// sym moze byc XBTUSDT (Kraken) lub BTCUSDC (MEXC) – obslugujemy oba
function mexcQtyPrecision(sym) {
  // UWAGA: to jest tabela awaryjna (fallback) - uzywana TYLKO jesli zywe zapytanie
  // do MEXC exchangeInfo (mexcGetSymbolMeta) sie nie powiedzie. Sprawdzone realne
  // dane MEXC (dokumentacja) pokazuja np. BTC baseSizePrecision "0.000001" (6 miejsc),
  // podczas gdy ta tabela mowi 5 - hardkodowane zgadywanie moze byc niezgodne z
  // rzeczywistymi regulami gieldy per para i powodowac odrzucenie zlecenia SELL
  // (blad precyzji ilosci), co blokowaloby zamkniecie pozycji. Stad priorytet ma
  // zywe zapytanie, a to jest tylko siatka bezpieczenstwa gdyby ono zawiodlo.
  if (sym.includes('DOGE') || sym.includes('SHIB') || sym.includes('XRP') || sym.includes('ADA')) return 0;
  if (sym.includes('BTC') || sym.includes('XBT')) return 5;
  if (sym.includes('ETH'))  return 4;
  if (sym.includes('SOL') || sym.includes('AVAX') || sym.includes('LINK')) return 3;
  return 4;
}
function mexcFmtQty(sym, qty, prec) {
  const p = (prec != null) ? prec : mexcQtyPrecision(sym);
  return p === 0 ? Math.floor(qty).toString() : qty.toFixed(p);
}
// Pobiera prawdziwa precyzje ilosci (baseSizePrecision) i ceny (quotePrecision)
// dla danego symbolu MEXC z exchangeInfo, zamiast polegac wylacznie na zgadywaniu
// w mexcQtyPrecision. Jeden dodatkowy request TYLKO przy faktycznym kupnie/sprzedazy
// (nie w petli skanowania), wiec nie obciaza limitu 50 zapytan/cykl. Przy
// bledzie/timeoutcie wraca do fallbacku.
async function mexcGetSymbolMeta(msym, fallbackQtyPrec) {
  try {
    const r = await fetchWithTimeout('https://api.mexc.com/api/v3/exchangeInfo?symbol=' + msym, 6000);
    if (!r.ok) return { qtyPrec: fallbackQtyPrec, pricePrec: 4 };
    const d = await r.json();
    const info = d.symbols && d.symbols[0];
    const bsp = info && info.baseSizePrecision;
    let qtyPrec = fallbackQtyPrec;
    if (bsp) {
      const dot = String(bsp).indexOf('.');
      qtyPrec = dot === -1 ? 0 : (String(bsp).length - dot - 1);
    }
    const pricePrec = (info && info.quotePrecision != null) ? +info.quotePrecision : 4;
    return { qtyPrec, pricePrec };
  } catch(_) { /* fallback nizej */ }
  return { qtyPrec: fallbackQtyPrec, pricePrec: 4 };
}
// Zaokragla w dol (nigdy w gore) do danej precyzji - przy kupnie zapobiega
// wyslaniu ilosci, ktora przy danej cenie limitu przekroczylaby dostepne saldo.
function mexcFloorQty(qty, prec) {
  const f = Math.pow(10, prec);
  const v = Math.floor(qty * f) / f;
  return prec === 0 ? String(Math.floor(v)) : v.toFixed(prec);
}

async function mexcMarketBuy(sym, quoteQty, cfg) {
  const msym = mexcSymbol(sym);
  const meta = await mexcGetSymbolMeta(msym, mexcQtyPrecision(sym));
  // WAZNE: MEXC dopuszcza zlecenia typu MARKET na parach USDC TYLKO dla BTCUSDC -
  // wszystkie inne pary USDC (ETH/SOL/XRP/ADA/DOGE...) wspieraja wylacznie
  // LIMIT/LIMIT_MAKER (blad "current order type can not place order" przy MARKET).
  // Symulujemy zlecenie rynkowe zleceniem LIMIT+IOC z cena 1% nad rynkiem -
  // wypelnia sie natychmiast po dostepnej cenie albo anuluje sam siebie. Bufor 1%
  // (a nie 0,5%) zmniejsza ryzyko czesciowego niewypelnienia przy szybkim ruchu ceny,
  // a nadal jest daleki od limitu gieldy (filtr PERCENT_PRICE_BY_SIDE: 2-10%).
  const tr = await fetchWithTimeout('https://api.mexc.com/api/v3/ticker/price?symbol=' + msym, 6000).catch(() => null);
  const tickerPrice = tr && tr.ok ? +(await tr.json()).price : 0;
  if (!tickerPrice) throw new Error('MEXC buy: brak ceny tickera dla ' + msym);
  const limitPrice = +(tickerPrice * 1.01).toFixed(meta.pricePrec);
  const qty = mexcFloorQty(quoteQty / limitPrice, meta.qtyPrec);
  let d;
  try {
    const s = await mexcSign('symbol=' + msym + '&side=BUY&type=LIMIT&timeInForce=IOC&quantity=' + qty + '&price=' + limitPrice, cfg);
    const r = await fetchWithTimeout('https://api.mexc.com/api/v3/order?' + s.qs, 10000, { method:'POST', headers: { 'X-MEXC-APIKEY': s.apiKey, 'Content-Type': 'application/json' } });
    d = await r.json();
  } catch(e) {
    // Blad sieci/timeout PO wyslaniu zlecenia - MOGLO sie ono wykonac na gieldzie
    // mimo braku odpowiedzi. Sprawdz rzeczywisty stan konta zamiast zakladac porazke
    // (inaczej: pieniadze wydane, bot nie wie o pozycji, brak SL/TP na niej).
    const rec = await mexcReconcileBuy(msym, cfg).catch(() => null);
    if (rec) return rec;
    throw new Error('MEXC buy (blad sieci, brak potwierdzenia): ' + e.message);
  }
  if (!d.orderId) throw new Error('MEXC buy: ' + (d.msg || JSON.stringify(d)));
  // Odpytaj status zlecenia z krotkim retry (do 3x) - IOC rozstrzyga sie zwykle
  // natychmiast, ale przy slabej plynnosci moze wypelnic sie tylko czesciowo.
  let det = {};
  for (let attempt = 0; attempt < 3; attempt++) {
    await sleep(1000 * (attempt + 1));
    try {
      const s2 = await mexcSign('symbol=' + msym + '&orderId=' + d.orderId, cfg);
      det = await (await fetchWithTimeout('https://api.mexc.com/api/v3/order?' + s2.qs, 10000, { headers: { 'X-MEXC-APIKEY': s2.apiKey } })).json();
    } catch(_) { continue; }
    if (det.status && det.status !== 'NEW') break;
  }
  const execQty = det.executedQty ? +det.executedQty : 0;
  if (execQty <= 0) throw new Error('MEXC buy: zlecenie LIMIT+IOC nie zostalo wypelnione (za mala plynnosc lub cena poza dozwolonym zakresem)');
  const avgPrice = det.cummulativeQuoteQty ? (+det.cummulativeQuoteQty / execQty) : (det.avgPrice ? +det.avgPrice : limitPrice);
  return { price: avgPrice, qty: execQty };
}

// Po nieudanym (siec/timeout) zapytaniu BUY - sprawdza w historii zlecen MEXC, czy
// mimo bledu polaczenia zlecenie faktycznie sie wypelnilo w ostatnich 2 minutach.
// Zwraca {price, qty} jesli znajdzie takie zlecenie, inaczej null (realna porazka).
async function mexcReconcileBuy(msym, cfg) {
  const ts = String(Date.now());
  const qs = 'symbol=' + msym + '&limit=5&timestamp=' + ts;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(cfg.mexcSecret),
    { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(qs));
  const sigHex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2,'0')).join('');
  const r = await fetchWithTimeout('https://api.mexc.com/api/v3/allOrders?' + qs + '&signature=' + sigHex,
    10000, { headers: { 'X-MEXC-APIKEY': cfg.mexcApiKey } });
  const orders = await r.json();
  if (!Array.isArray(orders)) return null;
  const fresh = orders.find(o => o.side === 'BUY' && o.status === 'FILLED' && (Date.now() - (+o.updateTime || 0)) < 120000);
  if (!fresh) return null;
  const qty = +fresh.executedQty || 0;
  if (qty <= 0) return null;
  const avgPrice = (fresh.cummulativeQuoteQty && qty) ? (+fresh.cummulativeQuoteQty / qty) : (+fresh.price || 0);
  return { price: avgPrice, qty };
}

async function mexcMarketSell(sym, qty, cfg) {
  const msym = mexcSymbol(sym);
  const meta = await mexcGetSymbolMeta(msym, mexcQtyPrecision(sym));
  // Saldo assetu PRZED sprzedaza - pozwala poprawnie ocenic wynik takze przy sprzedazy
  // CZESCIOWEJ (partial TP). Wczesniej po udanej sprzedazy polowy pozycji pozostala
  // druga polowa byla traktowana jako "niewypelnione w pelni" (stillHeld >= qty*0.05),
  // wiec bot uznawal, ze sprzedaz sie nie udala, mimo ze na gieldzie sie wykonala.
  const heldBefore = await mexcAssetBalance(msym, cfg).catch(() => null);
  // Prowizja w assecie bazowym moze zmniejszyc saldo tuz ponizej zapisanej ilosci -
  // wtedy sprzedajemy faktycznie posiadana ilosc (zamiast dostac "insufficient balance").
  let sellQty = qty;
  if (heldBefore !== null && heldBefore < qty && heldBefore >= qty * 0.9) sellQty = heldBefore;
  // Sprzedaz zaokraglamy W DOL (toFixed zaokraglal w gore i mogl przekroczyc saldo).
  const qtyStr = mexcFloorQty(sellQty, meta.qtyPrec);
  const soldOk = (stillHeld) => {
    if (stillHeld === null) return null;
    if (heldBefore !== null) return (heldBefore - stillHeld) >= (+qtyStr) * 0.95;
    return stillHeld < qty * 0.05; // brak salda sprzed - stara regula (pelne zamkniecie)
  };
  let d;
  try {
    // Patrz komentarz w mexcMarketBuy: MEXC dopuszcza MARKET na parach USDC tylko
    // dla BTCUSDC, wiec symulujemy zlecenie rynkowe LIMIT+IOC (cena 1% pod rynkiem -
    // wazne przy SL na szybkim spadku, zeby zlecenie na pewno przebilo sie przez ksiazke).
    const tr = await fetchWithTimeout('https://api.mexc.com/api/v3/ticker/price?symbol=' + msym, 6000);
    const tickerPrice = +(await tr.json()).price;
    if (!tickerPrice) throw new Error('brak ceny tickera dla ' + msym);
    const limitPrice = +(tickerPrice * 0.99).toFixed(meta.pricePrec);
    const s = await mexcSign('symbol=' + msym + '&side=SELL&type=LIMIT&timeInForce=IOC&quantity=' + qtyStr + '&price=' + limitPrice, cfg);
    const r = await fetchWithTimeout('https://api.mexc.com/api/v3/order?' + s.qs, 10000, { method:'POST', headers: { 'X-MEXC-APIKEY': s.apiKey, 'Content-Type': 'application/json' } });
    d = await r.json();
  } catch(e) {
    // Blad sieci/timeout PO wyslaniu zlecenia - sprzedaz MOGLA sie wykonac mimo
    // braku odpowiedzi. Sprawdz rzeczywisty balans bazowego assetu - jesli spadl o
    // sprzedawana ilosc, sprzedaz faktycznie sie wykonala (inaczej kolejne cykle w
    // kolko probowalyby sprzedac cos, czego juz nie ma - "insufficient balance").
    const stillHeldE = await mexcAssetBalance(msym, cfg).catch(() => null);
    if (soldOk(stillHeldE) === true) return true;
    throw new Error('MEXC sell (blad sieci, brak potwierdzenia): ' + e.message);
  }
  if (!d.orderId) throw new Error('MEXC sell: ' + (d.msg || JSON.stringify(d)));
  // IOC moze wypelnic sie tylko czesciowo (za maly bufor ceny / plynnosc) - sprawdz
  // realny balans zamiast slepo wierzyc, ze zlecenie w pelni sie wykonalo.
  const stillHeld = await mexcAssetBalance(msym, cfg).catch(() => null);
  if (soldOk(stillHeld) === false) {
    throw new Error('MEXC sell: LIMIT+IOC nie wypelnione w pelni (pozostalo ~' + stillHeld + ' ' + msym.replace('USDC','').replace('USDT','') + ')');
  }
  return true;
}

// Zwraca aktualny wolny balans bazowego assetu danej pary MEXC (np. BTCUSDC -> BTC)
async function mexcAssetBalance(msym, cfg) {
  const asset = msym.replace('USDC','').replace('USDT','');
  const d = await mexcAccount(cfg);
  const bal = d.balances && d.balances.find(b => b.asset === asset);
  return bal ? +bal.free : null;
}

async function mexcAccount(cfg) {
  const ts = String(Date.now());
  const qs = 'timestamp=' + ts;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(cfg.mexcSecret),
    { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(qs));
  const sigHex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2,'0')).join('');
  const r = await fetchWithTimeout('https://api.mexc.com/api/v3/account?' + qs + '&signature=' + sigHex,
    10000, { headers: { 'X-MEXC-APIKEY': cfg.mexcApiKey } });
  const d = await r.json();
  if (!d.balances) throw new Error('MEXC balance: ' + JSON.stringify(d));
  return d;
}

async function mexcGetBalance(cfg) {
  const d = await mexcAccount(cfg);
  const usdc = d.balances.find(b => b.asset === 'USDC');
  return usdc ? +usdc.free : 0;
}

// Wykrywa pozycje otwarte na koncie MEXC (przez bota LUB recznie przez uzytkownika),
// ktore nie sa jeszcze w state.positions, i dopisuje je - bot zarzadza nimi dalej
// (SL/TP/trailing w checkPositions) niezaleznie od tego, kto je otworzyl. Ogranicza
// sie do uniwersum par tego bota (PAIR_PARAMS_DEFAULT: BTC/ETH/SOL/XRP/ADA), bo tylko
// dla nich ma dane rynkowe (Kraken) i mapowanie na symbol MEXC.
async function syncPositionsFromExchange(cfg, state) {
  if (cfg.mode !== 'mexc' || !cfg.mexcApiKey || !cfg.mexcSecret) return;
  let acct;
  try { acct = await mexcAccount(cfg); }
  catch(e) { addLog(state, 'Sync pozycji: nie udalo sie pobrac konta MEXC: ' + e.message, 'err'); return; }
  if (!Array.isArray(state.positions)) state.positions = [];
  // BUGFIX (dwukierunkowa synchronizacja): USUN pozycje, ktorych juz NIE MA na gieldzie
  // (zamkniete recznie albo poza botem). Wczesniej sync tylko DODAWAL - zamknieta
  // pozycja zostawala w state.positions i na dashboardzie na zawsze ("duch").
  state.positions = state.positions.filter(function(pos) {
    var msymR  = mexcSymbol(pos.sym);
    var assetR = msymR.replace('USDC', '').replace('USDT', '');
    var balR   = acct.balances.find(function(b){ return b.asset === assetR; });
    var qtyR   = balR ? (+balR.free + +balR.locked) : 0;
    if (qtyR <= 0) {
      addLog(state, 'SYNC: pozycja ' + pos.sym + ' nie istnieje juz na MEXC - usuwam z panelu', 'warn');
      return false;
    }
    return true;
  });
  for (const sym of Object.keys(PAIR_PARAMS_DEFAULT)) {
    if (state.positions.some(p => p.sym === sym)) continue; // juz zarzadzana
    const msym = mexcSymbol(sym);
    const asset = msym.replace('USDC', '').replace('USDT', '');
    const bal = acct.balances.find(b => b.asset === asset);
    const qty = bal ? (+bal.free + +bal.locked) : 0;
    if (qty <= 0) continue;
    let price;
    try { price = await getLastPrice(sym); } catch(e) { continue; }
    if (!price || qty * price < 1) continue; // dust (<$1) - pomijamy
    const entry = await mexcEstimateEntryPrice(msym, qty, price, cfg);
    state.positions.push({
      sym, entry, qty, cp: price, highP: Math.max(price, entry),
      sl: 0, tp: 0, trailDist: cfg.trail, // 0 => checkPositions uzyje entry*(1±cfg.tp/sl)
      entryTs: Date.now(),
      score: 0, finalProb: 0, aiMethod: 'SYNC', nbFeatures: null, gbmFeatures: null,
      qlSig: null, gbmProb: null, nbLabel: 'NEUTRAL',
      why: 'Zsynchronizowano z konta MEXC (saldo bez wpisu w state)', size: entry * qty, rr: 0
    });
    addLog(state, 'SYNC: wykryto pozycje ' + sym + ' na MEXC (qty=' + qty + ', szac. entry=$' + entry.toFixed(4) + ') - dodano do zarzadzania', 'warn');
  }
}

// Szacuje cene wejscia z ostatnich wypelnionych zlecen BUY (allOrders), sumujac od
// najnowszych do pokrycia obecnie posiadanej ilosci. Przy braku/niedoborze historii
// wraca do aktualnej ceny rynkowej (bezpieczny fallback, nie zgadywanie w druga strone).
async function mexcEstimateEntryPrice(msym, qty, fallbackPrice, cfg) {
  try {
    const s = await mexcSign('symbol=' + msym + '&limit=50', cfg);
    const r = await fetchWithTimeout('https://api.mexc.com/api/v3/allOrders?' + s.qs, 10000, { headers: { 'X-MEXC-APIKEY': s.apiKey } });
    const orders = await r.json();
    if (!Array.isArray(orders)) return fallbackPrice;
    const buys = orders
      .filter(o => o.side === 'BUY' && o.status === 'FILLED' && +o.executedQty > 0)
      .sort((a, b) => (+b.updateTime || 0) - (+a.updateTime || 0));
    let remaining = qty, sumCost = 0, sumQty = 0;
    for (const o of buys) {
      if (remaining <= 0) break;
      const oQty   = +o.executedQty;
      const oPrice = o.cummulativeQuoteQty ? (+o.cummulativeQuoteQty / oQty) : (+o.price || fallbackPrice);
      const take   = Math.min(oQty, remaining);
      sumCost += take * oPrice;
      sumQty  += take;
      remaining -= take;
    }
    return sumQty > 0 ? (sumCost / sumQty) : fallbackPrice;
  } catch(e) { return fallbackPrice; }
}

// ─────────────────────────────────────────────────────────────────────
// TELEGRAM
// ─────────────────────────────────────────────────────────────────────
async function tgSend(cfg, msg) {
  if (!cfg.tgToken || !cfg.tgChat) return;
  try {
    await fetchWithTimeout(`https://api.telegram.org/bot${cfg.tgToken}/sendMessage`, 8000, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.tgChat, text: msg, parse_mode: 'HTML' })
    });
  } catch(e) {}
}

// ─────────────────────────────────────────────────────────────────────
// PIN GATE – HELPERY (sesje, hash, rate-limit)
// ─────────────────────────────────────────────────────────────────────
async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function randomToken(len) {
  const bytes = new Uint8Array(len || 32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}
function getCookie(request, name) {
  const cookie = request.headers.get('Cookie') || '';
  for (const part of cookie.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}
async function isValidSession(env, request) {
  const sid = getCookie(request, 'swingai_sess');
  if (!sid) return false;
  const v = await env.SWINGAI_KV.get('sess_' + sid);
  return !!v;
}
async function checkPinRateLimit(env, ip) {
  const key = 'pinfail_' + ip;
  const raw = await env.SWINGAI_KV.get(key);
  const count = raw ? (parseInt(raw, 10) || 0) : 0;
  return { blocked: count >= 5, key };
}
async function recordPinFail(env, key) {
  const raw = await env.SWINGAI_KV.get(key);
  const count = (raw ? (parseInt(raw, 10) || 0) : 0) + 1;
  await env.SWINGAI_KV.put(key, String(count), { expirationTtl: 900 });
}
async function clearPinFail(env, key) {
  try { await env.SWINGAI_KV.delete(key); } catch(e) {}
}
function pinPageHTML() {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SwingAI Bot - logowanie</title>
<style>
  body{background:#020810;color:#e8f0ff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
  .box{background:#0b1526;padding:32px 28px;border-radius:14px;box-shadow:0 0 40px rgba(0,0,0,.5);text-align:center;width:280px}
  h1{font-size:1.1em;margin:0 0 18px;color:#00e5a0}
  input{width:100%;box-sizing:border-box;font-size:1.6em;letter-spacing:6px;text-align:center;padding:10px;border-radius:8px;border:1px solid #223;background:#050c18;color:#fff;margin-bottom:14px}
  button{width:100%;padding:10px;border-radius:8px;border:none;background:#00e5a0;color:#020810;font-weight:700;font-size:1em;cursor:pointer}
  button:disabled{opacity:.5;cursor:default}
  #err{color:#ff3d5a;font-size:.85em;margin-top:10px;min-height:1.2em}
</style></head>
<body>
  <div class="box">
    <h1>SwingAI Bot 24/7</h1>
    <form id="pinForm" autocomplete="off">
      <input id="pinInput" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="8" placeholder="********" autofocus>
      <button type="submit">Wejdz</button>
    </form>
    <div id="err"></div>
  </div>
  <script>
    var form = document.getElementById('pinForm');
    var input = document.getElementById('pinInput');
    var err = document.getElementById('err');
    form.addEventListener('submit', function(e) {
      e.preventDefault();
      var pin = input.value.trim();
      if (pin.length !== 8) { err.textContent = 'PIN musi miec 8 cyfr'; return; }
      err.textContent = '';
      var btn = form.querySelector('button');
      btn.disabled = true;
      fetch('/verify-pin', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ pin: pin }) })
        .then(function(r){ return r.json().then(function(d){ return d; }); })
        .then(function(d) {
          if (d && d.ok) { location.reload(); }
          else { err.textContent = (d && d.error) || 'Blad'; input.value=''; btn.disabled = false; }
        })
        .catch(function() { err.textContent = 'Blad polaczenia'; btn.disabled = false; });
    });
  </script>
</body></html>`;
}

// ─────────────────────────────────────────────────────────────────────
// KV HELPERS
// ─────────────────────────────────────────────────────────────────────
async function getConfig(env) {
  try { const c=await env.SWINGAI_KV.get('config'); return c?JSON.parse(c):defaultConfig(); }
  catch(e) { return defaultConfig(); }
}
async function getState(env) {
  try { const s=await env.SWINGAI_KV.get('state'); return s?JSON.parse(s):defaultState(); }
  catch(e) { return defaultState(); }
}
function defaultConfig() {
  return { active:false, mode:'paper', tp:0.12, sl:0.05, trail:0.06, maxPos:4, posSize:15,
           riskPct:2, paperBalance:1000, minScore:58, fgMin:20,
           mexcApiKey:'', mexcSecret:'', tgToken:'', tgChat:'' };
}
function defaultState() {
  return { positions:[], trades:[], log:[], iter:0, dailyPnl:0, dailyStartBalance:0,
           paperBalance:1000, consLoss:0, globalBlockUntil:0, cooldown:{},
           lastCycle:null, lastFG:{ val:50, label:'Neutral', ts:0 }, lastSigs:[],
           nb:null, gbm:null, ql:null, ensembleW:null, pairParams:{}, adaptiveMinScore:58,
           peakBalance:0, drawdownBlock:0, stats:null };
}
function addLog(state, msg, type='info') {
  state.log = [{ ts:new Date().toISOString(), msg, type }, ...(state.log||[])].slice(0, 60);
}
async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─────────────────────────────────────────────────────────────────────
// DASHBOARD HTML – SERVER-SIDE RENDER
// ─────────────────────────────────────────────────────────────────────
async function dashboardHTML(cfg, state, env) {
  // Pobierz HTML z GitHub, z cache w Cache API Workera (TTL 5 minut).
  // WAZNE: uzywamy Cache API (caches.default), NIE KV – Cache API nie liczy sie
  // do dziennego limitu 1000 zapisow KV na darmowym planie Cloudflare. Poprzednio
  // ten cache pisal do KV (2 zapisy za kazdym razem gdy wygasal, co przy czestym
  // odswiezaniu strony moglo dawac do ~576 zapisow/dobe SAMEGO cache'a HTML –
  // razem z cyklem handlowym (~576/dobe) to przekraczalo limit 1000/dobe i
  // powodowalo, ze KV zaczynalo odrzucac zapisy do konca dnia (do resetu o
  // 00:00 UTC) – obserwowane jako "bot przerywa prace raz na dobe".
  let html;
  const CACHE_URL = 'https://swingai-internal-cache/dashboard-html-v1';
  const CACHE_TTL_S = 300; // 5 minut
  try {
    const cache = caches.default;
    const cacheKey = new Request(CACHE_URL);
    const cached = await cache.match(cacheKey);
    if (cached) {
      html = await cached.text();
    } else {
      const resp = await fetchWithTimeout('https://tomekfalek-cyber.github.io/swingai-bot/', 10000);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      html = await resp.text();
      const respToCache = new Response(html, {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'max-age=' + CACHE_TTL_S }
      });
      await cache.put(cacheKey, respToCache);
    }
  } catch(e) {
    if (!html) return '<html><body style="background:#020810;color:#ff3d5a;font-family:sans-serif;padding:40px"><h2>Blad pobierania frontendu</h2><p>' + e.message + '</p><p><a href="/" style="color:#2d8fff">Odswiez</a></p></body></html>';
  }

  // index.html (fetched z GitHub Pages) ma jeszcze DWA wlasne, niezalezne od
  // powyzszego BOT_TOKEN, hardkodowane wystapienia starego tokenu (funkcja
  // testConn() i cykliczny updater salda) - uzywane do wywolan /balance?auth=...
  // Zamiast edytowac plik na GitHub (osobne repo, osobny deploy), podmieniamy
  // KAZDE wystapienie starego literalu na prawdziwy sekret tutaj, po stronie
  // Workera, przy kazdym zadaniu (nie jest cache'owane - patrz kod fetch wyzej,
  // cache przechowuje surowy szablon PRZED tym podstawieniem). Bez tej podmiany
  // rotacja AUTH_SECRET (usuniecie hardkodowanego fallbacku wyzej w tym pliku)
  // zepsulaby wyswietlanie zywego salda w dashboardzie (przycisk "Test polaczenia"
  // i cykliczny odczyt salda zaczelyby dostawac 401 od /balance).
  if (env.AUTH_SECRET) {
    html = html.split('swingai-secret-2024').join(env.AUTH_SECRET);
  }

  // Dane bota do wstrzykniecia
  const botState = JSON.stringify({
    active:       cfg.active || false,
    mode:         cfg.mode || 'paper',
    paperBalance: state.paperBalance || 0,
    dailyPnl:     state.dailyPnl || 0,
    positions:    state.positions || [],
    trades:       state.trades || [],
    lastSigs:     state.lastSigs || [],
    lastCycle:    state.lastCycle || null,
    iter:         state.iter || 0,
    lastFG:       state.lastFG || null,
    nb:           state.nb || null,
    gbm:          state.gbm || null,
    ql:           state.ql || null,
    ensembleW:    state.ensembleW || null,
    log:          (state.log || []).slice(0, 30),
    stats:        state.stats || null,
    gbmAccuracyOOS: (state.gbm && state.gbm.accuracyOOS) || null,
    regime:       (state.lastSigs && state.lastSigs[0] && state.lastSigs[0].regime) || null,
    liveBalance:  (state.liveBalance != null ? state.liveBalance : null),
    liveBalanceErr: state.liveBalanceErr || null,
    exchange:     'MEXC'
  });

  // Zapisane dane dostepowe (przekazujemy je do frontendu zeby wypelnic formularz)
  const savedCreds = JSON.stringify({
    tgToken:        cfg.tgToken    ? '***SAVED***' : '',
    tgChat:         cfg.tgChat     || '',
    tgTokenSet:     !!cfg.tgToken,
    mexcApiKeySet:  !!cfg.mexcApiKey,
    mexcSecretSet:  !!cfg.mexcSecret
  });

  // Wstrzyknij: Worker URL proxy + dane bota zaraz po "let CFG = {"
  const injection = `
  // -- CLOUDFLARE WORKER INJECTION ----------------------------------
  (function() {
    const BOT_BASE  = 'https://swingai-bot-24h.tomek-falek.workers.dev';
    const BOT_TOKEN = '${(env.AUTH_SECRET || '').replace(/'/g, "\\'")}';
    const BOT_STATE = ${botState.replace(/<\/script>/gi, '<\\/script>')};
    const SAVED_CREDS = ${savedCreds.replace(/<\/script>/gi, '<\\/script>')};

    // -- KROK 0: Synchronizacja iter PRZED loadAll() ----------------
    // loadAll() wczytuje swingai_v3 z localStorage – wpisujemy iter z KV
    // zanim loadAll() sie wykona, zeby kazde urzadzenie widzialo ten sam numer.
    if (BOT_STATE.active && BOT_STATE.iter) {
      try {
        var _raw = localStorage.getItem('swingai_v3');
        var _st  = _raw ? JSON.parse(_raw) : {};
        _st.iter      = BOT_STATE.iter;
        _st.positions = BOT_STATE.positions   || _st.positions || [];
        _st.trades    = BOT_STATE.trades      || _st.trades    || [];
        _st.paperBal  = BOT_STATE.paperBalance != null ? BOT_STATE.paperBalance : (_st.paperBal || 1000);
        _st.dailyPnl  = BOT_STATE.dailyPnl    != null ? BOT_STATE.dailyPnl     : (_st.dailyPnl || 0);
        localStorage.setItem('swingai_v3', JSON.stringify(_st));
      } catch(e) {}
    }

    document.addEventListener('DOMContentLoaded', function() {

      // -- Ustaw Worker URL + migracja CFG ---------------------------
      try {
        var stored = localStorage.getItem('swingai_cfg_v3');
        var c = stored ? JSON.parse(stored) : {};
        if (!c.workerUrl || !c.workerUrl.startsWith('https://')) c.workerUrl = BOT_BASE;
        c.exchange = 'mexc';
        localStorage.setItem('swingai_cfg_v3', JSON.stringify(c));
        // Zaktualizuj zywy obiekt CFG (loadAll() juz sie wykonal)
        if (typeof CFG !== 'undefined') {
          CFG.workerUrl = c.workerUrl;
          CFG.exchange = 'mexc';
        }
      } catch(e) {}

      // -- Przepisz linki /start-*/stop/run – dodaj token -----------
      document.querySelectorAll('a[href]').forEach(function(a) {
        var href = a.getAttribute('href');
        if (href && (href.startsWith('/start') || href === '/stop' || href === '/run' || href.startsWith('/delete'))) {
          a.href = BOT_BASE + href + (href.includes('?') ? '&' : '?') + 'auth=' + BOT_TOKEN;
        }
      });

      // -- Badge statusu --------------------------------------------
      try {
        var botBadge = document.getElementById('bot-status-badge');
        if (botBadge) {
          botBadge.textContent = BOT_STATE.active ? '24h BOT: AKTYWNY' : '24h BOT: OFF';
          botBadge.style.color = BOT_STATE.active ? 'var(--green)' : 'var(--text3)';
        }
      } catch(e) {}

      // -- updateHeader: conn-badge ONLINE gdy Worker aktywny -------
      if (BOT_STATE.active) {
        var _origUpdateHeader = window.updateHeader;
        window.updateHeader = async function() {
          if (_origUpdateHeader) await _origUpdateHeader.apply(this, arguments);
          var cb = document.getElementById('conn-badge');
          if (cb) { cb.className = 'badge bon'; cb.textContent = 'ONLINE'; }
          var dot = document.getElementById('ai-dot');
          if (dot && !dot.className.includes('scan')) dot.className = 'ai-dot scan';
        };
      }

      // -- Wypelnij formularz z KV ----------------------------------
      setTimeout(function() {
        try {
          var tgTokenInput = document.getElementById('cfg-tg-token');
          var tgChatInput  = document.getElementById('cfg-tg-chat');
          if (tgTokenInput && SAVED_CREDS.tgTokenSet) {
            tgTokenInput.placeholder = 'Token zapisany w chmurze (wpisz nowy aby zmienic)';
            tgTokenInput.style.borderColor = 'var(--green)';
          }
          if (tgChatInput && SAVED_CREDS.tgChat) tgChatInput.value = SAVED_CREDS.tgChat;
          var okxKeyInput = document.getElementById('cfg-mexc-key');
          var okxSecInput = document.getElementById('cfg-mexc-secret');
          if (okxKeyInput && SAVED_CREDS.mexcApiKeySet) { okxKeyInput.placeholder = 'Klucz MEXC API zapisany w chmurze (wpisz nowy aby zmienic)'; okxKeyInput.style.borderColor = 'var(--green)'; }
          if (okxSecInput && SAVED_CREDS.mexcSecretSet) { okxSecInput.placeholder = 'MEXC Secret zapisany w chmurze (wpisz nowy aby zmienic)'; okxSecInput.style.borderColor = 'var(--green)'; }
          var rbTg = document.getElementById('rb-tg');
          if (rbTg && SAVED_CREDS.tgTokenSet) { rbTg.textContent = 'OK'; rbTg.className = 'val up'; }
        } catch(e) {}
      }, 400);

      // -- saveSettings: sync do Workera ----------------------------
      var _origSaveSettings = window.saveSettings;
      window.saveSettings = function() {
        if (_origSaveSettings) _origSaveSettings.apply(this, arguments);
        try {
          var body = {};
          var tgTok = document.getElementById('cfg-tg-token');
          var tgCht = document.getElementById('cfg-tg-chat');
          var okxK  = document.getElementById('cfg-mexc-key');
          var okxS  = document.getElementById('cfg-mexc-secret');
          var anyNew = false;
          // Tryb (PAPER/MEXC) zawsze synchronizujemy – bez tego przelacznik w UI
          // nigdy nie docieral do KV Workera i po powrocie znowu widac bylo PAPER.
          if (typeof CFG !== 'undefined' && CFG.mode) { body.mode = CFG.mode === 'mexc' ? 'mexc' : 'paper'; anyNew = true; }
          if (tgTok && tgTok.value.trim() && tgTok.value.trim() !== '***SAVED***') { body.tg = tgTok.value.trim(); anyNew = true; }
          if (tgCht && tgCht.value.trim()) { body.tgc = tgCht.value.trim(); anyNew = true; }
          if (okxK  && okxK.value.trim())  { body.key = okxK.value.trim();  anyNew = true; }
          if (okxS  && okxS.value.trim())  { body.sec = okxS.value.trim();  anyNew = true; }
          if (anyNew) {
            // Klucze API i AUTH_SECRET ida teraz w JSON body + naglowku Authorization,
            // NIE w query string (bezpieczenstwo - patrz worker_bot.js /save-config).
            var hasTg = !!body.tg || (tgCht && tgCht.value.trim());
            fetch(BOT_BASE + '/save-config', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + BOT_TOKEN },
              body: JSON.stringify(body)
            })
              .then(function() {
                var stEl = document.getElementById('cfg-status');
                if (stEl) { stEl.textContent = 'Zapisano + synchronizacja z chmura OK'; stEl.style.color = 'var(--green)'; }
                if (hasTg) setTimeout(function() { fetch(BOT_BASE + '/send-welcome?auth=' + BOT_TOKEN).catch(function(){}); }, 1500);
              })
              .catch(function(e) { console.warn('Sync z Workerem nieudana:', e); });
          }
        } catch(e) { console.warn('saveSettings injection error:', e); }
      };

      // -- changePinBot: zmiana PIN dostepu z panelu ustawien ---------
      window.changePinBot = function() {
        var oldEl = document.getElementById('cfg-pin-old');
        var newEl = document.getElementById('cfg-pin-new');
        var statusEl = document.getElementById('pin-change-status');
        var oldPin = oldEl ? oldEl.value.trim() : '';
        var newPin = newEl ? newEl.value.trim() : '';
        if (!/^\\d{8}$/.test(oldPin)) {
          if (statusEl) { statusEl.textContent = 'Podaj aktualny PIN (8 cyfr)'; statusEl.style.color = 'var(--red)'; }
          return;
        }
        if (!/^\\d{8}$/.test(newPin)) {
          if (statusEl) { statusEl.textContent = 'Nowy PIN musi miec 8 cyfr'; statusEl.style.color = 'var(--red)'; }
          return;
        }
        if (statusEl) { statusEl.textContent = 'Zapisywanie...'; statusEl.style.color = 'var(--text2)'; }
        fetch(BOT_BASE + '/change-pin', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ oldPin: oldPin, newPin: newPin })
        })
          .then(function(r){ return r.json().then(function(d){ return d; }); })
          .then(function(d) {
            if (d && d.ok) {
              if (statusEl) { statusEl.textContent = 'PIN zmieniony'; statusEl.style.color = 'var(--green)'; }
              if (oldEl) oldEl.value = '';
              if (newEl) newEl.value = '';
            } else {
              if (statusEl) { statusEl.textContent = (d && d.error) || 'Blad zmiany PIN'; statusEl.style.color = 'var(--red)'; }
            }
          })
          .catch(function(e) { if (statusEl) { statusEl.textContent = 'Blad polaczenia: ' + e.message; statusEl.style.color = 'var(--red)'; } });
      };

      // -- startBot: deleguj do Workera, NIE startuj lokalnego timera --
      window._origStartBot = window.startBot;
      window._origStopBot  = window.stopBot;

      window.startBot = function() {
        var isLive = typeof CFG !== 'undefined' && CFG.mode === 'mexc' && CFG.mexcApiKey;
        var startUrl, fetchOpts;
        if (isLive) {
          // Klucze API MEXC ida w JSON body + naglowku Authorization, NIE w URL
          // (bezpieczenstwo - patrz worker_bot.js /start-live).
          var body = {
            key:   CFG.mexcApiKey  || '',
            sec:   CFG.mexcSecret  || '',
            tp:    ((CFG.tp   || 0.12)*100).toFixed(1),
            sl:    ((CFG.sl   || 0.05)*100).toFixed(1),
            trail: ((CFG.trail|| 0.06)*100).toFixed(1),
            score: String(CFG.minScore || 58),
            maxp:  String(CFG.maxPos   || 4),
            size:  String(CFG.posSize  || 15)
          };
          if (CFG.tgToken) { body.tg = CFG.tgToken; body.tgc = CFG.tgChat || ''; }
          startUrl = BOT_BASE + '/start-live';
          fetchOpts = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + BOT_TOKEN },
            body: JSON.stringify(body)
          };
        } else {
          startUrl = BOT_BASE + '/start-paper?auth=' + BOT_TOKEN;
          fetchOpts = undefined;
        }
        fetch(startUrl, fetchOpts)
          .then(function() {
            // Wazne: NIE ustawiamy running = true – lokalny botCycle nie ma ruszac
            if (typeof running !== 'undefined') running = false;
            var btnRun = document.getElementById('btn-run');
            var btnStop = document.getElementById('btn-stop');
            var btnScan = document.getElementById('btn-scan');
            var rbStat  = document.getElementById('rb-status');
            var aiDot   = document.getElementById('ai-dot');
            var rbMode  = document.getElementById('rb-mode');
            if (btnRun)  btnRun.style.display  = 'none';
            if (btnStop) btnStop.style.display  = '';
            if (btnScan) btnScan.style.display  = '';
            if (rbStat)  { rbStat.textContent = 'Aktywny (24h Worker)'; rbStat.className = 'val up'; }
            if (rbMode)  { rbMode.textContent = isLive ? 'LIVE (MEXC)' : 'PAPER'; rbMode.className = isLive ? 'val up' : 'val'; }
            if (aiDot)   aiDot.className = 'ai-dot scan';
            var connBadge = document.getElementById('conn-badge');
            if (connBadge) { connBadge.className = 'badge bon'; connBadge.textContent = 'ONLINE'; }
          })
          .catch(function(e) { alert('Blad startu Workera: ' + e.message); });
      };

      window.stopBot = function() {
        fetch(BOT_BASE + '/stop?auth=' + BOT_TOKEN)
          .then(function() {
            if (typeof running !== 'undefined') running = false;
            if (typeof botTimer !== 'undefined' && botTimer) { clearTimeout(botTimer); botTimer = null; }
            var btnRun  = document.getElementById('btn-run');
            var btnStop = document.getElementById('btn-stop');
            var btnScan = document.getElementById('btn-scan');
            var rbStat  = document.getElementById('rb-status');
            var aiDot   = document.getElementById('ai-dot');
            if (btnRun)  btnRun.style.display  = '';
            if (btnStop) btnStop.style.display  = 'none';
            if (btnScan) btnScan.style.display  = 'none';
            if (rbStat)  { rbStat.textContent = 'Zatrzymany'; rbStat.className = 'val dn'; }
            if (aiDot)   aiDot.className = 'ai-dot';
          })
          .catch(function(e) { alert('Blad stopu Workera: ' + e.message); });
      };

      // -- forceScan: wywolaj Worker /run zamiast lokalnego cyklu ---
      window.forceScan = function() {
        fetch(BOT_BASE + '/run?auth=' + BOT_TOKEN)
          .then(function() {
            var el = document.getElementById('scan-progress');
            if (el) el.textContent = 'Skan zlecony Worker... odswiedz za 35s';
            setTimeout(function() { _workerPoll(); }, 35000);
          })
          .catch(function(e) { console.warn('forceScan Worker error:', e); });
      };

      // -- Wspolna funkcja renderujaca liste sygnalow z danych Workera -----
      // (uzywana zarowno przy pelnym zaladowaniu strony, jak i przy kazdym
      // okresowym pollingu /status-public - bez tego lista sygnalow nigdy
      // nie odswiezala sie sama, tylko przy recznym przeladowaniu strony)
      // Ukrywa niewlasciwe (myslace) pole salda zaleznie od trybu - wczesniej
      // "Paper saldo" i "Saldo LIVE (MEXC)" byly widoczne jednoczesnie zawsze,
      // co mylilo: w trybie live nadal widac bylo stara, wirtualna wartosc
      // Paper obok prawdziwego salda MEXC, latwo bylo pomylic ktore jest realne.
      function _toggleBalanceRows(mode) {
        var paperRow = document.getElementById('rb-paper');
        var liveRow  = document.getElementById('rb-live-bal');
        paperRow = paperRow ? paperRow.closest('.r2') : null;
        liveRow  = liveRow  ? liveRow.closest('.r2')  : null;
        var isLive = (mode === 'mexc');
        if (paperRow) paperRow.style.display = isLive ? 'none' : '';
        if (liveRow)  liveRow.style.display  = isLive ? '' : 'none';
      }

      function _renderSigsFromServer(rawSigs) {
        if (!rawSigs || !rawSigs.length || typeof renderSigList !== 'function') return;
        var sigs = rawSigs.map(function(s) {
          return {
            sym:       s.sym.replace('XBT','BTC').replace('USDT','USDC'),
            price:     s.price     || 0,
            score:     s.score     || 0,
            finalProb: s.finalProb || 0,
            rsiD:      s.rsiD      || 50,
            rsi4h:     s.rsi4h     || 50,
            macdHist:  s.macdHist  || 0,
            bbPos:     s.bbPos     || 0.5,
            trendD:    s.trend === 'UP' ? 2 : s.trend === 'FLAT' ? 0 : -1,
            buy:       s.buy       || false,
            why:       s.why       || [],
            patterns:  s.patterns  || [],
            aiMethod:  s.aiMethod  || 'Worker',
            volR:      s.volR      || 1,
            vol4R:     s.vol4R     || 1,
            mom5:      s.mom5      || 0,
            mom10:     s.mom10     || 0
          };
        });
        renderSigList(sigs);
        if (typeof renderMarketTab === 'function') renderMarketTab(sigs);
        if (typeof lastSigs !== 'undefined') lastSigs = sigs;
      }

      // -- Zasilij UI danymi z Workera ------------------------------
      function _applyWorkerState(bs) {
        try {
          var stored2 = localStorage.getItem('swingai_v3');
          var st = stored2 ? JSON.parse(stored2) : {};
          st.iter      = bs.iter         || st.iter      || 0;
          st.positions = bs.positions    || st.positions || [];
          st.trades    = bs.trades       || st.trades    || [];
          st.paperBal  = bs.paperBalance != null ? bs.paperBalance : (st.paperBal  || 1000);
          st.dailyPnl  = bs.dailyPnl    != null ? bs.dailyPnl     : (st.dailyPnl  || 0);
          localStorage.setItem('swingai_v3', JSON.stringify(st));

          if (typeof ST !== 'undefined') {
            ST.iter      = st.iter;
            ST.positions = st.positions;
            ST.trades    = st.trades;
            ST.paperBal  = st.paperBal;
            ST.dailyPnl  = st.dailyPnl;
          }

          var iterEl = document.getElementById('rb-iter');
          if (iterEl) iterEl.textContent = st.iter;

          _renderSigsFromServer(bs.lastSigs);

          // Zatrzymaj lokalny bot – nie duplikuj skanow
          if (typeof running !== 'undefined') running = false;
          if (typeof botTimer !== 'undefined' && botTimer) { clearTimeout(botTimer); botTimer = null; }

          if (bs.active) {
            var btnRun  = document.getElementById('btn-run');
            var btnStop = document.getElementById('btn-stop');
            var btnScan = document.getElementById('btn-scan');
            var rbStat  = document.getElementById('rb-status');
            var aiDot   = document.getElementById('ai-dot');
            if (btnRun)  btnRun.style.display  = 'none';
            if (btnStop) btnStop.style.display  = '';
            if (btnScan) btnScan.style.display  = '';
            if (rbStat)  { rbStat.textContent = 'Aktywny (24h Worker)'; rbStat.className = 'val up'; }
            if (aiDot)   aiDot.className = 'ai-dot scan';
          }

          if (typeof renderPositions === 'function') renderPositions();
          if (typeof renderTrades    === 'function') renderTrades();

          if (bs.lastCycle) {
            var d = new Date(bs.lastCycle);
            var pad = function(n){ return n<10?'0'+n:n; };
            var ts = pad(d.getHours())+':'+pad(d.getMinutes())+':'+pad(d.getSeconds());
            var el = document.getElementById('scan-progress');
            if (el) el.textContent = 'ostatni skan Worker: ' + ts + ' | skan #' + (bs.iter || '');
          }
          if (bs.nextCycle) {
            window._workerNextCycle = bs.nextCycle;
            if (typeof nextScanAt !== 'undefined') nextScanAt = bs.nextCycle;
            if (window._workerCountdownInterval) { clearInterval(window._workerCountdownInterval); window._workerCountdownInterval = null; }
              window._workerCountdownInterval = setInterval(function() {
                var nc = window._workerNextCycle || 0;
                if (!nc) return;
                var left = Math.max(0, Math.round((nc - Date.now()) / 1000));
                var txt = Math.floor(left/60) + 'm ' + (left%60) + 's';
                var el2 = document.getElementById('rb-next');
                var ci  = document.getElementById('cycle-info');
                if (el2) el2.textContent = left > 0 ? txt : 'za chwile...';
                if (ci)  ci.textContent  = left > 0 ? 'skan za ' + txt : 'skan za chwile...';
              }, 1000);
          }

          var rbExchange = document.getElementById('rb-exchange');
          if (rbExchange) { rbExchange.textContent = bs.exchange || 'MEXC'; rbExchange.className = 'val up'; }
          var rbProxy = document.getElementById('rb-proxy');
          if (rbProxy)    { rbProxy.textContent = BOT_BASE; rbProxy.className = 'val up'; }
          var rbMode = document.getElementById('rb-mode');
          if (rbMode && bs.mode) { rbMode.textContent = bs.mode === 'mexc' ? 'LIVE (MEXC)' : bs.mode.toUpperCase(); rbMode.className = bs.mode === 'mexc' ? 'val up' : 'val'; }
          // Synchronizuj tez glowny mode-badge (byl czytany tylko z lokalnego CFG.mode
          // w localStorage przegladarki - stad ta sama strona pokazywala rozne tryby
          // na roznych urzadzeniach, mimo ze realny tryb jest jeden, na serwerze).
          if (bs.mode) {
            if (typeof CFG !== 'undefined') CFG.mode = bs.mode;
            var modeBadgeEl = document.getElementById('mode-badge');
            if (modeBadgeEl) {
              modeBadgeEl.textContent = bs.mode === 'mexc' ? 'LIVE' : bs.mode.toUpperCase();
              modeBadgeEl.className   = bs.mode === 'paper' ? 'badge bwarn' : 'badge bon';
            }
            _toggleBalanceRows(bs.mode);
          }
          if (bs.liveBalance != null) {
            var rbBal = document.getElementById('rb-live-bal') || document.getElementById('rb-balance');
            if (rbBal) {
              var errSuffix = bs.liveBalanceErr ? ' ⚠️' : '';
              rbBal.textContent = '$' + Number(bs.liveBalance).toFixed(2) + ' (MEXC)' + errSuffix;
              rbBal.className = bs.liveBalanceErr ? 'val gold' : 'val up';
              rbBal.title = bs.liveBalanceErr ? 'Ostatnia próba pobrania świeżego salda z MEXC nie powiodła się — ta wartość może być nieaktualna. Błąd: ' + bs.liveBalanceErr : 'Saldo aktualne z ostatniego udanego skanu';
            }
          }
          if (bs.lastFG) {
            var rbFg = document.getElementById('rb-fg');
            if (rbFg) { rbFg.textContent = bs.lastFG.val + ' – ' + bs.lastFG.label; rbFg.className = 'val ' + (bs.lastFG.val < 25 ? 'dn' : bs.lastFG.val < 40 ? 'gold' : 'up'); }
          }

          var logArea = document.getElementById('log-area');
          if (logArea && bs.log && bs.log.length > 0) {
            logArea.innerHTML = '';
            bs.log.slice(0, 30).forEach(function(entry) {
              var div = document.createElement('div');
              var tp = entry.type || 'info';
              div.className = 'log-line ' + (tp==='ok'?'lok':tp==='err'?'lerr':tp==='warn'?'lwarn':'linfo');
              var ts2 = entry.ts ? new Date(entry.ts).toLocaleTimeString('pl-PL') : '';
              div.textContent = '[' + ts2 + '] ' + (entry.msg || '');
              logArea.appendChild(div);
            });
            var lc = document.getElementById('log-count');
            if (lc) lc.textContent = bs.log.length + ' wpisow (Worker)';
            if (typeof setWorkerLog === 'function') setWorkerLog(bs.log);
          }
        } catch(e) { console.warn('Worker applyState error:', e); }
      }

      // -- Auto-poll /status-public co 60s -------------------------
      // Pobiera aktualny iter z KV – jednakowy numer na wszystkich urzadzeniach
      function _workerPoll() {
        fetch(BOT_BASE + '/status-public')
          .then(function(r){ return r.json(); })
          .then(function(data) {
            if (!data || typeof data.iter !== 'number') return;
            var iterEl = document.getElementById('rb-iter');
            if (iterEl) iterEl.textContent = data.iter;
            _renderSigsFromServer(data.lastSigs);
            if (data.trades && typeof ST !== 'undefined') {
              ST.trades = data.trades;
              if (typeof renderTradeJournal === 'function') renderTradeJournal();
            }
            // BUGFIX: po zamknieciu pozycji Worker zwraca aktualne positions -
            // bez tego dashboard trzymal stara liste z localStorage do F5.
            if (data.positions !== undefined && typeof ST !== 'undefined') {
              ST.positions = data.positions;
              try {
                var rawP = localStorage.getItem('swingai_v3');
                var stP  = rawP ? JSON.parse(rawP) : {};
                stP.positions = data.positions;
                localStorage.setItem('swingai_v3', JSON.stringify(stP));
              } catch(eP) {}
              if (typeof renderPositions === 'function') renderPositions();
            }
            if (data.mode) {
              if (typeof CFG !== 'undefined') CFG.mode = data.mode;
              var modeBadgeEl2 = document.getElementById('mode-badge');
              if (modeBadgeEl2) {
                modeBadgeEl2.textContent = data.mode === 'mexc' ? 'LIVE' : data.mode.toUpperCase();
                modeBadgeEl2.className   = data.mode === 'paper' ? 'badge bwarn' : 'badge bon';
              }
              _toggleBalanceRows(data.mode);
            }
            if (data.mode === 'mexc' && data.liveBalance != null) {
              var rbBal2 = document.getElementById('rb-live-bal') || document.getElementById('rb-balance');
              if (rbBal2) {
                var errSuffix2 = data.liveBalanceErr ? ' ⚠️' : '';
                rbBal2.textContent = '$' + Number(data.liveBalance).toFixed(2) + ' (MEXC)' + errSuffix2;
                rbBal2.className = data.liveBalanceErr ? 'val gold' : 'val up';
                rbBal2.title = data.liveBalanceErr ? 'Ostatnia próba pobrania świeżego salda z MEXC nie powiodła się — ta wartość może być nieaktualna. Błąd: ' + data.liveBalanceErr : 'Saldo aktualne z ostatniego udanego skanu';
              }
            }
            try {
              var raw2 = localStorage.getItem('swingai_v3');
              var st2  = raw2 ? JSON.parse(raw2) : {};
              if (data.iter > (st2.iter || 0)) {
                st2.iter = data.iter;
                if (data.dailyPnl != null) st2.dailyPnl = data.dailyPnl;
                localStorage.setItem('swingai_v3', JSON.stringify(st2));
              }
              if (typeof ST !== 'undefined' && data.iter > (ST.iter || 0)) ST.iter = data.iter;
            } catch(e2) {}
            if (data.lastCycle) {
              var d2  = new Date(data.lastCycle);
              var p2  = function(n){ return n<10?'0'+n:n; };
              var ts2 = p2(d2.getHours())+':'+p2(d2.getMinutes())+':'+p2(d2.getSeconds());
              var el2 = document.getElementById('scan-progress');
              if (el2) el2.textContent = 'ostatni skan Worker: ' + ts2 + ' | skan #' + data.iter;
            }
            if (data.nextCycle) {
              window._workerNextCycle = data.nextCycle;
              if (typeof nextScanAt !== 'undefined') nextScanAt = data.nextCycle;
              if (window._workerCountdownInterval) { clearInterval(window._workerCountdownInterval); window._workerCountdownInterval = null; }
              window._workerCountdownInterval = setInterval(function() {
                  var nc = window._workerNextCycle || 0;
                  if (!nc) return;
                  var left = Math.max(0, Math.round((nc - Date.now()) / 1000));
                  var txt = Math.floor(left/60) + 'm ' + (left%60) + 's';
                  var rnEl = document.getElementById('rb-next');
                  var ciEl = document.getElementById('cycle-info');
                  if (rnEl) rnEl.textContent = left > 0 ? txt : 'za chwile...';
                  if (ciEl) ciEl.textContent = left > 0 ? 'skan za ' + txt : 'skan za chwile...';
                }, 1000);
            }
            if (data.lastFG) {
              var rbFg2 = document.getElementById('rb-fg');
              if (rbFg2) { rbFg2.textContent = data.lastFG.val + ' – ' + data.lastFG.label; rbFg2.className = 'val ' + (data.lastFG.val < 25 ? 'dn' : data.lastFG.val < 40 ? 'gold' : 'up'); }
            }
            if (data.log && data.log.length > 0) {
              var logArea3 = document.getElementById('log-area');
              if (logArea3) {
                logArea3.innerHTML = '';
                data.log.forEach(function(entry) {
                  var div = document.createElement('div');
                  var tp = entry.type || 'info';
                  div.className = 'log-line ' + (tp==='ok'?'lok':tp==='err'?'lerr':tp==='warn'?'lwarn':'linfo');
                  var ts3 = entry.ts ? new Date(entry.ts).toLocaleTimeString('pl-PL') : '';
                  div.textContent = '[' + ts3 + '] ' + (entry.msg || '');
                  logArea3.appendChild(div);
                });
              }
              if (typeof setWorkerLog === 'function') setWorkerLog(data.log);
            }
          })
          .catch(function(){});
      }

      // Uruchom polling zawsze – niezaleznie od BOT_STATE.active (dziala tez po restarcie w nowej przegladarce)
      setTimeout(function() { _applyWorkerState(BOT_STATE); }, 600);
      setInterval(_workerPoll, 20000);
      setTimeout(_workerPoll, 1500);

      // Natychmiastowe odswiezenie gdy uzytkownik wraca do zakladki
      document.addEventListener('visibilitychange', function() {
        if (document.visibilityState === 'visible') { _workerPoll(); }
      });

    });
  })();
  // -- END INJECTION -----------------------------------------------
`;

  // Wstrzyknij tuz po "let CFG = {" – uzywamy funkcji zamiast stringa aby replace() nie interpretowal znakow specjalnych
  html = html.replace(
    "let CFG = {",
    function() { return injection + "\nlet CFG = {"; }
  );

  // Podmien conn-badge bezposrednio w HTML – zanim przegladarka wyrenderuje strone
  if (cfg.active) {
    html = html.replace(
      '<span id="conn-badge" class="badge boff">OFFLINE</span>',
      '<span id="conn-badge" class="badge bon">ONLINE</span>'
    );
    html = html.replace(
      '<span class="ai-dot off" id="ai-dot"></span>',
      '<span class="ai-dot scan" id="ai-dot"></span>'
    );
  }

  // Podmien openSettings – pola z kluczami w KV pokazuja zielony placeholder
  html = html.replace(
    "function openSettings() {\n  gi('cfg-key').value      = CFG.apiKey||'';\n  gi('cfg-secret').value   = CFG.secret||'';\n  gi('cfg-worker').value   = CFG.workerUrl||'';\n  gi('cfg-mode').value     = CFG.mode;\n  gi('cfg-byb-key').value    = CFG.bybApiKey||'';\n  gi('cfg-byb-secret').value = CFG.bybSecret||'';\n  gi('cfg-byb-worker').value = CFG.bybWorker||'';\n  gi('cfg-mexc-key').value     = CFG.mexcApiKey||CFG.okxApiKey||'';\n  gi('cfg-mexc-secret').value  = CFG.mexcSecret||CFG.okxSecret||'';\n  gi('cfg-mexc-worker').value  = CFG.mexcWorker||CFG.workerUrl||'';",
    `function openSettings() {
  gi('cfg-key').value      = CFG.apiKey||'';
  gi('cfg-secret').value   = CFG.secret||'';
  gi('cfg-worker').value   = CFG.workerUrl||'';
  gi('cfg-mode').value     = CFG.mode;
  gi('cfg-byb-key').value    = CFG.bybApiKey||'';
  gi('cfg-byb-secret').value = CFG.bybSecret||'';
  gi('cfg-byb-worker').value = CFG.bybWorker||'';
  // MEXC - jesli klucze sa w KV (chmurze), pokaz placeholder zamiast pustego pola
  var sc = (typeof SAVED_CREDS !== 'undefined') ? SAVED_CREDS : {};
  if (sc.mexcApiKeySet) {
    var mexcKeyEl = document.getElementById('cfg-mexc-key') || document.getElementById('cfg-okx-key'); if (mexcKeyEl) { mexcKeyEl.value = ''; mexcKeyEl.placeholder = 'Klucz MEXC API zapisany w chmurze (wpisz nowy aby zmienic)'; mexcKeyEl.style.borderColor='var(--green)'; }
  } else { var mexcKeyEl2 = document.getElementById('cfg-mexc-key') || document.getElementById('cfg-okx-key'); if (mexcKeyEl2) { mexcKeyEl2.value = CFG.mexcApiKey||''; mexcKeyEl2.style.borderColor=''; } }
  if (sc.mexcSecretSet) {
    var mexcSecEl = document.getElementById('cfg-mexc-secret') || document.getElementById('cfg-okx-secret'); if (mexcSecEl) { mexcSecEl.value = ''; mexcSecEl.placeholder = 'MEXC Secret zapisany w chmurze (wpisz nowy aby zmienic)'; mexcSecEl.style.borderColor='var(--green)'; }
  } else { var mexcSecEl2 = document.getElementById('cfg-mexc-secret') || document.getElementById('cfg-okx-secret'); if (mexcSecEl2) { mexcSecEl2.value = CFG.mexcSecret||''; mexcSecEl2.style.borderColor=''; } }
  // MEXC nie uzywa passphrase - pominiete
  // (okxPassSet usuniete)
  // (okxPassphrase usuniete)
  // MEXC nie uzywa okxWorker - pominiete
  // TG – analogicznie
  if (sc.tgTokenSet) {
    gi('cfg-tg-token').value = ''; gi('cfg-tg-token').placeholder = '✓ Token zapisany w chmurze (wpisz nowy aby zmienic)'; gi('cfg-tg-token').style.borderColor='var(--green)';
  } else { gi('cfg-tg-token').value = CFG.tgToken||''; gi('cfg-tg-token').style.borderColor=''; }`
  );

  // Dodaj sekcje "Zmiana PIN dostepu" w modalu ustawien – wlasny formularz
  // (aktualny PIN + nowy PIN + przycisk), niezalezny od saveSettings/Zapisz,
  // bo wysyla dane do wlasnego endpointu /change-pin z osobna walidacja.
  html = html.replace(
    '  <div class="form-row"><label>Telegram Chat ID</label><input id="cfg-tg-chat" type="text" placeholder="Twój chat_id (np. -100123456)"></div>\n  <div class="modal-btns">',
    '  <div class="form-row"><label>Telegram Chat ID</label><input id="cfg-tg-chat" type="text" placeholder="Twój chat_id (np. -100123456)"></div>\n' +
    '  <hr style="border-color:var(--border);margin:12px 0;">\n' +
    '  <div style="font-size:8.5pt;color:var(--text2);margin-bottom:8px">🔒 <b>PIN dostępu do panelu</b></div>\n' +
    '  <div class="form-row"><label>Aktualny PIN</label><input id="cfg-pin-old" type="password" inputmode="numeric" maxlength="8" placeholder="8 cyfr"></div>\n' +
    '  <div class="form-row"><label>Nowy PIN</label><input id="cfg-pin-new" type="password" inputmode="numeric" maxlength="8" placeholder="8 cyfr"></div>\n' +
    '  <div class="modal-btns"><button onclick="window.changePinBot()">🔑 Zmień PIN</button></div>\n' +
    '  <div id="pin-change-status" style="font-size:8.5pt;min-height:16px;margin-bottom:4px"></div>\n' +
    '  <div class="modal-btns">'
  );

  // Uwaga: synchronizacja saveSettings->/save-config (tryb, klucze, Telegram) jest
  // realizowana WYLACZNIE przez runtime override window.saveSettings (patrz nizej,
  // "-- saveSettings: sync do Workera --"). Wczesniej istnial tu DRUGI, rownolegly
  // mechanizm (string-injection prosto w kod saveSettings) robiacy to samo - efekt:
  // kazde kliknięcie "Zapisz" wysylalo DWA niezalezne zapytania /save-config (2x
  // zapis KV) i mogło wyslac powitalna wiadomosc Telegram dwukrotnie. Usuniete.

  // Dodaj badge bota w naglowku (tuz przed </div> zamykajacym #hdr-stats)
  const botBadgeHtml = `<div id="bot-status-badge" style="font-size:7.5pt;padding:2px 9px;border-radius:6px;background:rgba(0,229,160,.12);color:var(--green);font-weight:700;white-space:nowrap;margin-left:4px">${cfg.active ? '24h BOT: AKTYWNY' : '24h BOT: OFF'}</div>`;
  html = html.replace('</div>\n</div>\n\n<!-- MAIN -->\n<div id="main">', botBadgeHtml + '\n</div>\n</div>\n\n<!-- MAIN -->\n<div id="main">');

  return html;
}

function redirectHTML(msg) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="refresh" content="2;url=/">
<style>body{background:#020810;color:#00e5a0;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;font-size:1.4em;flex-direction:column;gap:12px;}</style>
</head><body><div>${msg}</div><div style="color:#334d74;font-size:0.5em">Przekierowanie za 2 sekundy...</div></body></html>`;
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': '*'
  };
}

function jsonResp(data, status=200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() }
  });
}
