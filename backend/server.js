'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const store = require('./lib/store');
const analyze = require('./lib/analyze');

const PORT = Number(process.env.PORT) || 3777;
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const PUBLIC_DIR = path.join(__dirname, 'public');

function setCORS(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function serveStatic(res, file) {
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  const ext = path.extname(full);
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
  res.writeHead(200, { 'Content-Type': (types[ext] || 'application/octet-stream') + '; charset=utf-8' });
  res.end(fs.readFileSync(full));
}

const server = http.createServer(async (req, res) => {
  setCORS(res);
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    if (req.method === 'POST' && p === '/api/events') {
      const raw = await readBody(req);
      let parsed;
      try {
        parsed = JSON.parse(raw.toString('utf8'));
      } catch {
        return sendJson(res, 400, { error: 'invalid JSON' });
      }
      const events = Array.isArray(parsed) ? parsed : Array.isArray(parsed.events) ? parsed.events : null;
      if (!events) return sendJson(res, 400, { error: 'expected { events: [...] } or an array' });
      const sanitized = events.slice(0, 500).map((e) => ({
        ts: e.ts || Date.now(),
        tabId: e.tabId ?? null,
        method: e.method,
        url: e.url,
        status: e.status ?? null,
        statusText: e.statusText ?? '',
        mimeType: e.mimeType ?? null,
        durationMs: e.durationMs ?? null,
        requestHeaders: e.requestHeaders ?? {},
        responseHeaders: e.responseHeaders ?? {},
        requestBody: e.requestBody ?? null,
        responseBody: e.responseBody ?? null,
      }));
      const count = store.append(sanitized);
      return sendJson(res, 200, { ok: true, stored: count });
    }

    if (req.method === 'GET' && p === '/api/requests') {
      const q = url.searchParams;
      return sendJson(res, 200, {
        date: q.get('date') || store.today(),
        dates: store.dates(),
        requests: store.list({
          date: q.get('date'),
          origin: q.get('origin'),
          method: q.get('method'),
          status: q.get('status'),
          search: q.get('search'),
          limit: q.get('limit'),
        }),
      });
    }

    if (req.method === 'GET' && p === '/api/endpoints') {
      const q = url.searchParams;
      const records = store.list({ date: q.get('date'), origin: q.get('origin'), limit: 5000 });
      return sendJson(res, 200, { date: q.get('date') || store.today(), endpoints: analyze.aggregate(records) });
    }

    if (req.method === 'GET' && p === '/api/export') {
      const format = (url.searchParams.get('format') || 'har').toLowerCase();
      const date = url.searchParams.get('date');
      const records = store.list({ date, limit: 5000 });
      if (format === 'openapi') {
        return sendJson(res, 200, analyze.toOpenApi(analyze.aggregate(records)));
      }
      if (format === 'har') {
        return sendJson(res, 200, analyze.toHar(records));
      }
      return sendJson(res, 400, { error: 'format must be har or openapi' });
    }

    if (req.method === 'GET' && p === '/api/mcp') {
      const date = url.searchParams.get('date');
      const records = store.list({ date, limit: 5000 });
      return sendJson(res, 200, { tools: analyze.toMcpTools(analyze.aggregate(records)) });
    }

    if (req.method === 'GET' && p === '/api/stats') {
      const records = store.list({ limit: 5000 });
      const endpoints = analyze.aggregate(records);
      return sendJson(res, 200, {
        dates: store.dates(),
        recordsInMemory: records.length,
        endpointCount: endpoints.length,
        uptimeSec: Math.floor(process.uptime()),
      });
    }

    if (req.method === 'GET') {
      if (p === '/' || p === '/index.html') return serveStatic(res, 'index.html');
      return serveStatic(res, p.slice(1));
    }

    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('method not allowed');
  } catch (err) {
    sendJson(res, 500, { error: String((err && err.message) || err) });
  }
});

server.listen(PORT, () => {
  console.log(`browser-logs backend listening on http://localhost:${PORT}`);
  console.log(`data dir: ${path.join(__dirname, 'data')}`);
});
