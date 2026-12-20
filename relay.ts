// Suno relay para o site estático (GitHub Pages).
// Entry point do Deno Deploy: https://<app>.deno.dev
// - POST /rights  -> repassa para studio-api-prod.suno.com/api/mango/rights
// - GET  /clip/:id -> repassa para studio-api-prod.suno.com/api/clip/:id
const SUNO = 'https://studio-api-prod.suno.com';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  const url = new URL(req.url);

  if (req.method === 'POST' && (url.pathname === '/' || url.pathname === '/rights')) {
    const body = await req.text();
    const r = await fetch(`${SUNO}/api/mango/rights`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    return new Response(await r.text(), {
      status: r.status,
      headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  }

  const clip = url.pathname.match(/^\/clip\/([0-9a-f-]{36})$/i);
  if (clip) {
    const r = await fetch(`${SUNO}/api/clip/${clip[1]}`);
    return new Response(await r.text(), {
      status: r.status,
      headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  }

  // GET /resolve/<url> — resolve share links (suno.com/s/...) seguindo redirects
  const share = url.pathname.match(/^\/resolve\/(.+)$/);
  if (share) {
    const target = decodeURIComponent(share[1]);
    const r = await fetch(target, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const html = await r.text();
    const m = html.match(/suno\.com\/song\/([0-9a-f-]{36})/i) || html.match(/"id":"([0-9a-f-]{36})"/);
    return new Response(JSON.stringify({ clipId: m ? m[1] : null, finalUrl: r.url }), {
      headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  }

  return new Response('suno-relay ok', { headers: CORS });
});