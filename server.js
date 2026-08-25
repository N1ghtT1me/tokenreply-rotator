/**
 * TokenReply KeyPool Rotator
 * A zero-dependency key-rotation reverse proxy + dashboard.
 * Put unlimited TokenReply API keys in the pool; every request rotates to the next key.
 * Clients (JanitorAI, SillyTavern, Lorebary, etc.) just use this server as their
 * OpenAI-compatible base URL.
 *
 * Run: node server.js   (port 8080 by default, override with PORT)
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 30 * 1024 * 1024; // 30 MB

/* ------------------------------ storage ------------------------------ */

function defaultStore() {
  return {
    settings: {
      upstreamBase: 'https://api.tokenreply.com/v1',
      rotation: 'round-robin', // 'round-robin' | 'random' | 'least-used'
      cooldownSeconds: 60,     // how long a key rests after a 429
      maxAttempts: 6,          // how many keys to try per incoming request
      masterKey: '',           // optional: clients + dashboard must present this
    },
    keys: [], // {id, key, label, createdAt, disabled, invalid, deadUntil, stats:{}}
    rr: 0,
    stats: { totalRequests: 0, totalSuccess: 0, totalTokens: 0, recent: [] },
  };
}

let store = (function load() {
  try {
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    const s = JSON.parse(raw);
    const d = defaultStore();
    return {
      ...d, ...s,
      settings: { ...d.settings, ...(s.settings || {}) },
      stats: { ...d.stats, ...(s.stats || {}) },
      keys: Array.isArray(s.keys) ? s.keys : [],
    };
  } catch {
    return defaultStore();
  }
})();

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2));
    } catch (e) {
      console.error('save failed:', e.message);
    }
  }, 250);
}

/* ------------------------------ helpers ------------------------------ */

const uid = () => crypto.randomBytes(6).toString('hex');

function maskKey(k) {
  if (!k || k.length < 12) return k ? k.slice(0, 4) + '…' : '';
  return k.slice(0, 7) + '…' + k.slice(-4);
}

function keyStatus(k, now = Date.now()) {
  if (k.disabled) return 'disabled';
  if (k.invalid) return 'invalid';
  if (k.deadUntil && k.deadUntil > now) return 'cooldown';
  return 'active';
}

function newStats() {
  return { requests: 0, success: 0, failures: 0, promptTokens: 0, completionTokens: 0, lastUsed: 0, lastError: '' };
}

function getAvailable(exclude = new Set(), now = Date.now()) {
  return store.keys.filter(k => !exclude.has(k.id) && keyStatus(k, now) === 'active');
}

function pickKey(exclude) {
  const avail = getAvailable(exclude);
  if (!avail.length) return null;
  const mode = store.settings.rotation;
  if (mode === 'random') {
    return avail[Math.floor(Math.random() * avail.length)];
  }
  if (mode === 'least-used') {
    return avail.reduce((a, b) => ((a.stats.requests || 0) <= (b.stats.requests || 0) ? a : b));
  }
  // round-robin (default): advance the global pointer until we hit an available key
  const n = store.keys.length;
  for (let i = 0; i < n; i++) {
    const idx = (store.rr + i) % n;
    const k = store.keys[idx];
    if (avail.includes(k)) {
      store.rr = (idx + 1) % n;
      return k;
    }
  }
  return avail[0];
}

function logEvent(ev) {
  store.stats.recent.unshift({ ts: Date.now(), ...ev });
  if (store.stats.recent.length > 50) store.stats.recent.length = 50;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function publicKeyView(k, now = Date.now()) {
  return {
    id: k.id,
    masked: maskKey(k.key),
    label: k.label || '',
    status: keyStatus(k, now),
    cooldownRemaining: k.deadUntil && k.deadUntil > now ? Math.ceil((k.deadUntil - now) / 1000) : 0,
    createdAt: k.createdAt,
    stats: k.stats,
  };
}

function json(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    ...extraHeaders,
  });
  res.end(body);
}

/* ---------------- env config (Render / Docker / VPS) ----------------
 * Render's free tier has an ephemeral disk, so the canonical way to
 * load keys there is environment variables:
 *   KEYS          - your TokenReply keys, comma/space/newline separated (also: TOKENREPLY_KEYS)
 *   MASTER_KEY    - the ONE key you paste into JanitorAI's proxy key box
 *   UPSTREAM_BASE / ROTATION / COOLDOWN_SECONDS / MAX_ATTEMPTS
 */
