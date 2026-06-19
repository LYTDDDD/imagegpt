// Cloudflare Worker 代理 — 部署到 Cloudflare Workers 即可
// 浏览器 → Worker → api.web3tok3ns.com（绕过 CORS + TLS 指纹拦截）

const TARGET = 'https://api.web3tok3ns.com';

export default {
  async fetch(request) {
    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(),
      });
    }

    const url = new URL(request.url);
    const targetUrl = `${TARGET}${url.pathname}${url.search}`;

    // Forward headers, remove browser-specific ones
    const headers = new Headers(request.headers);
    headers.delete('cf-connecting-ip');
    headers.delete('cf-ipcountry');
    headers.delete('cf-ray');
    headers.delete('cf-visitor');
    headers.delete('origin');
    headers.delete('referer');

    try {
      const response = await fetch(targetUrl, {
        method: request.method,
        headers: headers,
        body: request.method !== 'GET' && request.method !== 'HEAD' ? request.body : undefined,
      });

      // Clone response and add CORS headers
      const newResponse = new Response(response.body, response);
      for (const [key, value] of corsHeaders()) {
        newResponse.headers.set(key, value);
      }
      return newResponse;
    } catch (err) {
      return new Response(JSON.stringify({ error: { message: `Worker proxy error: ${err.message}` } }), {
        status: 502,
        headers: { 'Content-Type': 'application/json', ...Object.fromEntries(corsHeaders()) },
      });
    }
  },
};

function corsHeaders() {
  return new Headers([
    ['Access-Control-Allow-Origin', '*'],
    ['Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS'],
    ['Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept'],
    ['Access-Control-Max-Age', '86400'],
  ]);
}
