const DEFAULTS = {
  backendUrl: 'http://localhost:3777',
  enabled: false,
  captureBodies: true,
  maxBodyBytes: 262144,
  flushIntervalMs: 4000,
  maxBatch: 40,
  skipUrls: ['chrome-extension://', 'devtools://', 'chrome://'],
};

const config = { ...DEFAULTS };
let buffer = [];
let pending = new Map();
let attached = new Set();
let flushing = false;
const stats = { captured: 0, sent: 0, dropped: 0, lastError: null, lastFlush: null };

const TEXTUAL_MIME = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|graphql|ld\+json|vnd\.api\+json))/i;

async function loadConfig() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  Object.assign(config, stored);
}

function shouldSkip(url) {
  return config.skipUrls.some((p) => (url || '').startsWith(p));
}

async function attachTab(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    await chrome.debugger.sendCommand({ tabId }, 'Network.enable', {
      maxPostDataSize: config.maxBodyBytes,
    });
    attached.add(tabId);
  } catch (err) {
    if (!String(err && err.message).includes('Another debugger')) {
      stats.lastError = String(err && err.message || err);
    }
  }
}

async function detachTab(tabId) {
  if (!attached.has(tabId)) return;
  attached.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
}

async function attachAll() {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  await Promise.all(tabs.map((t) => attachTab(t.id)));
}

async function detachAll() {
  await Promise.all([...attached].map((tabId) => detachTab(tabId)));
}

function recordFromWillBeSent(tabId, params) {
  return {
    tabId,
    ts: params.timestamp ? Math.round(params.timestamp * 1000) : Date.now(),
    wallTs: Date.now(),
    method: params.request.method,
    url: params.request.url,
    requestHeaders: normalizeHeaders(params.request.headers),
    requestBody: extractPostData(params.request.postData),
    requestId: params.requestId,
    redirectResponse: params.redirectResponse
      ? {
          status: params.redirectResponse.status,
          statusText: params.redirectResponse.statusText,
          mimeType: params.redirectResponse.mimeType,
          responseHeaders: normalizeHeaders(params.redirectResponse.headers),
        }
      : null,
  };
}

function normalizeHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) out[k.toLowerCase()] = v;
  return out;
}

function extractPostData(pd) {
  if (!pd) return null;
  return pd.text ?? null;
}

function finalize(tabId, requestId, partial) {
  const rec = pending.get(requestId);
  if (!rec) return;
  pending.delete(requestId);
  push({
    ts: rec.wallTs,
    tabId,
    method: rec.method,
    url: rec.url,
    status: partial.status ?? null,
    statusText: partial.statusText || '',
    mimeType: partial.mimeType || null,
    durationMs: partial.durationMs ?? null,
    requestHeaders: rec.requestHeaders,
    responseHeaders: partial.responseHeaders || {},
    requestBody: config.captureBodies ? rec.requestBody : null,
    responseBody: config.captureBodies ? partial.body : null,
  });
}

function push(record) {
  if (shouldSkip(record.url)) return;
  buffer.push(record);
  stats.captured += 1;
  if (buffer.length >= config.maxBatch) flush();
}