function applyEnvConfig() {
  const s = store.settings;
  if (process.env.UPSTREAM_BASE && process.env.UPSTREAM_BASE.startsWith('http')) {
    s.upstreamBase = process.env.UPSTREAM_BASE.replace(/\/+$/, '');
  }
  if (['round-robin', 'random', 'least-used'].includes(process.env.ROTATION)) s.rotation = process.env.ROTATION;
  if (Number.isFinite(parseInt(process.env.COOLDOWN_SECONDS, 10))) {
    s.cooldownSeconds = Math.max(5, Math.min(3600, parseInt(process.env.COOLDOWN_SECONDS, 10)));
  }
  if (Number.isFinite(parseInt(process.env.MAX_ATTEMPTS, 10))) {
    s.maxAttempts = Math.max(1, Math.min(50, parseInt(process.env.MAX_ATTEMPTS, 10)));
  }
  if (process.env.MASTER_KEY) s.masterKey = process.env.MASTER_KEY.trim();

  const envKeys = parseBulkKeys(process.env.KEYS || process.env.TOKENREPLY_KEYS || '');
  if (envKeys.length) {
    const have = new Set(store.keys.map(k => k.key));
    let added = 0;
    for (const key of envKeys) {
      if (have.has(key)) continue;
      store.keys.push({ id: uid(), key, label: 'env', createdAt: Date.now(), disabled: false, invalid: false, deadUntil: 0, stats: newStats() });
      added++;
    }
    if (added) console.log(`loaded ${added} key(s) from environment (pool: ${store.keys.length})`);
  }
}

/* ------------------------------ proxy core ------------------------------ */

function buildUpstreamHeaders(inHeaders, poolKey) {
  const skip = new Set([
    'host', 'connection', 'content-length', 'transfer-encoding',
    'authorization', 'x-api-key', 'x-admin-key', 'accept-encoding',
    'origin', 'referer', 'cookie',
  ]);
  const h = {};
  for (const [k, v] of Object.entries(inHeaders)) {
    const lk = k.toLowerCase();
    if (skip.has(lk)) continue;
    h[lk] = v;
  }
  h['authorization'] = `Bearer ${poolKey}`;             // OpenAI-style
  if (inHeaders['x-api-key']) h['x-api-key'] = poolKey; // Anthropic-style clients
  return h;
}

async function handleProxy(req, res, pathname, search) {
  // master key protection (optional)
  const master = store.settings.masterKey;
  if (master) {
    const auth = req.headers['authorization'] || '';
    if (auth !== `Bearer ${master}`) {
      return json(res, 401, { error: { message: 'Invalid proxy key. Use the master key shown on the dashboard as your API key.', type: 'invalid_request_error' } });
    }
  }

  const body = ['GET', 'HEAD'].includes(req.method) ? Buffer.alloc(0) : await readBody(req);
  let wantStream = false, model = '';
  try {
    const j = JSON.parse(body.toString('utf8'));
    wantStream = j && j.stream === true;
    model = (j && j.model) || '';
  } catch { /* GET etc. */ }

  const upstreamUrl = `${store.settings.upstreamBase.replace(/\/+$/, '')}${pathname.replace(/^\/v1/, '')}${search || ''}`;
  const excluded = new Set();
  const t0 = Date.now();
  const maxAttempts = Math.max(1, Math.min(store.settings.maxAttempts || 6, Math.max(store.keys.length, 1)));
  store.stats.totalRequests++;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const k = pickKey(excluded);
    if (!k) break;
    k.stats.requests++;
    k.stats.lastUsed = Date.now();

    let upstream;
    try {
      upstream = await fetch(upstreamUrl, {
        method: req.method,
        headers: buildUpstreamHeaders(req.headers, k.key),
        body: body.length ? body : undefined,
      });
    } catch (e) {
      k.stats.failures++;
      k.stats.lastError = `network: ${String(e.message || e).slice(0, 180)}`;
      excluded.add(k.id);
      continue;
    }

    const ms = Date.now() - t0;

    /* ------ success path ------ */
    if (upstream.ok) {
      k.stats.success++;
      store.stats.totalSuccess++;
      logEvent({ model, key: maskKey(k.key), status: upstream.status, ms, stream: wantStream });

      const corsHeaders = {
        'access-control-allow-origin': '*',
        'access-control-expose-headers': '*',
      };

      if (wantStream && upstream.body) {
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') || 'text/event-stream',
          'cache-control': 'no-cache',
          ...corsHeaders,
        });
        const nodeStream = Readable.fromWeb(upstream.body);
        req.on('close', () => { try { nodeStream.destroy(); } catch {} });
        nodeStream.on('error', () => { try { res.destroy(); } catch {} });
        nodeStream.pipe(res);
        save();
        return;
      }

      const buf = Buffer.from(await upstream.arrayBuffer());
      // harvest token usage when present
      try {
        const j = JSON.parse(buf.toString('utf8'));
        if (j && j.usage) {
          const pt = j.usage.prompt_tokens || j.usage.input_tokens || 0;
          const ct = j.usage.completion_tokens || j.usage.output_tokens || 0;
          k.stats.promptTokens += pt;
          k.stats.completionTokens += ct;
          store.stats.totalTokens += pt + ct;
        }
      } catch { /* binary or non-json passthrough */ }
      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') || 'application/json',
        ...corsHeaders,
      });
      res.end(buf);
      save();
      return;
    }

    /* ------ failure handling ------ */
    const errText = await upstream.text().catch(() => '');
    k.stats.lastError = `${upstream.status} ${errText.slice(0, 180)}`;

    if (upstream.status === 429) {
      // rate limited: rest the key, rotate to the next one
      let coolMs = (store.settings.cooldownSeconds || 60) * 1000;
      const ra = parseInt(upstream.headers.get('retry-after') || '', 10);
      if (!Number.isNaN(ra) && ra > 0 && ra < 3600) coolMs = ra * 1000;
      k.deadUntil = Date.now() + coolMs;
      k.stats.failures++;
      excluded.add(k.id);
      logEvent({ model, key: maskKey(k.key), status: 429, ms, note: `cooldown ${Math.round(coolMs / 1000)}s` });
      continue;
    }

    if (upstream.status === 401 || upstream.status === 403) {
      // key itself is rejected: mark invalid until re-tested
      k.invalid = true;
      k.stats.failures++;
      excluded.add(k.id);
      logEvent({ model, key: maskKey(k.key), status: upstream.status, ms, note: 'marked invalid' });
      continue;
    }

    if (upstream.status >= 500) {
      k.stats.failures++;
      excluded.add(k.id);
      logEvent({ model, key: maskKey(k.key), status: upstream.status, ms, note: 'upstream 5xx, retrying' });
      continue;
    }

    // any other 4xx is a client-side problem, not the key's -> relay as-is
    logEvent({ model, key: maskKey(k.key), status: upstream.status, ms });
    res.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') || 'application/json',
      'access-control-allow-origin': '*',
    });
    res.end(errText || JSON.stringify({ error: { message: upstream.statusText } }));
    save();
    return;
  }

  logEvent({ model, key: '-', status: 503, ms: Date.now() - t0, note: 'pool exhausted' });
  json(res, 503, {
    error: {
      message: 'All keys in the pool are cooling down, disabled, or invalid. Add more keys or wait for cooldowns.',
      type: 'pool_exhausted',
    },
  });
  save();
}

