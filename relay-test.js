// Relay local de teste (mesma lógica do relay.ts)
const http = require('http');
const SUNO = 'https://studio-api-prod.suno.com';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (req.method === 'POST' && (u.pathname === '/rights' || u.pathname === '/')) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const r = await fetch(`${SUNO}/api/mango/rights`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      const t = await r.text();
      res.writeHead(r.status, { ...CORS, 'Content-Type': 'application/json' });
      res.end(t);
    });
    return;
  }
  const clip = u.pathname.match(/^\/clip\/([0-9a-f-]{36})$/i);
  if (clip) {
    const r = await fetch(`${SUNO}/api/clip/${clip[1]}`);
    const t = await r.text();
    res.writeHead(r.status, { ...CORS, 'Content-Type': 'application/json' });
    return res.end(t);
  }
  const share = u.pathname.match(/^\/resolve\/(.+)$/);
  if (share) {
    const r = await fetch(decodeURIComponent(share[1]), { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const html = await r.text();
    const m = html.match(/suno\.com\/song\/([0-9a-f-]{36})/i) || html.match(/"id":"([0-9a-f-]{36})"/);
    res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ clipId: m ? m[1] : null, finalUrl: r.url }));
  }
  res.writeHead(200, CORS);
  res.end('relay ok');
}).listen(3001, () => console.log('relay on 3001'));