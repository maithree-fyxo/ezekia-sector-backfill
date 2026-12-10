/**
 * Cloudflare Worker: CORS proxy for the Ezekia API.
 * Only needed if Ezekia blocks requests made directly from the browser.
 *
 * Set an environment variable ALLOWED_ORIGINS to your GitHub Pages origin,
 * e.g. https://your-org.github.io  (comma-separate several). Requests from any
 * other origin are refused, so this is not an open proxy.
 *
 * The worker stores nothing: it forwards the Authorization header you send
 * to https://ezekia.com/api and returns the response.
 */
const UPSTREAM = 'https://ezekia.com/api';

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const ok = allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': ok ? origin : 'null',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: ok ? 204 : 403, headers: cors });
    if (!ok) return new Response('Origin not allowed', { status: 403, headers: cors });

    const url = new URL(request.url);
    const target = UPSTREAM + url.pathname + url.search;
    const headers = new Headers();
    for (const h of ['Authorization', 'Content-Type', 'Accept']) {
      const v = request.headers.get(h);
      if (v) headers.set(h, v);
    }
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body: ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer(),
    });
    const out = new Headers(cors);
    out.set('Content-Type', upstream.headers.get('Content-Type') || 'application/json');
    const ra = upstream.headers.get('Retry-After');
    if (ra) { out.set('Retry-After', ra); out.set('Access-Control-Expose-Headers', 'Retry-After'); }
    return new Response(upstream.body, { status: upstream.status, headers: out });
  },
};