/* ------------------------------ admin API ------------------------------ */

function adminAuthed(req) {
  const master = store.settings.masterKey;
  if (!master) return true;
  return req.headers['x-admin-key'] === master;
}

function parseBulkKeys(text) {
  return [...new Set(
    String(text || '')
      .split(/[\s,;]+/)
      .map(s => s.trim())
      .filter(s => s.length >= 8)
  )];
}

async function handleApi(req, res, pathname) {
  if (!adminAuthed(req)) return json(res, 401, { error: 'admin key required (set your master key in the dashboard)' });
  const now = Date.now();

  if (req.method === 'GET' && pathname === '/api/state') {
    const s = store.settings;
    return json(res, 200, {
      settings: {
        upstreamBase: s.upstreamBase,
        rotation: s.rotation,
        cooldownSeconds: s.cooldownSeconds,
        maxAttempts: s.maxAttempts,
        masterSet: !!s.masterKey,
        masterKey: s.masterKey || '',
      },
      keys: store.keys.map(k => publicKeyView(k, now)),
      stats: {
        totalRequests: store.stats.totalRequests,
        totalSuccess: store.stats.totalSuccess,
        totalTokens: store.stats.totalTokens,
        recent: store.stats.recent.slice(0, 20),
      },
      counts: {
        total: store.keys.length,
        active: store.keys.filter(k => keyStatus(k, now) === 'active').length,
        cooldown: store.keys.filter(k => keyStatus(k, now) === 'cooldown').length,
        invalid: store.keys.filter(k => keyStatus(k, now) === 'invalid').length,
        disabled: store.keys.filter(k => keyStatus(k, now) === 'disabled').length,
      },
      serverTime: now,
    });
  }

  if (req.method === 'POST' && pathname === '/api/keys') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    const incoming = parseBulkKeys(body.text || (Array.isArray(body.keys) ? body.keys.join('\n') : ''));
    const existing = new Set(store.keys.map(k => k.key));
    let added = 0, dupes = 0;
    for (const key of incoming) {
      if (existing.has(key)) { dupes++; continue; }
      store.keys.push({ id: uid(), key, label: body.label || '', createdAt: now, disabled: false, invalid: false, deadUntil: 0, stats: newStats() });
      added++;
    }
    save();
    return json(res, 200, { added, dupes, total: store.keys.length });
  }

  const keyMatch = pathname.match(/^\/api\/keys\/([a-f0-9]+)(\/test|\/reset)?$/);
  if (keyMatch) {
    const k = store.keys.find(x => x.id === keyMatch[1]);
    if (!k) return json(res, 404, { error: 'key not found' });
    const action = keyMatch[2];

    if (req.method === 'DELETE' && !action) {
      store.keys = store.keys.filter(x => x.id !== k.id);
      if (store.keys.length) store.rr = store.rr % store.keys.length; else store.rr = 0;
      save();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'PATCH' && !action) {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (typeof body.disabled === 'boolean') k.disabled = body.disabled;
      if (typeof body.label === 'string') k.label = body.label.slice(0, 60);
      save();
      return json(res, 200, publicKeyView(k));
    }
    if (req.method === 'POST' && action === '/reset') {
      k.invalid = false;
      k.deadUntil = 0;
      k.stats.lastError = '';
      save();
      return json(res, 200, publicKeyView(k));
    }
    if (req.method === 'POST' && action === '/test') {
      const url = `${store.settings.upstreamBase.replace(/\/+$/, '')}/models`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      try {
        const r = await fetch(url, { headers: { authorization: `Bearer ${k.key}` }, signal: ctrl.signal });
        clearTimeout(timer);
        const ok = r.status === 200;
        if (ok) { k.invalid = false; k.deadUntil = 0; }
        else if (r.status === 401 || r.status === 403) k.invalid = true;
        else if (r.status === 429) k.deadUntil = Date.now() + (store.settings.cooldownSeconds || 60) * 1000;
        save();
        return json(res, 200, { ok, status: r.status });
      } catch (e) {
        clearTimeout(timer);
        return json(res, 200, { ok: false, status: 0, error: String(e.message || e) });
      }
    }
    return json(res, 405, { error: 'method not allowed' });
  }

  if (req.method === 'POST' && pathname === '/api/settings') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    const s = store.settings;
    if (typeof body.upstreamBase === 'string' && body.upstreamBase.startsWith('http')) s.upstreamBase = body.upstreamBase.replace(/\/+$/, '');
    if (['round-robin', 'random', 'least-used'].includes(body.rotation)) s.rotation = body.rotation;
    if (Number.isFinite(body.cooldownSeconds)) s.cooldownSeconds = Math.max(5, Math.min(3600, body.cooldownSeconds));
    if (Number.isFinite(body.maxAttempts)) s.maxAttempts = Math.max(1, Math.min(50, body.maxAttempts));
    if (typeof body.masterKey === 'string') s.masterKey = body.masterKey.trim();
    save();
    return json(res, 200, { ok: true, settings: { ...s, masterSet: !!s.masterKey } });
  }

  if (req.method === 'POST' && pathname === '/api/stats/reset') {
    store.stats = { totalRequests: 0, totalSuccess: 0, totalTokens: 0, recent: [] };
    for (const k of store.keys) k.stats = newStats();
    save();
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && pathname === '/api/export') {
    return json(res, 200, { upstreamBase: store.settings.upstreamBase, keys: store.keys.map(k => k.key) });
  }

  return json(res, 404, { error: 'not found' });
}

