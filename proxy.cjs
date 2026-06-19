// CORS proxy + static file server for dalle.html
// Usage:  node proxy.cjs  ->  listens on http://localhost:5502
// Open:   http://localhost:5502/dalle.html
//
// Uses HTTP/2 + PING keepalive to avoid proxy 40s idle timeout

const http = require('http');
const http2 = require('http2');
const fs = require('fs');
const path = require('path');
const net = require('net');
const tls = require('tls');

const PORT = 5502;
const TARGET = 'https://api.web3tok3ns.com';
const STATIC_DIR = __dirname;

// --- Auto-detect local proxy ---
const PROXY_CANDIDATES = [
  { host: '127.0.0.1', port: 7890 },
  { host: '127.0.0.1', port: 7891 },
  { host: '127.0.0.1', port: 1080 },
  { host: '127.0.0.1', port: 10809 },
];

let upstreamProxy = null;

async function detectProxy() {
  for (const p of PROXY_CANDIDATES) {
    try {
      await new Promise((resolve, reject) => {
        const s = net.createConnection(p.port, p.host, () => { s.destroy(); resolve(); });
        s.on('error', reject);
        s.setTimeout(1500, () => { s.destroy(); reject(new Error('timeout')); });
      });
      console.log(`  Found local proxy: ${p.host}:${p.port}`);
      return p;
    } catch {}
  }
  return null;
}

// --- MIME ---
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.webp': 'image/webp',
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS, PATCH',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Max-Age': '86400',
};

// --- Static file serving ---
function serveStatic(req, res) {
  let filePath = path.join(STATIC_DIR, req.url === '/' ? 'dalle.html' : req.url);
  filePath = path.resolve(filePath);

  if (!filePath.startsWith(STATIC_DIR)) {
    res.writeHead(403); return res.end('Forbidden');
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404); return res.end('Not Found');
  }

  const ext = path.extname(filePath).toLowerCase();
  const ct = MIME[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': ct });
  fs.createReadStream(filePath).pipe(res);
}

// --- HTTP CONNECT tunnel ---
function createTunnel(targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: upstreamProxy.host,
      port: upstreamProxy.port,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
    });

    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        reject(new Error(`CONNECT failed: ${res.statusCode}`));
        socket.destroy();
        return;
      }
      socket.setKeepAlive(true, 10000);
      resolve(socket);
    });

    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy();
      reject(new Error('CONNECT timeout'));
    });
    req.end();
  });
}

