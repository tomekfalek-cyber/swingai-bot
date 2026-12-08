// SwingAI Bot 24/7 — Cloudflare Worker — REVOLUT X VERSION
// SWINGAI_LIVE_V2 — live prices on /status+/state-public+/prices | swing multi-TF
// Multi-TF (Daily+4H+1H), NB+GBM+QL, PATTERNS, Kelly, ATR-TP/SL, CORR, OBI
// Market data: Kraken public API (Gate.io/Binance/Bybit blokuja CF Workers) | Execution: Revolut X (Ed25519)

const PAIRS = ['XBTUSDT','ETHUSDT','SOLUSDT','XRPUSDT','DOGEUSDT','ADAUSDT','AVAXUSDT','LINKUSDT'];
const FEE   = 0.002;
const TIMEOUT_MS = 7 * 24 * 3600000;

const CORR_GROUPS = [
  ['XBTUSDT'],
  ['ETHUSDT'],
  ['SOLUSDT','AVAXUSDT'],
  ['XRPUSDT','ADAUSDT'],
  ['DOGEUSDT'],
  ['LINKUSDT']
];

const PAIR_PARAMS_DEFAULT = {
  'XBTUSDT':  { tp:0.10, sl:0.04, minScore:62 },
  'ETHUSDT':  { tp:0.12, sl:0.05, minScore:60 },
  'SOLUSDT':  { tp:0.14, sl:0.06, minScore:58 },
  'XRPUSDT':  { tp:0.15, sl:0.06, minScore:58 },
  'DOGEUSDT': { tp:0.18, sl:0.07, minScore:60 },
  'ADAUSDT':  { tp:0.14, sl:0.06, minScore:58 },
  'AVAXUSDT': { tp:0.14, sl:0.06, minScore:58 },
  'LINKUSDT': { tp:0.14, sl:0.06, minScore:58 }
};

const REVX_BASE = 'https://revx.revolut.com/api/1.0';

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runBotCycle(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS')
      return new Response(null, { status: 204, headers: corsHeaders() });

    const AUTH_SECRET = env.AUTH_SECRET || 'swingai-revolut-2024';
    const authHeader  = request.headers.get('Authorization') || '';
    const authParam   = url.searchParams.get('auth') || '';
    const isAuth = authHeader === 'Bearer ' + AUTH_SECRET || authParam === AUTH_SECRET;
    const publicPaths = ['/', '/state-public', '/market', '/prices'];
    if (!isAuth && !publicPaths.includes(url.pathname)) {
      return new Response('Unauthorized', { status: 401, headers: corsHeaders() });
    }

    if (url.pathname === '/') {
      return new Response(
        '<meta http-equiv="refresh" content="0;url=https://tomekfalek-cyber.github.io/swingai-bot/">',
        { headers: { 'Content-Type': 'text/html', ...corsHeaders() } }
      );
    }

    if (url.pathname === '/state-public') {
      const cfg   = await getConfig(env);
      let state = await getState(env);
      await enrichStateLivePrices(state);
      const pub = {
        active: cfg.active || false,
        mode: cfg.mode || 'paper',
        exchange: 'Revolut X',
        paperBalance: state.paperBalance || 0,
        liveBalance: state.liveBalance || null,
        dailyPnl: state.dailyPnl || 0,
        positions: state.positions || [],
        trades: (state.trades || []).slice(0, 50),
        lastSigs: state.lastSigs || [],
        lastCycle: state.lastCycle || null,
        iter: state.iter || 0,
        lastFG: state.lastFG || null,
        log: (state.log || []).slice(0, 30),
        stats: state.stats || null,
        ensembleW: state.ensembleW || null,
        peakBalance: state.peakBalance || 0,
        drawdownBlock: (state.drawdownBlock || 0) > Date.now(),
        gbmAccuracyOOS: (state.gbm && state.gbm.accuracyOOS) || null,
        livePrices: state.livePrices || null,
        livePricesTs: state.livePricesTs || null
      };
      return jsonResp(pub);
    }

    if (url.pathname === '/status') {
      const cfg   = await getConfig(env);
      let state = await getState(env);
      await enrichStateLivePrices(state);
      const safeCfg = { ...cfg, revxApiKey: cfg.revxApiKey ? '***' : '', revxPrivKey: cfg.revxPrivKey ? '***' : '', tgToken: cfg.tgToken ? '***' : '' };
      return jsonResp({ config: safeCfg, state, livePricesTs: state.livePricesTs || null });
    }

    if (url.pathname === '/prices') {
      const tickers = await fetchLiveTickers(PAIRS);
      return jsonResp({ ts: Date.now(), prices: tickers, pairs: PAIRS });
    }

    if (url.pathname === '/run') {
      const cfg = await getConfig(env);
      if (!cfg.active)
        return new Response(redirectHTML('Bot nieaktywny'), { headers: {'Content-Type':'text/html;charset=utf-8'} });
      ctx.waitUntil(runBotCycle(env));
      return new Response(redirectHTML('Skan uruchomiony!'), { headers: {'Content-Type':'text/html;charset=utf-8'} });
    }

    if (url.pathname === '/start-paper') {
      const cfg = defaultConfig();
      cfg.active = true; cfg.mode = 'paper'; cfg.startedAt = Date.now();
      await env.SWINGAI_REVOLUT_KV.put('config', JSON.stringify(cfg));
      await env.SWINGAI_REVOLUT_KV.put('state', JSON.stringify(defaultState()));
      ctx.waitUntil(runBotCycle(env));
      return new Response(redirectHTML('Bot PAPER uruchomiony!'), { headers: {'Content-Type':'text/html;charset=utf-8'} });
    }

    if (url.pathname === '/stop') {
      const cfg = await getConfig(env);
      cfg.active = false;
      await env.SWINGAI_REVOLUT_KV.put('config', JSON.stringify(cfg));
      return new Response(redirectHTML('Bot zatrzymany'), { headers: {'Content-Type':'text/html;charset=utf-8'} });
    }

    if (url.pathname === '/market') {
      const path = url.searchParams.get('path') || '';
      const qs   = url.searchParams.get('qs') || '';
      const allowed = ['/0/public/OHLC', '/0/public/Ticker', '/0/public/Depth'];
      if (!allowed.includes(path.split('?')[0])) {
        return new Response('Forbidden', { status: 403, headers: corsHeaders() });
      }
      try {
        const krakenUrl = 'https://api.kraken.com' + path + (qs ? '?' + qs : '');
        const r = await fetchWithTimeout(krakenUrl, 8000, { headers: { 'User-Agent': 'SwingAI/1.1' } });
        const body = await r.text();
        return new Response(body, { status: r.status, headers: { 'Content-Type': 'application/json', ...corsHeaders() } });
      } catch(e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders() } });
      }
    }

    return new Response('SwingAI LIVE_V2 Worker OK', { headers: corsHeaders() });
  }
};

