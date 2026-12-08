// FULL worker: https://raw.githubusercontent.com/tomekfalek-cyber/swingai-bot/cff59b5b9b3e1379c8bd9ee4e83d60f5e2561038/worker_bot.js
// Patched (live prices): use artifacts/worker_bot.js from Grok session or upload via GitHub web
export default { async fetch() { return new Response(JSON.stringify({ error: 'Deploy full worker_bot.js', help: 'https://raw.githubusercontent.com/tomekfalek-cyber/swingai-bot/cff59b5b9b3e1379c8bd9ee4e83d60f5e2561038/worker_bot.js' }), { status: 503, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }); } };
