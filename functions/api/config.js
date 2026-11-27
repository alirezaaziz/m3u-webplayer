/** Tells the client which server-side features this deployment has enabled. */
export function onRequestGet({ env }) {
  return Response.json(
    { proxy: true, streamProxy: String(env.ALLOW_STREAM_PROXY || '').toLowerCase() === 'true' },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