function fetchWithTimeout(url, ms, opts) {
  ms = ms || 8000;
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal, ...(opts || {}) }).finally(() => clearTimeout(tid));
}

function binanceSym(sym) {
  return String(sym || '').replace(/^XBT/, 'BTC').replace(/USDT$/, 'USDT');
}

async function fetchLiveTickers(syms) {
  const list = (syms && syms.length) ? syms.slice() : PAIRS.slice();
  const out = {};
  const now = Date.now();
  try {
    const pairQ = list.join(',');
    const r = await fetchWithTimeout(
      'https://api.kraken.com/0/public/Ticker?pair=' + encodeURIComponent(pairQ),
      7000,
      { headers: { 'User-Agent': 'SwingAI/1.1' } }
    );
    if (r.ok) {
      const d = await r.json();
      if (!d.error || !d.error.length) {
        const res = d.result || {};
        for (const sym of list) {
          let row = res[sym];
          if (!row) {
            const base = sym.replace('USDT','').replace('XBT','XBT');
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
        const bs = binanceSym(sym);
        const r = await fetchWithTimeout(
          'https://api.binance.com/api/v3/ticker/price?symbol=' + encodeURIComponent(bs),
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
  const still = list.filter(s => !out[s]);
  for (const sym of still) {
    try {
      const base = binanceSym(sym).replace('USDT', '');
      const r = await fetchWithTimeout('https://api.coinbase.com/v2/prices/' + base + '-USD/spot', 4000);
      if (!r.ok) continue;
      const d = await r.json();
      const px = +((d.data && d.data.amount) || 0);
      if (px > 0) out[sym] = { px: px, src: 'coinbase', ts: now };
    } catch (e3) {}
  }
  return out;
}

async function getLastPrice(sym) {
  const batch = await fetchLiveTickers([sym]);
  if (batch[sym] && batch[sym].px > 0) return batch[sym].px;
  const r = await fetchWithTimeout('https://api.kraken.com/0/public/Ticker?pair=' + sym, 7000, { headers: { 'User-Agent': 'SwingAI/1.1' } });
  if (!r.ok) throw new Error('getPrice HTTP ' + r.status);
  const d = await r.json();
  if (d.error && d.error.length > 0) throw new Error('getPrice Kraken: ' + d.error[0]);
  const key = Object.keys(d.result || {})[0];
  if (!key) throw new Error('getPrice: brak danych ' + sym);
  return +d.result[key].c[0];
}

async function enrichStateLivePrices(state) {
  try {
    const syms = new Set(PAIRS);
    (state.positions || []).forEach(p => { if (p && p.sym) syms.add(p.sym); });
    (state.lastSigs || []).forEach(s => { if (s && s.sym) syms.add(s.sym); });
    const tickers = await fetchLiveTickers([...syms]);
    const now = Date.now();
    if (state.lastSigs && state.lastSigs.length) {
      state.lastSigs = state.lastSigs.map(s => {
        const t = tickers[s.sym];
        if (t && t.px > 0) return { ...s, price: t.px, priceSrc: t.src, priceTs: t.ts };
        return s;
      });
    }
    if (state.positions && state.positions.length) {
      state.positions = state.positions.map(p => {
        const t = tickers[p.sym];
        if (t && t.px > 0) {
          const cp = t.px;
          const highP = Math.max(p.highP || cp, cp);
          return { ...p, cp, highP, priceSrc: t.src, priceTs: t.ts };
        }
        return p;
      });
    }
    state.livePrices = {};
    Object.keys(tickers).forEach(k => { state.livePrices[k] = tickers[k]; });
    state.livePricesTs = now;
  } catch (e) {
    state.livePricesError = String(e.message || e);
  }
  return state;
}

async function getConfig(env) {
  try { const c = await env.SWINGAI_REVOLUT_KV.get('config'); return c ? JSON.parse(c) : defaultConfig(); }
  catch(e) { return defaultConfig(); }
}
async function getState(env) {
  try { const s = await env.SWINGAI_REVOLUT_KV.get('state'); return s ? JSON.parse(s) : defaultState(); }
  catch(e) { return defaultState(); }
}

function defaultConfig() {
  return {
    active: false, mode: 'paper',
    tp: 0.12, sl: 0.05, trail: 0.06,
    maxPos: 4, posSize: 15, riskPct: 2,
    paperBalance: 1000, minScore: 58, fgMin: 20,
    revxApiKey: '', revxPrivKey: '',
    tgToken: '', tgChat: ''
  };
}

function defaultState() {
  return {
    positions: [], trades: [], log: [], iter: 0,
    dailyPnl: 0, dailyStartBalance: 0, dailyDate: '',
    paperBalance: 1000, liveBalance: null,
    consLoss: 0, globalBlockUntil: 0, cooldown: {},
    lastCycle: null, lastFG: { val: 50, label: 'Neutral', ts: 0 },
    lastSigs: [],
    nb: null, gbm: null, ql: null, ensembleW: null,
    pairParams: {}, adaptiveMinScore: 58,
    peakBalance: 0, peakBalanceMode: 'paper',
    drawdownBlock: 0, stats: null,
    lastGbmRefit: 0
  };
}

function addLog(state, msg, type='info') {
  state.log = [{ ts: new Date().toISOString(), msg, type }, ...(state.log||[])].slice(0, 60);
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization'
  };
}

function jsonResp(data, status=200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() }
  });
}

function redirectHTML(msg) {
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="2;url=/"></head><body style="background:#020810;color:#00e5a0;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;font-size:1.4em">' + msg + '</body></html>';
}

// STUB cycle — full AI cycle requires complete deploy from artifacts
async function runBotCycle(env) {
  const cfg = await getConfig(env);
  if (!cfg.active) return;
  const state = await getState(env);
  state.iter = (state.iter || 0) + 1;
  addLog(state, '--- Skan #' + state.iter + ' (LIVE_V2 prices) ---');
  try {
    await enrichStateLivePrices(state);
    // Minimal signal refresh from live prices so UI is not empty
    const sigs = [];
    for (const sym of PAIRS) {
      const t = (state.livePrices || {})[sym];
      if (t && t.px > 0) {
        sigs.push({ sym, score: 0, finalProb: 0, price: t.px, priceSrc: t.src, trend: 'FLAT', buy: false, why: ['live price only — full AI on next full deploy'] });
      }
    }
    state.lastSigs = sigs;
    state.lastCycle = Date.now();
  } catch (e) {
    addLog(state, 'cycle err: ' + e.message, 'err');
  }
  try {
    await env.SWINGAI_REVOLUT_KV.put('state', JSON.stringify(state));
  } catch (e2) {}
}