function trimBody(body) {
  if (body == null) return null;
  const str = typeof body === 'string' ? body : JSON.stringify(body);
  if (str.length <= config.maxBodyBytes) return str;
  return str.slice(0, config.maxBodyBytes) + '…[truncated]';
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (!tabId) return;

  if (method === 'Network.requestWillBeSent') {
    const rec = recordFromWillBeSent(tabId, params);
    if (rec.redirectResponse) {
      const prev = pending.get(params.requestId);
      if (prev) {
        const rr = rec.redirectResponse;
        push({
          ts: prev.wallTs,
          tabId,
          method: prev.method,
          url: prev.url,
          status: rr.status,
          statusText: rr.statusText || '',
          mimeType: rr.mimeType || null,
          durationMs: null,
          requestHeaders: prev.requestHeaders,
          responseHeaders: rr.responseHeaders || {},
          requestBody: config.captureBodies ? prev.requestBody : null,
          responseBody: null,
        });
      }
    }
    pending.set(params.requestId, rec);
    return;
  }

  if (method === 'Network.responseReceived') {
    const rec = pending.get(params.requestId);
    if (!rec) return;
    const resp = params.response;
    rec.status = resp.status;
    rec.statusText = resp.statusText || '';
    rec.mimeType = resp.mimeType;
    rec.responseHeaders = normalizeHeaders(resp.headers);
    rec.responseTs = params.timestamp;
    return;
  }

  if (method === 'Network.loadingFinished') {
    const rec = pending.get(params.requestId);
    if (!rec) return;
    const wantBody =
      config.captureBodies &&
      rec.mimeType &&
      TEXTUAL_MIME.test(rec.mimeType) &&
      (params.encodedDataLength == null || params.encodedDataLength <= config.maxBodyBytes * 1.4);
    if (!wantBody) {
      finalize(tabId, params.requestId, {
        status: rec.status,
        statusText: rec.statusText,
        mimeType: rec.mimeType,
        responseHeaders: rec.responseHeaders,
        durationMs: null,
        body: null,
      });
      return;
    }
    chrome.debugger
      .sendCommand({ tabId }, 'Network.getResponseBody', { requestId: params.requestId })
      .then((res) => {
        let body = null;
        if (res && res.body != null) {
          body = res.base64Encoded ? atob(res.body) : res.body;
        }
        finalize(tabId, params.requestId, {
          status: rec.status,
          statusText: rec.statusText,
          mimeType: rec.mimeType,
          responseHeaders: rec.responseHeaders,
          durationMs: null,
          body: trimBody(body),
        });
      })
      .catch(() => {
        finalize(tabId, params.requestId, {
          status: rec.status,
          statusText: rec.statusText,
          mimeType: rec.mimeType,
          responseHeaders: rec.responseHeaders,
          durationMs: null,
          body: null,
        });
      });
    return;
  }

  if (method === 'Network.loadingFailed') {
    finalize(tabId, params.requestId, {
      status: null,
      statusText: params.errorText || 'failed',
      mimeType: null,
      responseHeaders: {},
      durationMs: null,
      body: null,
    });
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId) attached.delete(source.tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attached.delete(tabId);
  for (const [rid, rec] of pending) {
    if (rec.tabId === tabId) pending.delete(rid);
  }
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (!config.enabled) return;
  if (info.status === 'loading' && tab && /^https?:/.test(tab.url || '')) {
    attachTab(tabId);
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'flush') flush();
});

async function flush() {
  if (flushing || !config.enabled || buffer.length === 0) return;
  flushing = true;
  const batch = buffer.splice(0, 200);
  try {
    const res = await fetch(`${config.backendUrl.replace(/\/$/, '')}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: batch }),
    });
    if (!res.ok) throw new Error(`backend ${res.status}`);
    stats.sent += batch.length;
    stats.lastError = null;
    stats.lastFlush = Date.now();
  } catch (err) {
    stats.dropped += batch.length;
    stats.lastError = String(err && err.message || err);
    buffer = batch.concat(buffer).slice(-1000);
  } finally {
    flushing = false;
  }
}

async function setEnabled(on) {
  config.enabled = !!on;
  await chrome.storage.local.set({ enabled: config.enabled });
  if (config.enabled) {
    await attachAll();
    chrome.alarms.create('flush', { periodInMinutes: 0.5 });
  } else {
    await flush();
    await detachAll();
    chrome.alarms.clear('flush');
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.type === 'getStatus') {
      sendResponse({
        enabled: config.enabled,
        backendUrl: config.backendUrl,
        captureBodies: config.captureBodies,
        stats: { ...stats, pending: pending.size, queued: buffer.length, tabs: attached.size },
      });
      return;
    }
    if (msg.type === 'setConfig') {
      const { enabled, backendUrl, captureBodies } = msg;
      if (typeof backendUrl === 'string' && backendUrl) {
        config.backendUrl = backendUrl.replace(/\/$/, '');
        await chrome.storage.local.set({ backendUrl: config.backendUrl });
      }
      if (typeof captureBodies === 'boolean') {
        config.captureBodies = captureBodies;
        await chrome.storage.local.set({ captureBodies });
      }
      if (typeof enabled === 'boolean') {
        await setEnabled(enabled);
      }
      sendResponse({ ok: true });
      return;
    }
    sendResponse({ ok: false });
  })();
  return true;
});

chrome.runtime.onStartup.addListener(async () => {
  await loadConfig();
  if (config.enabled) {
    await attachAll();
    chrome.alarms.create('flush', { periodInMinutes: 0.5 });
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  await loadConfig();
  await chrome.storage.local.set({
    backendUrl: config.backendUrl,
    captureBodies: config.captureBodies,
  });
});

loadConfig().then(() => {
  if (config.enabled) attachAll();
});
