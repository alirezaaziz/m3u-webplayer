/**
 * Cloudflare Pages Function — same-origin proxy.
 *
 * Why it exists: the site is served over HTTPS (pages.dev is HSTS-preloaded),
 * but many IPTV / Xtream servers are plain HTTP and don't send CORS headers.
 * Browsers block both cases, so the app falls back to this endpoint.
 *
 *   GET /api/proxy?url=<encoded>&kind=playlist   (always enabled)
 *   GET /api/proxy?url=<encoded>&kind=stream     (only if ALLOW_STREAM_PROXY=true)
 *
 * Stream proxying relays video through your Cloudflare account. It is OFF by
 * default — read the README (bandwidth, Cloudflare terms, content liability)
 * before enabling it.
 *
 * Privacy: URLs can contain Xtream credentials, so nothing here logs them and
 * responses are never cached.
 */

const MAX_PLAYLIST_BYTES = 60 * 1024 * 1024; // 60 MB of M3U text is ~200k channels
const UPSTREAM_TIMEOUT_MS = 20_000;
const UPSTREAM_UA = 'VLC/3.0.21 LibVLC/3.0.21';

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail(405, 'Method not allowed');

  // Only serve the app itself, not other websites hot-linking this endpoint.
  const site = request.headers.get('Sec-Fetch-Site');
  if (site && site !== 'same-origin' && site !== 'none') return fail(403, 'Forbidden');

  const self = new URL(request.url);
  const kind = self.searchParams.get('kind') === 'stream' ? 'stream' : 'playlist';
  const streamAllowed = String(env.ALLOW_STREAM_PROXY || '').toLowerCase() === 'true';
  if (kind === 'stream' && !streamAllowed) return fail(403, 'Stream proxy is disabled on this deployment');

  let target;
  try { target = new URL(self.searchParams.get('url') || ''); } catch { return fail(400, 'Invalid url'); }
  if (!/^https?:$/.test(target.protocol)) return fail(400, 'Only http(s) URLs are supported');
  if (isBlockedHost(target.hostname) || target.host === self.host) return fail(400, 'Host not allowed');

  const headers = new Headers({ 'User-Agent': UPSTREAM_UA, Accept: '*/*' });
  const range = request.headers.get('Range');
  if (range && kind === 'stream') headers.set('Range', range);

  let upstream;
  try {
    upstream = await fetch(target.toString(), {
      method: request.method,
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      cf: { cacheTtl: 0, cacheEverything: false },
    });
  } catch (err) {
    return fail(502, err?.name === 'TimeoutError' ? 'Upstream timed out' : 'Upstream unreachable');
  }
  if (!upstream.ok && upstream.status !== 206) return fail(upstream.status === 404 ? 404 : 502, `Upstream returned ${upstream.status}`);

  const finalUrl = upstream.url || target.toString();
  const type = (upstream.headers.get('Content-Type') || '').toLowerCase();

  if (kind === 'playlist') return relayPlaylist(upstream);

  // ── stream mode ──
  if (isHlsManifest(finalUrl, type)) {
    const text = await upstream.text();
    if (text.trimStart().startsWith('#EXTM3U')) {
      return new Response(rewriteManifest(text, finalUrl), {
        headers: baseHeaders({ 'Content-Type': 'application/vnd.apple.mpegurl' }),
      });
    }
    return new Response(text, { status: upstream.status, headers: baseHeaders({ 'Content-Type': type || 'application/octet-stream' }) });
  }

  const out = baseHeaders();
  for (const h of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges']) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

async function relayPlaylist(upstream) {
  const len = Number(upstream.headers.get('Content-Length') || 0);
  if (len > MAX_PLAYLIST_BYTES) return fail(413, 'Playlist too large');

  // Read with a hard cap — Content-Length may be missing or wrong.
  const reader = upstream.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_PLAYLIST_BYTES) { reader.cancel(); return fail(413, 'Playlist too large'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { bytes.set(c, off); off += c.byteLength; }
  const text = new TextDecoder('utf-8').decode(bytes);

  // Refuse anything that isn't a playlist: this endpoint must not become a
  // general-purpose relay for video files.
  const head = text.trimStart().slice(0, 2048);
  if (!(head.startsWith('#EXTM3U') || head.includes('#EXTINF') || /^https?:\/\//i.test(head))) {
    return fail(422, 'Response is not an M3U playlist');
  }
  return new Response(text, { headers: baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }) });
}

function isHlsManifest(url, type) {
  return type.includes('mpegurl') || /\.m3u8?(\?|$)/i.test(new URL(url).pathname);
}

/** Point every URI inside an HLS manifest back through this proxy. */
function rewriteManifest(text, baseUrl) {
  const wrap = (uri) => {
    let abs;
    try { abs = new URL(uri, baseUrl).toString(); } catch { return uri; }
    return `/api/proxy?kind=stream&url=${encodeURIComponent(abs)}`;
  };
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(u)}"`);
    return wrap(t);
  }).join('\n');
}

/** Block loopback, private, link-local and metadata addresses (SSRF hygiene). */
function isBlockedHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.includes(':')) return h === '::' || h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80') || h.startsWith('::ffff:');
  return false;
}

function baseHeaders(extra = {}) {
  // No CORS headers on purpose: the app calls this same-origin only.
  return new Headers({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  });
}

function fail(status, message) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: baseHeaders({ 'Content-Type': 'application/json' }),
  });
}