// --- Proxy request using HTTP/2 + PING keepalive ---
function proxyRequest(req, res) {
  const targetUrl = new URL(req.url, TARGET);
  const targetHost = targetUrl.hostname;
  const targetPort = 443;

  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);

  function sendProxyError(statusCode, code, message) {
    if (res.writableEnded) return;
    if (!res.headersSent) {
      res.writeHead(statusCode, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
    }
    res.end(JSON.stringify({ error: { code, message } }));
  }

  // Collect the full request body
  const bodyChunks = [];
  req.on('data', chunk => bodyChunks.push(chunk));
  req.on('end', () => {
    const reqBody = Buffer.concat(bodyChunks);

    try {
      // Build forwarded headers
      const fwdHeaders = {};
      const skipHeaders = new Set(['host', 'connection', 'accept-encoding', 'transfer-encoding', 'content-length']);
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i];
        if (!skipHeaders.has(key.toLowerCase())) {
          fwdHeaders[key] = req.rawHeaders[i + 1];
        }
      }
      if (!fwdHeaders['User-Agent']) {
        fwdHeaders['User-Agent'] = 'node-fetch';
      }

      const reqPath = targetUrl.pathname + targetUrl.search;
      console.log(`  -> ${req.method} ${reqPath}, body ${(reqBody.length/1024).toFixed(1)}KB`);

      if (upstreamProxy) {
        // HTTP/2 + PING keepalive through CONNECT tunnel
        createTunnel(targetHost, targetPort).then(tunnelSocket => {
          console.log('  Tunnel established, starting H2+PING...');

          const tlsSock = tls.connect({
            socket: tunnelSocket,
            servername: targetHost,
            rejectUnauthorized: false,
            ALPNProtocols: ['h2'],
          });

          const session = http2.connect(`https://${targetHost}`, {
            createConnection: () => tlsSock,
          });

          // PING every 10s to keep the proxy tunnel alive
          const pingInterval = setInterval(() => {
            session.ping((err) => {
              if (err) console.log('  PING failed:', err.message);
            });
          }, 10000);

          session.on('error', (err) => {
            console.error('  H2 session error:', err.message);
            clearInterval(pingInterval);
            sendProxyError(502, 'h2_error', err.message);
            tunnelSocket.destroy();
          });

          const startTime = Date.now();

          // Build H2 headers
          const h2Headers = {
            ':method': req.method,
            ':path': reqPath,
            ':authority': targetHost,
            'accept': 'application/json',
            'user-agent': fwdHeaders['User-Agent'] || 'node-fetch',
          };

          // Copy forwarded headers to H2 format
          for (const [key, value] of Object.entries(fwdHeaders)) {
            const lower = key.toLowerCase();
            if (!['host', 'connection', 'accept-encoding', 'transfer-encoding', 'content-length'].includes(lower)) {
              h2Headers[key.toLowerCase()] = value;
            }
          }

          const h2Req = session.request(h2Headers);

          if (reqBody.length > 0) h2Req.write(reqBody);
          h2Req.end();

          const chunks = [];

          h2Req.on('response', (headers) => {
            const status = headers[':status'];
            console.log(`  <- H2 ${status}, ${(Date.now() - startTime) / 1000}s`);
          });

          h2Req.on('data', (chunk) => chunks.push(chunk));

          h2Req.on('end', () => {
            clearInterval(pingInterval);
            const body = Buffer.concat(chunks);
            const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
            console.log(`  <- Done: ${body.length} bytes, ${elapsed}s`);

            try {
              const json = JSON.parse(body.toString());
              const statusCode = json.error ? (json.error.code === 'rate_limit_error' ? 429 : 400) : 200;
              const h = { ...CORS, 'Content-Type': 'application/json; charset=utf-8' };
              h['content-length'] = String(body.length);
              if (!res.headersSent) {
                res.writeHead(statusCode, h);
              }
              res.end(body);
            } catch (e) {
              sendProxyError(502, 'parse_error', e.message);
            }

            session.close();
            tunnelSocket.destroy();
          });

          h2Req.on('error', (err) => {
            clearInterval(pingInterval);
            console.error('  H2 request error:', err.message);
            sendProxyError(502, 'h2_request_error', err.message);
            session.close();
            tunnelSocket.destroy();
          });

          // 600s timeout (4K images can take 5+ minutes)
          setTimeout(() => {
            clearInterval(pingInterval);
            h2Req.destroy();
            session.close();
            tunnelSocket.destroy();
            sendProxyError(504, 'timeout', 'Request timeout 600s');
          }, 600000);

        }).catch(err => {
          console.error('  Tunnel error:', err.message);
          sendProxyError(502, 'tunnel_error', err.message);
        });

      } else {
        // Direct connection (no proxy) - use HTTP/2
        const tlsSock = tls.connect({
          host: targetHost,
          port: targetPort,
          servername: targetHost,
          rejectUnauthorized: false,
          ALPNProtocols: ['h2'],
        });

        const session = http2.connect(`https://${targetHost}`, {
          createConnection: () => tlsSock,
        });

        const h2Headers = {
          ':method': req.method,
          ':path': reqPath,
          ':authority': targetHost,
          'accept': 'application/json',
          'user-agent': 'node-fetch',
        };

        for (const [key, value] of Object.entries(fwdHeaders)) {
          const lower = key.toLowerCase();
          if (!['host', 'connection', 'accept-encoding', 'transfer-encoding', 'content-length'].includes(lower)) {
            h2Headers[key.toLowerCase()] = value;
          }
        }

        const h2Req = session.request(h2Headers);
        if (reqBody.length > 0) h2Req.write(reqBody);
        h2Req.end();

        const chunks = [];
        h2Req.on('response', (headers) => {
          console.log(`  <- H2 ${headers[':status']} (direct)`);
        });
        h2Req.on('data', (chunk) => chunks.push(chunk));
        h2Req.on('end', () => {
          const body = Buffer.concat(chunks);
          try {
            const json = JSON.parse(body.toString());
            const statusCode = json.error ? 400 : 200;
            if (!res.headersSent) {
              res.writeHead(statusCode, { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'content-length': String(body.length) });
            }
            res.end(body);
          } catch (e) {
            sendProxyError(502, 'parse_error', e.message);
          }
          session.close();
        });
        h2Req.on('error', (err) => {
          sendProxyError(502, 'h2_error', err.message);
          session.close();
        });
      }

    } catch (err) {
      console.error('  Proxy error:', err.message);
      sendProxyError(502, 'proxy_error', err.message);
    }
  });
}

// --- Route ---
const API_PREFIX = '/v1/';

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  if (req.url.startsWith(API_PREFIX)) {
    return proxyRequest(req, res);
  }

  serveStatic(req, res);
});

// Disable all timeouts - image generation can take 60-120s
server.timeout = 0;
server.keepAliveTimeout = 0;
server.headersTimeout = 0;
server.requestTimeout = 0;

// --- Start ---
(async () => {
  console.log('Detecting local proxy...');
  upstreamProxy = await detectProxy();

  server.listen(PORT, () => {
    console.log('=========================================');
    console.log(`  Proxy + Static server running!`);
    console.log(`  Open: http://localhost:${PORT}/dalle.html`);
    console.log(`  API proxy: /v1/* -> ${TARGET}/v1/*`);
    if (upstreamProxy) {
      console.log(`  Via proxy: ${upstreamProxy.host}:${upstreamProxy.port} (H2+PING keepalive)`);
    } else {
      console.log(`  Direct connection (no proxy found)`);
    }
    console.log('=========================================');
  });
})();
