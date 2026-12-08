// SwingAI Bot 24/7 — Cloudflare Worker — REVOLUT X VERSION
// Multi-TF (Daily+4H+1H), NB+GBM+QL, PATTERNS, Kelly, ATR-TP/SL, CORR, OBI
// Market data: Kraken public API (Gate.io/Binance/Bybit blokuja CF Workers) | Execution: Revolut X (Ed25519)

// TEMPORARY RESTORE - full live price version is in local artifacts/swingai_worker.js
// Deploy the local version to Cloudflare Worker for live prices on /status and /state-public
export default {
  async fetch(request, env, ctx) {
    return new Response(JSON.stringify({ error: 'Deploy full swingai_worker.js from artifacts for live prices' }), { status: 503, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
  },
  async scheduled(event, env, ctx) {
    // no-op until full deploy
  }
};