/* ------------------------------ static + router ------------------------------ */

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.json': 'application/json' };

applyEnvConfig();
save();

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const pathname = u.pathname;

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'access-control-allow-headers': 'authorization,content-type,x-api-key,x-admin-key',
      'access-control-max-age': '86400',
    });
    return res.end();
  }

  try {
    if (pathname === '/health') {
      const now = Date.now();
      return json(res, 200, { ok: true, keys: store.keys.length, active: store.keys.filter(k => keyStatus(k, now) === 'active').length });
    }

    if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname);
    if (pathname === '/v1' || pathname.startsWith('/v1/')) return await handleProxy(req, res, pathname, u.search);

    // static
    let fp = pathname === '/' ? '/index.html' : pathname;
    const abs = path.join(PUBLIC_DIR, path.normalize(fp));
    if (!abs.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
    fs.readFile(abs, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'content-type': MIME[path.extname(abs)] || 'application/octet-stream' });
      res.end(data);
    });
  } catch (e) {
    console.error('server error:', e);
    if (!res.headersSent) json(res, 500, { error: { message: 'internal proxy error', detail: String(e.message || e) } });
    else res.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`KeyPool Rotator running on http://${HOST}:${PORT}`);
  console.log(`Dashboard:  /`);
  console.log(`Endpoint:   /v1  (upstream: ${store.settings.upstreamBase})`);
  console.log(`Keys in pool: ${store.keys.length}`);
});
