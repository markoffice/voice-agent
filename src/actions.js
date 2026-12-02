// Business actions: tools the agent can use during a call, each one a webhook (usually N8N),
// plus an optional lookup at the start of every call (who is calling, open orders, ...).
const http = require('http');
const https = require('https');
const { proxyAgent } = require('./yemot');

const BUILTIN = new Set(['save_details', 'transfer_to_human', 'end_call']);

// POST JSON, return the parsed reply (or { text } if it isn't JSON). null on error/timeout.
function requestJson(url, data, { timeoutMs = 10000, secret = '', method = 'POST', log = console } = {}) {
  return new Promise(resolve => {
    let done = false; const finish = v => { if (!done) { done = true; resolve(v); } };
    try {
      const u = new URL(url), body = method === 'GET' ? '' : JSON.stringify(data || {});
      const lib = u.protocol === 'http:' ? http : https;
      const headers = { Accept: 'application/json' };
      if (method !== 'GET') Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      if (secret) headers['X-Agent-Secret'] = secret;
      const req = lib.request({ hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, method, headers, agent: u.protocol === 'http:' ? undefined : proxyAgent() }, res => {
        let buf = ''; res.setEncoding('utf8');
        res.on('data', c => { buf += c; });
        res.on('end', () => {
          if (res.statusCode >= 400) { log.warn(`[actions] ${u.pathname} -> HTTP ${res.statusCode}`); return finish(null); }
          try { finish(buf ? JSON.parse(buf) : {}); } catch (_) { finish({ text: buf.slice(0, 2000) }); }
        });
      });
      req.setTimeout(timeoutMs, () => { log.warn(`[actions] ${u.pathname} timed out after ${timeoutMs} ms`); req.destroy(); finish(null); });
      req.on('error', e => { log.warn('[actions]', e.message); finish(null); });
      req.end(body);
    } catch (e) { log.warn('[actions]', e.message); finish(null); }
  });
}

// Tool definitions, written for humans:
// { "name": "check_order", "description": "בדיקת סטטוס הזמנה", "params": { "order_id": "מספר ההזמנה" },
//   "required": ["order_id"], "confirm": false, "url": "https://.../webhook/..." }
// "parameters" (full JSON schema) may be given instead of "params". "url" defaults to TOOLS_WEBHOOK.
function normalizeTools(list, { defaultUrl = '', log = console } = {}) {
  const out = [];
  if (list && !Array.isArray(list)) list = list.tools;
  for (const t of Array.isArray(list) ? list : []) {
    if (!t || !/^[A-Za-z0-9_-]{1,64}$/.test(t.name || '')) { log.warn('[actions] skipped tool with a bad name:', t && t.name); continue; }
    if (BUILTIN.has(t.name)) { log.warn(`[actions] skipped tool "${t.name}": that name is built in`); continue; }
    const url = t.url || defaultUrl;
    if (!url) { log.warn(`[actions] skipped tool "${t.name}": no url and no TOOLS_WEBHOOK`); continue; }
    let parameters = t.parameters;
    if (!parameters) {
      const props = {};
      for (const [k, d] of Object.entries(t.params || {})) props[k] = { type: 'string', description: String(d) };
      parameters = { type: 'object', properties: props, required: Array.isArray(t.required) ? t.required : [] };
    }
    let description = String(t.description || t.name);
    if (t.confirm) description += ' — פעולה שמשנה נתונים: לפני שאתה מפעיל אותה, חזור על הפרטים ללקוח וקבל אישור מפורש.';
    out.push({ name: t.name, url, confirm: !!t.confirm, def: { type: 'function', name: t.name, description, parameters } });
  }
  return out;
}

// Tools come from AGENT_TOOLS (JSON) or from TOOLS_URL (a webhook that returns them; cached for a minute),
// so new actions can be added in N8N without touching the server.
function makeToolSource({ json = '', url = '', defaultUrl = '', secret = '', log = console } = {}) {
  let fixed = [];
  if (json) { try { fixed = normalizeTools(JSON.parse(json), { defaultUrl, log }); } catch (e) { log.error('[actions] AGENT_TOOLS is not valid JSON:', e.message); } }
  let cache = null, cachedAt = 0;
  return async () => {
    if (!url) return fixed;
    if (cache && Date.now() - cachedAt < 60000) return cache;
    const got = await requestJson(url, null, { method: 'GET', timeoutMs: 3000, secret, log });
    if (got) { cache = [...fixed, ...normalizeTools(got, { defaultUrl, log })]; cachedAt = Date.now(); }
    return cache || fixed; // keep the last good list if the webhook is down
  };
}

function nowInIsrael(d = new Date()) {
  try {
    return new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
  } catch (_) { return d.toISOString(); }
}

module.exports = { requestJson, normalizeTools, makeToolSource, nowInIsrael, BUILTIN };
