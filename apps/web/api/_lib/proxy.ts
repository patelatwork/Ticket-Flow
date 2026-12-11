/**
 * Vercel Function proxy to the API: the production equivalent of nginx.conf and the Vite dev
 * proxy. The browser only ever talks to the Vercel origin, so the refresh cookie stays
 * first-party and no CORS is needed.
 *
 * vercel.json rewrites /api/* and /admin/queues/* to /api/proxy?__upstream=<path on the API>.
 * Lives in api/_lib: files under an underscore folder are not deployed as functions.
 */
export interface ProxyEnv {
  /** The API's public origin, e.g. https://ticketflow-api.onrender.com (no trailing slash needed). */
  API_ORIGIN?: string | undefined;
}

/** Query parameter carrying the upstream path; set by the rewrites in vercel.json. */
export const UPSTREAM_PARAM = '__upstream';

/** The API scopes its refresh cookie to /auth; in the browser that path is /api/auth. */
export function rewriteCookiePath(cookie: string): string {
  return cookie.replace(/;\s*Path=\/auth(?=;|$)/i, '; Path=/api/auth');
}

/** Absolute redirects to the API origin are mapped back onto the public origin. */
export function rewriteLocation(location: string, apiOrigin: string, publicOrigin: string, prefix: string): string {
  return location.startsWith(apiOrigin) ? publicOrigin + prefix + location.slice(apiOrigin.length) : location;
}

/**
 * Where the request goes on the API, and the browser-side prefix to restore on redirects.
 * Bull Board lives at /admin/queues on both sides; everything else sits under /api in the browser.
 */
export function resolveUpstream(url: URL): { path: string; search: string; prefix: string } {
  const params = new URLSearchParams(url.search);
  const fromRewrite = params.get(UPSTREAM_PARAM);
  params.delete(UPSTREAM_PARAM);
  // Without the rewrite (someone opened /api/proxy directly) the path is the request's own.
  let path = fromRewrite ?? url.pathname.replace(/^\/api(?=\/|$)/, '');
  if (!path.startsWith('/')) path = `/${path}`;
  const search = params.size > 0 ? `?${params.toString()}` : '';
  const prefix = path === '/admin/queues' || path.startsWith('/admin/queues/') ? '' : '/api';
  return { path, search, prefix };
}

// Hop-by-hop or recomputed by fetch; forwarding them breaks the upstream request or response.
const DROP_REQUEST_HEADERS = ['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding'];
// Node's fetch decompresses the body but keeps these headers, which would make the browser
// decode the body a second time.
const DROP_RESPONSE_HEADERS = ['content-encoding', 'content-length', 'transfer-encoding', 'connection'];

/** Forwards the request to API_ORIGIN. Responses are streamed, so Server-Sent Events pass through. */
export async function proxy(request: Request, env: ProxyEnv): Promise<Response> {
  const apiOrigin = env.API_ORIGIN?.replace(/\/+$/, '');
  if (!apiOrigin) {
    return Response.json(
      { error: { code: 'PROXY_NOT_CONFIGURED', message: 'API_ORIGIN is not set for this Vercel project' } },
      { status: 500 },
    );
  }

  const url = new URL(request.url);
  const { path, search, prefix } = resolveUpstream(url);
  const publicHost = request.headers.get('x-forwarded-host') ?? url.host;

  const headers = new Headers(request.headers);
  for (const name of DROP_REQUEST_HEADERS) headers.delete(name);
  headers.set('accept-encoding', 'identity');
  // Vercel sets x-real-ip itself; overwrite rather than append so the client cannot choose the
  // IP the API rate-limits on.
  const clientIp = request.headers.get('x-real-ip');
  if (clientIp) headers.set('x-forwarded-for', clientIp);
  else headers.delete('x-forwarded-for');
  headers.set('x-forwarded-proto', 'https');
  headers.set('x-forwarded-host', publicHost);

  // Request bodies are buffered (the API caps JSON at 100 kB): byte-exact for webhook
  // signatures. Responses stay streamed.
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const upstream = await fetch(apiOrigin + path + search, {
    method: request.method,
    headers,
    body: hasBody ? await request.arrayBuffer() : null,
    redirect: 'manual',
  });

  const out = new Headers(upstream.headers);
  for (const name of DROP_RESPONSE_HEADERS) out.delete(name);
  const cookies = upstream.headers.getSetCookie();
  if (cookies.length > 0) {
    out.delete('set-cookie');
    for (const cookie of cookies) out.append('set-cookie', rewriteCookiePath(cookie));
  }
  const location = upstream.headers.get('location');
  if (location) out.set('location', rewriteLocation(location, apiOrigin, `https://${publicHost}`, prefix));
  // Keep any CDN in front from buffering Server-Sent Events.
  if (out.get('content-type')?.startsWith('text/event-stream')) out.set('x-accel-buffering', 'no');

  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
}
