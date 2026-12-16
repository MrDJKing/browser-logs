'use strict';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX_RE = /^[0-9a-f]{16,}$/i;
const LONG_NUM_RE = /^\d{6,}$/;
const BASE64ISH_RE = /^[A-Za-z0-9+/=_-]{20,}$/;

function segmentLooksDynamic(seg) {
  if (!seg) return true;
  if (seg.includes('=') || seg.includes('%')) return true;
  if (/^\d+$/.test(seg)) return true;
  return UUID_RE.test(seg) || LONG_HEX_RE.test(seg) || LONG_NUM_RE.test(seg) || BASE64ISH_RE.test(seg);
}

function buildTemplate(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { template: rawUrl, origin: '', params: {} };
  }
  const parts = url.pathname
    .split('/')
    .map((seg, i) => (i > 0 && segmentLooksDynamic(seg) ? ':param' : seg));
  const params = {};
  for (const [k, v] of url.searchParams) {
    if (!(k in params)) params[k] = v;
  }
  return {
    template: `${url.origin}${parts.join('/')}`,
    origin: url.origin,
    params,
  };
}

function aggregate(records) {
  const byKey = new Map();
  for (const r of records) {
    const { template, origin, params } = buildTemplate(r.url || '');
    const key = `${(r.method || 'GET').toUpperCase()} ${template}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        method: (r.method || 'GET').toUpperCase(),
        template,
        origin,
        count: 0,
        firstSeen: r.ts,
        lastSeen: r.ts,
        statusCodes: new Set(),
        queryParams: params,
        lastRequestBody: r.requestBody ?? null,
        lastResponseBody: r.responseBody ?? null,
        lastRequestHeaders: r.requestHeaders ?? null,
        lastResponseHeaders: r.responseHeaders ?? null,
        mimeType: r.mimeType ?? null,
      });
    }
    const e = byKey.get(key);
    e.count += 1;
    e.lastSeen = r.ts;
    if (r.status) e.statusCodes.add(r.status);
    if (r.requestBody != null) e.lastRequestBody = r.requestBody;
    if (r.responseBody != null) e.lastResponseBody = r.responseBody;
    if (r.mimeType) e.mimeType = r.mimeType;
  }
  const endpoints = [...byKey.values()].map((e) => ({ ...e, statusCodes: [...e.statusCodes].sort() }));
  endpoints.sort((a, b) => b.count - a.count);
  return endpoints;
}

function guessSchema(value) {
  if (value === null || value === undefined) return { type: 'null' };
  if (Array.isArray(value)) {
    return { type: 'array', items: value.length ? guessSchema(value[0]) : {} };
  }
  if (typeof value === 'object') {
    const props = {};
    for (const [k, v] of Object.entries(value)) props[k] = guessSchema(v);
    return { type: 'object', properties: props };
  }
  if (typeof value === 'number') return { type: 'number', example: value };
  if (typeof value === 'boolean') return { type: 'boolean', example: value };
  return { type: 'string', example: String(value) };
}

function tryParseJson(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

function toHar(records) {
  return {
    log: {
      version: '1.2',
      creator: { name: 'browser-logs-backend', version: '0.1.0' },
      entries: records.map((r) => ({
        startedDateTime: new Date(r.ts || 0).toISOString(),
        time: r.durationMs || 0,
        request: {
          method: r.method || 'GET',
          url: r.url || '',
          httpVersion: 'HTTP/1.1',
          headers: Object.entries(r.requestHeaders || {}).map(([name, value]) => ({ name, value })),
          queryString: [...new URL(r.url || 'http://x', 'http://x').searchParams].map(([name, value]) => ({ name, value })),
          postData:
            r.requestBody != null
              ? { mimeType: r.mimeType || 'application/json', text: typeof r.requestBody === 'string' ? r.requestBody : JSON.stringify(r.requestBody) }
              : undefined,
          headersSize: -1,
          bodySize: -1,
        },
        response: {
          status: r.status || 0,
          statusText: r.statusText || '',
          httpVersion: 'HTTP/1.1',
          headers: Object.entries(r.responseHeaders || {}).map(([name, value]) => ({ name, value })),
          content:
            r.responseBody != null
              ? { size: -1, mimeType: r.mimeType || 'text/plain', text: typeof r.responseBody === 'string' ? r.responseBody : JSON.stringify(r.responseBody) }
              : { size: -1, mimeType: r.mimeType || '' },
          redirectURL: '',
          headersSize: -1,
          bodySize: -1,
        },
        cache: {},
        timings: { send: 0, wait: r.durationMs || 0, receive: 0 },
        _tabId: r.tabId,
      })),
    },
  };
}

function toOpenApi(endpoints) {
  const paths = {};
  for (const e of endpoints) {
    let path;
    try {
      path = new URL(e.template).pathname;
    } catch {
      continue;
    }
    paths[path] = paths[path] || {};
    const reqJson = tryParseJson(e.lastRequestBody);
    const resJson = tryParseJson(e.lastResponseBody);
    paths[path][e.method.toLowerCase()] = {
      summary: `${e.method} ${path}`,
      description: `Observed ${e.count}x on ${e.origin}. Statuses: ${e.statusCodes.join(', ') || 'n/a'}.`,
      ...(reqJson
        ? { requestBody: { content: { 'application/json': { schema: guessSchema(reqJson) } } } }
        : {}),
      responses: {
        default: {
          description: `Observed statuses: ${e.statusCodes.join(', ') || 'n/a'}`,
          ...(resJson ? { content: { 'application/json': { schema: guessSchema(resJson) } } } : {}),
        },
      },
    };
  }
  return {
    openapi: '3.0.3',
    info: {
      title: 'Observed API (auto-generated)',
      version: '0.1.0',
      description: 'Generated from traffic captured by the browser-logs extension. Review before use.',
    },
    servers: [...new Set(endpoints.map((e) => e.origin).filter(Boolean))].map((o) => ({ url: o })),
    paths,
  };
}

function toMcpTools(endpoints) {
  return endpoints.map((e) => {
    const reqJson = tryParseJson(e.lastRequestBody);
    const inputSchema = reqJson
      ? { ...guessSchema(reqJson), required: Object.keys(reqJson).filter((k) => reqJson[k] !== null && reqJson[k] !== undefined) }
      : { type: 'object', properties: {} };
    const resJson = tryParseJson(e.lastResponseBody);
    return {
      name: `${e.method.toLowerCase()}_${new URL(e.template, 'http://x').pathname.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`.slice(0, 64),
      description: `${e.method} ${e.template} — observed ${e.count}x (status ${e.statusCodes.join('/') || 'n/a'}, ${e.mimeType || 'unknown type'}).`,
      inputSchema,
      _example: {
        request: reqJson,
        response: resJson ?? (typeof e.lastResponseBody === 'string' ? e.lastResponseBody.slice(0, 2000) : e.lastResponseBody),
        queryParams: e.queryParams,
      },
    };
  });
}

module.exports = { buildTemplate, aggregate, toHar, toOpenApi, toMcpTools, guessSchema };
