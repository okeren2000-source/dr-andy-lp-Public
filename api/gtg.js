// Google tag gateway for advertisers: serves the Google tag and its
// measurement requests from this site's own domain under /metrics/.
// vercel.json rewrites /metrics/* here; this forwards to Google's gateway
// endpoint, adding the visitor-location headers it requires.

export const config = { runtime: 'edge' };

const TAG_ID = 'AW-949603285';
const MEASUREMENT_PATH = '/metrics/';
const UPSTREAM = `https://${TAG_ID}.fps.goog`;
const PATH_PARAM = '__gtg_path';

// Request headers that must not be passed upstream.
const DROP_REQUEST_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding',
  'forwarded', 'x-real-ip',
]);

// Response headers that no longer apply once fetch() has decoded the body.
const DROP_RESPONSE_HEADERS = new Set([
  'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'set-cookie',
]);

// The tag file is about 270 KB and the same for everyone in a country, so the CDN
// keeps a copy for as long as Google lets a browser keep it. Everything else
// under /metrics/ is a visitor's own measurement request and is never stored.
const SCRIPT_PATH = 'gtag/js';
const SCRIPT_CDN_SECONDS = 900;

export default async function handler(request) {
  const incoming = new URL(request.url);
  const subPath = incoming.searchParams.get(PATH_PARAM) || '';
  incoming.searchParams.delete(PATH_PARAM);
  // Vercel also passes the rewrite's own "path" value along; it is not Google's.
  if (incoming.searchParams.get('path') === subPath) incoming.searchParams.delete('path');
  const query = incoming.searchParams.toString();
  const target = `${UPSTREAM}${MEASUREMENT_PATH}${subPath}${query ? `?${query}` : ''}`;

  const isScript = request.method === 'GET' && subPath === SCRIPT_PATH;

  const headers = new Headers();
  for (const [name, value] of request.headers) {
    const n = name.toLowerCase();
    // A shared copy must not be built from one visitor's cookies.
    if (isScript && (n === 'cookie' || n === 'referer' || n === 'if-none-match' || n === 'if-modified-since')) continue;
    if (DROP_REQUEST_HEADERS.has(n) || n.startsWith('x-vercel-') || n.startsWith('x-forwarded-')) continue;
    headers.set(name, value);
  }

  const clientIp = request.headers.get('x-real-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
  if (clientIp) headers.set('X-Forwarded-For', clientIp);

  const country = request.headers.get('x-vercel-ip-country');
  const region = request.headers.get('x-vercel-ip-country-region');
  if (country) headers.set('X-Forwarded-Country', country);
  if (region && !isScript) headers.set('X-Forwarded-Region', region);

  const hasBody = !['GET', 'HEAD'].includes(request.method);
  const upstreamRes = await fetch(target, {
    method: request.method,
    headers,
    body: hasBody ? await request.arrayBuffer() : undefined,
    redirect: 'manual',
  });

  const resHeaders = new Headers();
  for (const [name, value] of upstreamRes.headers) {
    if (!DROP_RESPONSE_HEADERS.has(name.toLowerCase())) resHeaders.set(name, value);
  }
  const cookies = upstreamRes.headers.getSetCookie ? upstreamRes.headers.getSetCookie() : [];
  const isJs = (upstreamRes.headers.get('content-type') || '').includes('javascript');
  if (isScript && upstreamRes.status === 200 && isJs) {
    resHeaders.set('Vercel-CDN-Cache-Control', `max-age=${SCRIPT_CDN_SECONDS}`);
    resHeaders.set('Vary', 'Accept-Encoding, X-Vercel-IP-Country');
  } else {
    for (const c of cookies) resHeaders.append('set-cookie', c);
  }

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: resHeaders,
  });
}
