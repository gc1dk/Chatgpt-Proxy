'use strict';

// server.js — keyless AI gateway.
// Queues jobs, streams replies over SSE, persists chats per client, exposes an
// OpenAI-compatible API. The brain is a real AI website driven by driver.js.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const driver = require('./driver');
const context = require('./context');
const tc = require('./tools');
const { MODELS, findModel } = require('./models');

const VERSION = '3.1.0';
const STARTED = Date.now();

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST_IP = process.env.HOST || '127.0.0.1';
const CHATS_FILE = process.env.CHATS_FILE || path.join(__dirname, 'chats.json');
const SETTINGS_FILE = process.env.SETTINGS_FILE || path.join(__dirname, 'settings.json');
const USAGE_FILE = process.env.USAGE_FILE || path.join(__dirname, 'usage.json');
const AUTH_TOKEN = process.env.AUTH_TOKEN || '';
const AUTH_TOKEN_HASH = AUTH_TOKEN ? crypto.createHash('sha256').update(AUTH_TOKEN).digest() : null;
const LOOPBACK_HOST = /^(127(?:\.\d{1,3}){3}|localhost|::1|\[::1\])$/i.test(HOST_IP);
if (!AUTH_TOKEN_HASH && !LOOPBACK_HOST) {
  console.error(`[server] refusing to bind ${HOST_IP} without AUTH_TOKEN.`);
  console.error('[server] set AUTH_TOKEN in .env, or use HOST=127.0.0.1 for local-only access.');
  process.exit(1);
}
const MAX_PROMPT = parseInt(process.env.MAX_PROMPT || '200000', 10);
const TIMEOUT = parseInt(process.env.TIMEOUT || '300000', 10);
const RATE_LIMIT_RETRIES = parseInt(process.env.RATE_LIMIT_RETRIES || '3', 10);
const RATE_LIMIT_BASE_DELAY_MS = parseInt(process.env.RATE_LIMIT_BASE_DELAY_MS || '15000', 10);
const CORS_ALLOW = /^(1|true|yes)$/i.test(process.env.CORS_ALLOW || '0');
const DEFAULT_MODEL = 'gpt-6';
const API_MAX_MESSAGES = Math.max(8, parseInt(process.env.API_MAX_MESSAGES || '160', 10));
const API_SESSION_TTL_MS = Math.max(60_000, parseInt(process.env.API_SESSION_TTL_MS || String(6 * 3600_000), 10));
const MODEL_CREATED = Math.floor(STARTED / 1000);
const API_SESSION_CAP = Math.max(50, parseInt(process.env.API_SESSION_CAP || '500', 10));

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), '[server]', ...a);

// ---------- tiny JSON store ----------
function loadStore(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT') log('load failed', file, e.message);
    return fallback;
  }
}
let chatsStore = loadStore(CHATS_FILE, { clients: {} });
let settingsStore = loadStore(SETTINGS_FILE, { clients: {} });
let usageStore = loadStore(USAGE_FILE, { clients: {}, total: { tokensUsed: 0, tokensSaved: 0, compactions: 0, messages: 0 } });
if (!usageStore.total) usageStore.total = { tokensUsed: 0, tokensSaved: 0, compactions: 0, messages: 0 };
const saveTimers = {};
const pendingSaves = {};
function writeStore(file, data) {
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file); // atomic replace; a crash cannot truncate the store
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    log('save failed', file, e.message);
  }
}
function saveStore(file, data, key) {
  clearTimeout(saveTimers[key]);
  pendingSaves[key] = { file, data };
  saveTimers[key] = setTimeout(() => {
    const pending = pendingSaves[key];
    delete pendingSaves[key];
    delete saveTimers[key];
    if (pending) writeStore(pending.file, pending.data);
  }, 200);
}
function flushStores() {
  for (const key of Object.keys(saveTimers)) {
    clearTimeout(saveTimers[key]);
    const pending = pendingSaves[key];
    delete pendingSaves[key];
    delete saveTimers[key];
    if (pending) writeStore(pending.file, pending.data);
  }
}

// ---------- stats ----------
const stats = { requests: 0, messages: 0, errors: 0, startedAt: STARTED, served: 0 };

// ---------- client scoping ----------
function clientKey(req) {
  const c = req.header('x-client-id');
  if (c && /^[\w.-]{1,64}$/.test(c)) return c;
  if (req._clientId) return req._clientId;
  const gen = 'c_' + crypto.randomBytes(8).toString('hex');
  req._clientId = gen;
  return gen;
}
function chatsOf(clientId) {
  if (!chatsStore.clients[clientId]) chatsStore.clients[clientId] = {};
  return chatsStore.clients[clientId];
}
function settingsOf(clientId) {
  if (!settingsStore.clients[clientId]) settingsStore.clients[clientId] = {};
  return settingsStore.clients[clientId];
}

// ---------- usage accounting (tokens) ----------
function usageOf(clientId) {
  if (!usageStore.clients[clientId]) usageStore.clients[clientId] = { tokensUsed: 0, tokensSaved: 0, messages: 0, compactions: 0 };
  return usageStore.clients[clientId];
}

const STYLE_HINTS = {
  balanced: '',
  concise: 'Answer tersely: short paragraphs, bullets, no filler.',
  detailed: 'Be thorough and structured: explain reasoning and give examples.',
  code: 'Favour concrete code and implementation detail. Use fenced code blocks with language tags.',
};

function seedFor(clientId, chat) {
  const s = settingsOf(clientId);
  const bits = [];
  if (!chat.messages.length) {
    if (s.systemPrompt) bits.push('System instructions from the user:\n' + s.systemPrompt);
    const style = STYLE_HINTS[s.style];
    if (style) bits.push('Reply style: ' + style);
  }
  if (chat.summary) bits.push('Summary of earlier conversation:\n' + chat.summary);
  return bits.join('\n\n');
}
function addUsage(clientId, delta = {}) {
  const u = usageOf(clientId);
  const t = usageStore.total;
  for (const k of ['tokensUsed', 'tokensSaved', 'messages', 'compactions']) {
    const d = Math.max(0, Math.round(delta[k] || 0));
    u[k] += d; t[k] = (t[k] || 0) + d;
  }
  saveStore(USAGE_FILE, usageStore, 'usage');
}

// ---------- API session continuity ----------
// Stateless API clients resend the whole conversation. We fingerprint the
// prefix we already delivered to the live tab and send only the new tail.
// Any mismatch falls back to a full self-contained prompt, so correctness does
// not depend on this optimization.
const apiSessions = new Map();

function sessionKey(prefix, clientId, id) {
  if (!id) return null;
  return prefix + crypto.createHash('sha1').update(clientId + '|' + String(id)).digest('hex').slice(0, 24);
}
function getApiSession(key) {
  if (!key) return null;
  const rec = apiSessions.get(key);
  if (!rec) return null;
  if (Date.now() - rec.updatedAt > API_SESSION_TTL_MS) {
    apiSessions.delete(key);
    return null;
  }
  return rec;
}
function putApiSession(key, rec) {
  if (!key) return;
  apiSessions.set(key, rec);
  if (apiSessions.size > API_SESSION_CAP) {
    let oldestKey = null, oldest = Infinity;
    for (const [k, v] of apiSessions) if (v.updatedAt < oldest) { oldest = v.updatedAt; oldestKey = k; }
    if (oldestKey) apiSessions.delete(oldestKey);
  }
}
function fitPrompt(prompt) {
  if (prompt.length <= MAX_PROMPT) return prompt;
  const headEnd = prompt.indexOf('[CONVERSATION]');
  if (headEnd !== -1) {
    const head = prompt.slice(0, headEnd);
    const room = Math.max(2000, MAX_PROMPT - head.length - 80);
    return head + '[CONVERSATION]\n[Earlier messages truncated by gateway]\n\n' +
      prompt.slice(prompt.length - room);
  }
  return prompt.slice(prompt.length - MAX_PROMPT);
}

// ---------- auth ----------
function tokenMatches(value) {
  const h = crypto.createHash('sha256').update(String(value)).digest();
  return crypto.timingSafeEqual(h, AUTH_TOKEN_HASH);
}
function authOk(req) {
  if (!AUTH_TOKEN_HASH) return true;
  const a = req.header('authorization') || '';
  const k = req.header('x-api-key') || req.header('api-key') || '';
  return (a.startsWith('Bearer ') && tokenMatches(a.slice(7))) ||
    (k !== '' && tokenMatches(k));
}
function authGuard(req, res, next) {
  if (authOk(req)) return next();
  const u = req.originalUrl || req.path || '';
  if (u.startsWith('/v1/messages') || u.startsWith('/messages')) {
    return res.status(401).json({ type: 'error', error: { type: 'authentication_error', message: 'Invalid API key' } });
  }
  if (u.startsWith('/v1') || u.startsWith('/openai') ||
      /^\/(models|chat\/completions|completions|responses|messages|embeddings)(\/|$)/.test(u)) {
    return res.status(401).json({ error: { message: 'Invalid API key', type: 'invalid_request_error', param: null, code: 'invalid_api_key' } });
  }
  return res.status(401).json({ error: 'unauthorized' });
}

function apiClientId(req) {
  const c = req.header('x-client-id');
  if (c && /^[\w.-]{1,64}$/.test(c)) return c;
  if (AUTH_TOKEN) return 'api_' + crypto.createHash('sha1').update(AUTH_TOKEN).digest('hex').slice(0, 12);
  return 'api_local';
}

function oaiError(res, status, message, type = 'invalid_request_error', code = null) {
  if (res.headersSent) {
    try { res.write(`data: ${JSON.stringify({ error: { message, type, code } })}\n\n`); res.write('data: [DONE]\n\n'); res.end(); } catch {}
    return;
  }
  return res.status(status).json({ error: { message, type, param: null, code } });
}

function anthropicError(res, status, type, message) {
  if (res.headersSent) {
    try { res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message } })}\n\n`); res.end(); } catch {}
    return;
  }
  return res.status(status).json({ type: 'error', error: { type, message } });
}

function upstreamStatus(e) {
  const code = e && e.code;
  if (code === 'rate_limited') return 429;
  if (code === 'blocked') return 403;
  if (code === 'timeout') return 504;
  if (code === 'stopped') return 499;
  return 502;
}
function upstreamMessage(e) {
  const code = e && e.code;
  if (code === 'rate_limited') return 'The upstream engine is rate-limited. Try again shortly or reset the engine session.';
  if (code === 'blocked') return 'The upstream engine is showing a bot check. Run once with HEADED=1 to solve it.';
  if (code === 'empty_reply') return 'The upstream engine returned an empty reply. Guest mode may require a login; set CHATGPT_EMAIL and CHATGPT_PASSWORD.';
  if (code === 'composer_error') return 'The upstream composer could not be found. The site may have changed; try resetting the engine session.';
  if (code === 'timeout') return 'Timed out waiting for the upstream engine.';
  if (code === 'stopped') return 'Request cancelled.';
  return (e && e.message) || 'Upstream engine failed.';
}

// ---------- rate limit ----------
const hits = new Map();
function rateLimited(req) {
  const key = clientKey(req) + req.ip;
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < 60_000);
  arr.push(now);
  hits.set(key, arr);
  return arr.length > 90;
}

// ---------- sse ----------
function sseSend(res, event, data) {
  if (res.writableEnded || res.destroyed) return false;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  return true;
}

// ---------- compaction helper (auto + manual) ----------
async function compactChat(clientId, chat, model) {
  const plan = context.planCompaction(chat);
  if (!plan.fold.length) return null;
  const before = context.chatContextTokens(chat);
  const prompt = context.buildSummaryPrompt(chat, plan.fold);
  const summaryText = await driver.summarize(prompt, model);
  const r = context.applyCompaction(chat, plan, summaryText);
  await driver.closeChat(chat.id);
  addUsage(clientId, { tokensSaved: r.saved, compactions: 1 });
  chat.updatedAt = Date.now();
  persist(clientId);
  return { ...r, before, context: context.contextInfo(chat) };
}

// ---------- chats ----------
function newChatId() { return 'ch_' + crypto.randomBytes(6).toString('hex'); }

function ensureChat(clientId, chatId) {
  const map = chatsOf(clientId);
  if (!map[chatId]) {
    map[chatId] = { id: chatId, title: 'New chat', createdAt: Date.now(), updatedAt: Date.now(), pinned: false, messages: [] };
  }
  if (map[chatId].pinned === undefined) map[chatId].pinned = false;
  return map[chatId];
}
function titleFrom(msg) {
  const t = String(msg).replace(/\s+/g, ' ').trim();
  return t.length > 60 ? t.slice(0, 60) + '…' : t || 'New chat';
}
function persist(clientId) { saveStore(CHATS_FILE, chatsStore, 'chats'); }

// ---------- queue ----------
const jobs = new Map();
const queue = [];
let running = false;

function maybeRun() {
  if (running || !queue.length) return;
  const job = queue.shift();
  running = true;
  runJob(job)
    .catch((e) => log('job crash', job.chatId, e.message))
    .finally(() => {
      running = false;
      if (job.timer) clearTimeout(job.timer);
      jobs.delete(job.id);
      setImmediate(maybeRun);
    });
  setImmediate(maybeRun);
}
function enqueue(job) {
  jobs.set(job.id, job);
  queue.push(job);
  sseSend(job.res, 'queue', { position: queue.length });
  maybeRun();
}

async function runJob(job) {
  const { clientId, chatId, model } = job;
  let attempts = 0;
  const chat = ensureChat(clientId, chatId);
  while (true) {
    if (job.abort.signal.aborted) {
      sseSend(job.res, 'error', { code: 'stopped', message: 'Stopped.' });
      job.res.end();
      return;
    }
    try {
      if (attempts > 0) sseSend(job.res, 'retry', { attempt: attempts });

      // ---- auto-compaction: fold older turns into a rolling summary ----
      if (context.needsCompaction(chat, job.message)) {
        sseSend(job.res, 'compacting', { tokens: context.chatContextTokens(chat) });
        try {
          const r = await compactChat(clientId, chat, model);
          if (r) {
            sseSend(job.res, 'compacted', r);
            log('compacted', chatId, 'saved', r.saved);
          }
        } catch (e) {
          sseSend(job.res, 'compact_error', { message: e.message });
          log('compaction failed', e.message);
        }
      }

      const onDelta = (d) => {
        if (d === '\u0000reset') return sseSend(job.res, 'reset', {});
        if (d === '\u0000done') return;
        sseSend(job.res, 'delta', { text: d });
        job.acc += d;
      };
      const reply = await driver.send(chatId, job.message, model, chat.messages, {
        onDelta, signal: job.abort.signal, images: job.images, summary: seedFor(clientId, chat),
      });
      if (job.regen) {
        // regenerate: replace the last assistant message, keep the user turn
        if (chat.messages.length && chat.messages[chat.messages.length - 1].role === 'assistant') chat.messages.pop();
        chat.messages.push({ role: 'assistant', text: reply, model, ts: Date.now() });
      } else {
        chat.messages.push({ role: 'user', text: job.message, images: job.images || undefined, ts: Date.now() });
        chat.messages.push({ role: 'assistant', text: reply, model, ts: Date.now() });
        if (chat.title === 'New chat') chat.title = titleFrom(job.message);
      }
      chat.updatedAt = Date.now();
      persist(clientId);
      stats.messages++;
      addUsage(clientId, {
        tokensUsed: context.est(job.message) + context.est(reply),
        messages: 1,
      });
      sseSend(job.res, 'done', { text: reply, chatId, context: context.contextInfo(chat) });
      job.res.end();
      return;
    } catch (e) {
      const code = e && e.code;
      const maxTries = code === 'empty_reply' ? Math.min(1, RATE_LIMIT_RETRIES) : RATE_LIMIT_RETRIES;
      if (!job.abort.signal.aborted && (code === 'rate_limited' || code === 'empty_reply') && attempts < maxTries) {
        attempts++;
        const delay = RATE_LIMIT_BASE_DELAY_MS * attempts;
        sseSend(job.res, 'retry', { attempt: attempts, waitMs: delay, reason: code });
        log(code, '— retrying', chatId, 'attempt', attempts);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      stats.errors++;
      if (job.abort.signal.aborted || code === 'stopped') sseSend(job.res, 'error', { code: 'stopped', message: 'Stopped.' });
      else if (code === 'rate_limited') sseSend(job.res, 'error', { code, message: 'Engine is rate-limited. Auto-retry exhausted — try again or reset the session.' });
      else if (code === 'blocked') sseSend(job.res, 'error', { code, message: 'Bot-check blocking the engine. Run once with HEADED=1 to solve it.' });
      else if (code === 'empty_reply') sseSend(job.res, 'error', { code, message: 'The engine produced an empty reply — guest mode may now require login. Set CHATGPT_EMAIL and CHATGPT_PASSWORD in .env, then restart.' });
      else if (code === 'composer_error') sseSend(job.res, 'error', { code, message: 'Could not find the engine composer. The upstream page may have changed — try a reset.' });
      else if (code === 'timeout') sseSend(job.res, 'error', { code, message: 'Timed out waiting for the engine.' });
      else sseSend(job.res, 'error', { code: code || 'internal', message: (e && e.message) || 'Something went wrong.' });
      job.res.end();
      return;
    }
  }
}

// ---------- express ----------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '40mb' }));
app.use((req, res, next) => {
  if (CORS_ALLOW) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Client-Id, X-Api-Key, Api-Key, X-Session-Id, Anthropic-Version, Anthropic-Beta, OpenAI-Beta, X-Stainless-Lang, X-Stainless-Package-Version, X-Stainless-OS, X-Stainless-Arch, X-Stainless-Runtime, X-Stainless-Runtime-Version');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'X-Client-Id, X-Model-Served, X-Request-Id');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use((req, res, next) => {
  if (!req.header('x-client-id') && !req._clientId) {
    req._clientId = 'c_' + crypto.randomBytes(8).toString('hex');
    res.setHeader('X-Client-Id', req._clientId);
  }
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));
app.use('/api', authGuard);
app.use('/v1', authGuard);
app.use('/openai', authGuard);
// Convenience aliases bypass the /v1 mount, so guard them explicitly.
for (const alias of ['/models', '/chat/completions', '/completions', '/responses', '/messages', '/embeddings']) {
  app.use(alias, authGuard);
}

// ---------- API ----------
app.post('/api/chat', (req, res) => {
  // Ollama-compatible clients use the same path. The UI sends `message`;
  // Ollama sends a `messages` array. Dispatch before the SSE chat handler.
  if (req.body && Array.isArray(req.body.messages) && !req.body.message) {
    return ollamaChat(req, res).catch((e) => res.status(500).json({ error: e.message || 'internal error' }));
  }
  const clientId = req._clientId || clientKey(req);
  const { message, chatId, model, regen, images } = req.body || {};
  const text = typeof message === 'string' ? message : '';
  if (!regen && !text.trim()) return res.status(400).json({ error: 'message required' });
  if (text.length > MAX_PROMPT) return res.status(413).json({ error: `message too long (${text.length} > ${MAX_PROMPT})` });
  if (rateLimited(req)) return res.status(429).json({ error: 'slow down — per-client rate limit' });

  let finalChatId = chatId || newChatId();
  if (!chatsOf(clientId)[finalChatId]) {
    if (chatId) return res.status(404).json({ error: 'chat not found' });
    ensureChat(clientId, finalChatId);
  }
  const chat = chatsOf(clientId)[finalChatId];

  let msg = text;
  if (regen) {
    const lastUser = [...chat.messages].reverse().find((m) => m.role === 'user');
    if (!lastUser) return res.status(400).json({ error: 'nothing to regenerate' });
    msg = lastUser.text;
    if (chat.messages.length && chat.messages[chat.messages.length - 1].role === 'assistant') chat.messages.pop();
  }

  stats.requests++;
  res.status(200).set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  sseSend(res, 'chat', { chatId: finalChatId });

  const abort = new AbortController();
  const job = {
    id: 'j_' + crypto.randomBytes(5).toString('hex'),
    clientId, chatId: finalChatId, message: msg, model: model || DEFAULT_MODEL,
    images: Array.isArray(images) ? images.slice(0, 4) : undefined,
    regen: !!regen, res, abort, acc: '',
  };
  job.timer = setTimeout(() => abort.abort(), TIMEOUT);
  res.on('close', () => { abort.abort(); clearTimeout(job.timer); });
  enqueue(job);
});

app.post('/api/stop', (req, res) => {
  const { chatId } = req.body || {};
  if (chatId) driver.stop(chatId).catch(() => {});
  for (const [, j] of jobs) if (!chatId || j.chatId === chatId) j.abort.abort();
  res.json({ ok: true });
});

app.post('/api/compact', async (req, res) => {
  const clientId = req._clientId || clientKey(req);
  const chat = chatsOf(clientId)[req.body.chatId];
  if (!chat) return res.status(404).json({ error: 'chat not found' });
  try {
    const r = await compactChat(clientId, chat, DEFAULT_MODEL);
    if (!r) return res.json({ ok: true, skipped: true, context: context.contextInfo(chat) });
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/chats', (req, res) => {
  const clientId = req._clientId || clientKey(req);
  const q = String(req.query.q || '').toLowerCase().trim();
  let list = Object.values(chatsOf(clientId));
  if (q) {
    list = list.filter((c) =>
      c.title.toLowerCase().includes(q) ||
      c.messages.some((m) => (m.text || '').toLowerCase().includes(q))
    );
  }
  const out = list.map((c) => ({
    id: c.id, title: c.title, updatedAt: c.updatedAt, pinned: !!c.pinned,
    messageCount: c.messages.length,
    preview: (c.messages.find((m) => m.role === 'user')?.text || '').slice(0, 90),
    percent: context.contextInfo(c).percent,
  })).sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
  res.json({ chats: out, activeChatId: null });
});

app.get('/api/history', (req, res) => {
  const clientId = req._clientId || clientKey(req);
  const chat = chatsOf(clientId)[req.query.chatId];
  if (!chat) return res.status(404).json({ error: 'chat not found' });
  res.json({
    id: chat.id, title: chat.title,
    messages: chat.messages.filter((m) => m.role !== 'system'),
    context: context.contextInfo(chat),
  });
});

app.get('/api/usage', (req, res) => {
  const clientId = req._clientId || clientKey(req);
  res.json({
    budget: context.budget(),
    ...usageOf(clientId),
    allTime: usageStore.total,
    chats: Object.keys(chatsOf(clientId)).length,
  });
});

app.get('/api/context', (req, res) => {
  const clientId = req._clientId || clientKey(req);
  const chat = chatsOf(clientId)[req.query.chatId];
  if (!chat) return res.json({ used: 0, budget: context.budget(), percent: 0, saved: 0, compactions: 0 });
  res.json(context.contextInfo(chat));
});

app.post('/api/chat-rename', (req, res) => {
  const clientId = req._clientId || clientKey(req);
  const chat = chatsOf(clientId)[req.body.chatId];
  if (!chat) return res.status(404).json({ error: 'chat not found' });
  chat.title = String(req.body.title || '').slice(0, 60) || chat.title;
  persist(clientId);
  res.json({ ok: true });
});

app.post('/api/chat-pin', (req, res) => {
  const clientId = req._clientId || clientKey(req);
  const chat = chatsOf(clientId)[req.body.chatId];
  if (!chat) return res.status(404).json({ error: 'chat not found' });
  chat.pinned = !!req.body.pinned;
  persist(clientId);
  res.json({ ok: true, pinned: chat.pinned });
});

app.post('/api/chat-delete', (req, res) => {
  const clientId = req._clientId || clientKey(req);
  const chatId = req.body.chatId;
  if (!chatsOf(clientId)[chatId]) return res.status(404).json({ error: 'chat not found' });
  driver.stop(chatId).catch(() => {});
  delete chatsOf(clientId)[chatId];
  persist(clientId);
  res.json({ ok: true });
});

app.get('/api/export', (req, res) => {
  const clientId = req._clientId || clientKey(req);
  const chat = chatsOf(clientId)[req.query.chatId];
  if (!chat) return res.status(404).json({ error: 'chat not found' });
  const msgs = chat.messages.filter((m) => m.role !== 'system');
  if (req.query.format === 'json') {
    return res.json({ title: chat.title, createdAt: chat.createdAt, updatedAt: chat.updatedAt, messages: msgs });
  }
  const md = msgs.map((m) => {
    const head = m.role === 'user' ? '## You' : '## Assistant';
    const imgs = (m.images || []).map((i) => `\n\n![image](${i.name || 'image'})`).join('');
    return head + '\n\n' + m.text + imgs + '\n\n';
  }).join('---\n\n');
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="chat-${chat.id}.md"`);
  res.send(`# ${chat.title}\n\n${md}`);
});

app.get('/api/settings', (req, res) => {
  const clientId = req._clientId || clientKey(req);
  res.json(settingsOf(clientId));
});
app.post('/api/settings', (req, res) => {
  const clientId = req._clientId || clientKey(req);
  const s = settingsOf(clientId);
  for (const k of ['systemPrompt', 'theme', 'style', 'accent']) {
    if (typeof req.body[k] === 'string') s[k] = req.body[k].slice(0, 20_000);
  }
  saveStore(SETTINGS_FILE, settingsStore, 'settings');
  res.json(s);
});

app.post('/api/reset-session', async (req, res) => {
  try { await driver.resetSession(); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/restart-browser', async (req, res) => {
  try { await driver.dispose(); await driver.init(); res.json({ ok: true, ...driver.status() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/status', (req, res) => {
  res.json({
    ...driver.status(), version: VERSION, startedAt: STARTED, uptimeMs: Date.now() - STARTED,
    port: PORT, authRequired: !!AUTH_TOKEN, queueDepth: queue.length, jobs: jobs.size,
    model: DEFAULT_MODEL, models: MODELS.map((m) => m.id),
    api: {
      openai: true, responses: true, anthropic: true, ollama: true, tools: true,
      openaiBase: '/v1', responsesBase: '/v1', anthropicBase: '/v1', ollamaBase: '/api',
    },
    stats,
  });
});

app.get('/api/meta', (req, res) => {
  res.json({
    name: 'AI Gateway', version: VERSION, models: MODELS.map((m) => m.id),
    upstream: driver.status().pointedAt, startedAt: STARTED, authRequired: !!AUTH_TOKEN,
    capabilities: {
      tools: true, tool_calls: true, parallel_tool_calls: true, streaming: true,
      vision: true, json_mode: true, responses: true, anthropic: true, ollama: true,
    },
    endpoints: {
      openai: '/v1/chat/completions', models: '/v1/models',
      responses: '/v1/responses', responsesInputTokens: '/v1/responses/input_tokens',
      anthropic: '/v1/messages', anthropicCountTokens: '/v1/messages/count_tokens',
      ollama: '/api/chat', tags: '/api/tags', health: '/health',
    },
  });
});

app.get('/api/models', (req, res) => res.json({ models: MODELS }));

// ---------- API core (shared by OpenAI / Anthropic / Ollama / Responses) ----------

// Keep pathological API conversations from consuming unbounded memory/CPU.
// System prompts survive; the tail is kept so the newest turn and its tool
// results stay intact. A leading assistant/tool turn is dropped so a tool
// result is never orphaned at the cut.
function limitApiMessages(messages) {
  if (!Array.isArray(messages) || messages.length <= API_MAX_MESSAGES) return messages;
  const systems = messages.filter((m) => m && (m.role === 'system' || m.role === 'developer')).slice(0, 4);
  const room = Math.max(1, API_MAX_MESSAGES - systems.length);
  const tail = messages.slice(-room);
  while (tail.length > 1 && (tail[0].role === 'tool' || tail[0].role === 'assistant')) tail.shift();
  return [...systems, ...tail];
}

async function prepareApiCall({ clientId, sessionKey, messages, tools, choice, responseFormat, parallel }) {
  const rec = getApiSession(sessionKey);
  let isDelta = false;
  let delta = messages;
  if (rec && rec.count > 0 && rec.count <= messages.length) {
    if (tc.fingerprint(messages.slice(0, rec.count)) === rec.fingerprint) {
      isDelta = true;
      delta = messages.slice(rec.count);
    }
  }
  const chatId = (rec && rec.chatId) || (sessionKey
    ? 's_' + crypto.createHash('sha1').update(clientId + '|' + sessionKey).digest('hex').slice(0, 18)
    : 'ep_' + crypto.randomBytes(7).toString('hex'));
  if (!isDelta) await driver.closeChat(chatId).catch(() => {});
  if (sessionKey && !chatsOf(clientId)[chatId]) ensureChat(clientId, chatId);
  const prompt = fitPrompt(isDelta
    ? tc.buildDeltaPrompt(delta, tools, choice, { responseFormat, parallel })
    : tc.buildFullPrompt(messages, tools, choice, { responseFormat, parallel }));
  return { rec, isDelta, delta, chatId, prompt };
}

function oaiToolCalls(calls) {
  return calls.map((c) => ({
    id: c.id,
    type: 'function',
    function: { name: c.name, arguments: c.arguments },
  }));
}

function oaiUsage(promptTokens, completionTokens) {
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

async function runEngine(opts) {
  const {
    clientId, sessionKey, chatId, prompt: basePrompt, isDelta, deltaMessages,
    messages, tools, choice, model, images, signal, onDelta, responseFormat,
    stop, maxTokens,
  } = opts;
  const chat = sessionKey ? chatsOf(clientId)[chatId] : null;
  const transcript = isDelta && chat ? chat.messages : [];
  const needsCall = tools.length > 0 && (choice.type === 'required' || choice.type === 'specific');
  let reply = '';
  let parsed = null;
  let attempts = 0;

  while (true) {
    const prompt = attempts === 0
      ? basePrompt
      : fitPrompt(basePrompt + '\n\nREMINDER: You MUST call a tool now. Output only the tool-call line.');
    reply = await driver.send(chatId, prompt, model, transcript, {
      onDelta: onDelta || (() => {}),
      signal,
      images,
      summary: '',
    });
    parsed = tools.length && choice.type !== 'none' ? tc.detectToolCalls(reply, tools, choice) : null;
    const got = !!(parsed && parsed.calls && parsed.calls.length);
    if (needsCall && !got && attempts < 1) { attempts++; continue; }
    break;
  }

  let calls = (parsed && parsed.calls) || [];
  if (choice.type === 'specific' && choice.name) calls = calls.filter((c) => c.name === choice.name);
  let text = String(parsed ? parsed.text : reply || '').trim();
  const stopResult = tc.applyStop(text, stop);
  text = stopResult.text.trim();
  let finish = calls.length ? 'tool_calls' : 'stop';
  if (!calls.length && maxTokens > 0) {
    const maxChars = Math.max(64, Math.floor(maxTokens * 4));
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      finish = 'length';
    }
  }
  if (!calls.length && responseFormat) text = tc.stripFences(text);
  if (!calls.length && !text) {
    throw Object.assign(new Error('engine returned an empty reply'), { code: 'empty_reply' });
  }

  const promptTokens = tc.estimateTokens(basePrompt);
  const completionTokens = tc.estimateTokens(reply);
  const usage = oaiUsage(promptTokens, completionTokens);

  const assistant = { role: 'assistant', content: text || null };
  if (calls.length) assistant.tool_calls = oaiToolCalls(calls);
  const nextMessages = [...messages, assistant];
  if (sessionKey) {
    putApiSession(sessionKey, {
      chatId,
      count: nextMessages.length,
      fingerprint: tc.fingerprint(nextMessages),
      updatedAt: Date.now(),
      model,
    });
  }

  if (sessionKey) {
    const c = ensureChat(clientId, chatId);
    const fresh = isDelta && deltaMessages ? deltaMessages : messages;
    const newUser = tc.lastUserText(fresh);
    const last = c.messages[c.messages.length - 1];
    if (newUser && (!last || last.role !== 'user' || last.text !== newUser)) {
      c.messages.push({ role: 'user', text: newUser, ts: Date.now() });
    }
    const note = calls.length
      ? calls.map((x) => '🔧 `' + x.name + '` ' + x.arguments).join('\n')
      : '';
    c.messages.push({ role: 'assistant', text: text || note || '(empty tool call)', model, ts: Date.now() });
    if (c.title === 'New chat' && newUser) c.title = titleFrom(newUser);
    c.updatedAt = Date.now();
    persist(clientId);
  }

  stats.messages++;
  addUsage(clientId, { tokensUsed: promptTokens + completionTokens, messages: 1 });
  return { reply, text, calls, finish, usage, nextMessages };
}

function modelEntry(m) {
  return {
    id: m.id,
    object: 'model',
    created: MODEL_CREATED,
    owned_by: 'driven-site',
    name: m.name,
    description: m.tagline,
    capabilities: {
      tools: true,
      tool_calls: true,
      parallel_tool_calls: true,
      streaming: true,
      vision: true,
      json_mode: true,
      responses_api: true,
      anthropic_messages: true,
      ollama_chat: true,
    },
    supported_parameters: [
      'tools', 'tool_choice', 'parallel_tool_calls', 'stream', 'stream_options',
      'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'stop',
      'response_format', 'seed', 'user', 'instructions', 'previous_response_id',
      'max_output_tokens',
    ],
    context_length: context.budget(),
    architecture: {
      modality: 'text+image->text',
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
      tokenizer: 'gateway',
      instruct_type: null,
    },
    pricing: { prompt: '0', completion: '0', request: '0', image: '0' },
    top_provider: { context_length: context.budget(), max_completion_tokens: null, is_moderated: false },
    permission: [{
      id: 'model_permission_gateway', object: 'model_permission', created: MODEL_CREATED,
      allow_create_engine: true, allow_sampling: true, allow_logprobs: false,
      allow_search_indices: false, allow_view: true, allow_fine_tuning: false,
      organization: '*', group: null, is_blocking: false,
    }],
  };
}

const openaiId = () => 'chatcmpl-' + crypto.randomBytes(8).toString('hex');
const completionId = () => 'cmpl-' + crypto.randomBytes(8).toString('hex');

function sseChunk(res, payload) {
  if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function chunks(text, size = 64) {
  const s = String(text || '');
  const out = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

function writeOaiContent(res, base, text) {
  for (const part of chunks(text)) {
    sseChunk(res, { ...base, choices: [{ index: 0, delta: { content: part }, finish_reason: null }] });
  }
}

function writeOaiTools(res, base, calls) {
  sseChunk(res, {
    ...base,
    choices: [{
      index: 0,
      delta: {
        tool_calls: calls.map((c, i) => ({
          index: i, id: c.id, type: 'function',
          function: { name: c.name, arguments: '' },
        })),
      },
      finish_reason: null,
    }],
  });
  calls.forEach((c, i) => {
    for (const part of chunks(c.arguments, 72)) {
      sseChunk(res, {
        ...base,
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: i, function: { arguments: part } }] },
          finish_reason: null,
        }],
      });
    }
  });
}

// ---------- OpenAI-compatible ----------

app.get(['/v1/models', '/models'], (req, res) => {
  res.json({ object: 'list', data: MODELS.map(modelEntry) });
});

app.get(['/v1/models/:id', '/models/:id'], (req, res) => {
  const requested = String(req.params.id || DEFAULT_MODEL);
  const m = findModel(requested);
  res.json({ ...modelEntry(m), id: requested, canonical_id: m.id });
});

async function chatCompletions(req, res) {
  const body = req.body || {};
  const rawMessages = Array.isArray(body.messages) ? body.messages : null;
  if (!rawMessages || !rawMessages.length) {
    return oaiError(res, 400, 'messages must be a non-empty array', 'invalid_request_error', 'invalid_messages');
  }
  const messages = limitApiMessages(rawMessages);
  const clientId = apiClientId(req);
  const tools = tc.normalizeTools(body);
  const choice = tc.normalizeToolChoice(body.tool_choice, tools);
  const responseFormat = body.response_format;
  const parallel = body.parallel_tool_calls !== false;
  const modelReq = String(body.model || (req.params && req.params.deployment) || DEFAULT_MODEL);
  const sessionId = body.user || body.conversation_id || body.session_id ||
    req.header('x-session-id') || req.header('x-conversation-id') || req.header('user');
  const skey = sessionKey('oai:', clientId, sessionId);
  const images = tc.lastUserImages(messages).slice(0, 4);
  const maxTokens = parseInt(body.max_tokens || body.max_completion_tokens || '0', 10) || 0;
  const stop = tc.normalizeStop(body.stop);
  const stream = !!body.stream;
  const includeUsage = !!(body.stream_options && body.stream_options.include_usage);
  const id = openaiId();
  const created = Math.floor(Date.now() / 1000);
  stats.requests++;

  let prepared;
  try {
    prepared = await prepareApiCall({ clientId, sessionKey: skey, messages, tools, choice, responseFormat, parallel });
  } catch (e) {
    return oaiError(res, upstreamStatus(e), upstreamMessage(e), 'api_error', e.code || 'upstream_error');
  }

  if (!stream) {
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const out = await runEngine({
        clientId, sessionKey: skey, chatId: prepared.chatId, prompt: prepared.prompt,
        isDelta: prepared.isDelta, deltaMessages: prepared.delta, messages, tools, choice,
        model: DEFAULT_MODEL, images, signal: abort.signal, responseFormat, stop, maxTokens,
      });
      if (!skey) driver.closeChat(prepared.chatId).catch(() => {});
      res.setHeader('X-Model-Served', DEFAULT_MODEL);
      const message = {
        role: 'assistant',
        content: out.calls.length ? (out.text || null) : out.text,
        refusal: null,
      };
      if (out.calls.length) {
        message.tool_calls = oaiToolCalls(out.calls);
        if (Array.isArray(body.functions) && !Array.isArray(body.tools)) {
          message.function_call = { name: out.calls[0].name, arguments: out.calls[0].arguments };
        }
      }
      return res.json({
        id, object: 'chat.completion', created, model: modelReq,
        system_fingerprint: 'fp_gateway',
        choices: [{
          index: 0,
          message,
          finish_reason: out.calls.length ? 'tool_calls' : out.finish,
          logprobs: null,
        }],
        usage: out.usage,
      });
    } catch (e) {
      if (!skey) driver.closeChat(prepared.chatId).catch(() => {});
      return oaiError(res, upstreamStatus(e), upstreamMessage(e), 'api_error', e.code || 'upstream_error');
    }
  }

  res.status(200).set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Model-Served': DEFAULT_MODEL,
  });
  res.flushHeaders();
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const base = { id, object: 'chat.completion.chunk', created, model: modelReq, system_fingerprint: 'fp_gateway' };
  sseChunk(res, { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });

  const buffered = (tools.length > 0 && choice.type !== 'none') || stop.length > 0 || !!responseFormat || maxTokens > 0;
  const onDelta = buffered ? null : (d) => {
    if (!d || d.startsWith('\u0000')) return;
    sseChunk(res, { ...base, choices: [{ index: 0, delta: { content: d }, finish_reason: null }] });
  };

  try {
    const out = await runEngine({
      clientId, sessionKey: skey, chatId: prepared.chatId, prompt: prepared.prompt,
      isDelta: prepared.isDelta, deltaMessages: prepared.delta, messages, tools, choice,
      model: DEFAULT_MODEL, images, signal: abort.signal, onDelta, responseFormat, stop, maxTokens,
    });
    if (buffered) {
      if (out.text) writeOaiContent(res, base, out.text);
      if (out.calls.length) writeOaiTools(res, base, out.calls);
    }
    const finish = out.calls.length ? 'tool_calls' : out.finish;
    sseChunk(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
    if (includeUsage) sseChunk(res, { ...base, choices: [], usage: out.usage });
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (e) {
    oaiError(res, upstreamStatus(e), upstreamMessage(e), 'api_error', e.code || 'upstream_error');
  } finally {
    if (!skey) driver.closeChat(prepared.chatId).catch(() => {});
  }
}

app.post(['/v1/chat/completions', '/chat/completions'], (req, res) => {
  chatCompletions(req, res).catch((e) => oaiError(res, 500, e.message || 'internal error', 'api_error', 'internal_error'));
});
app.post('/openai/deployments/:deployment/chat/completions', (req, res) => {
  chatCompletions(req, res).catch((e) => oaiError(res, 500, e.message || 'internal error', 'api_error', 'internal_error'));
});

// Legacy text completions
async function legacyCompletions(req, res) {
  const body = req.body || {};
  const prompt = Array.isArray(body.prompt) ? body.prompt.join('\n') : String(body.prompt || '');
  if (!prompt.trim()) return oaiError(res, 400, 'prompt is required');
  const messages = [{ role: 'user', content: prompt }];
  const clientId = apiClientId(req);
  const sessionId = body.user || req.header('x-session-id');
  const skey = sessionKey('cmpl:', clientId, sessionId);
  const modelReq = String(body.model || (req.params && req.params.deployment) || DEFAULT_MODEL);
  const id = completionId();
  const created = Math.floor(Date.now() / 1000);
  const maxTokens = parseInt(body.max_tokens || '0', 10) || 0;
  const stop = tc.normalizeStop(body.stop);
  const stream = !!body.stream;
  stats.requests++;
  const prepared = await prepareApiCall({ clientId, sessionKey: skey, messages, tools: [], choice: { type: 'none', name: null }, responseFormat: null, parallel: true });
  if (!stream) {
    try {
      const out = await runEngine({
        clientId, sessionKey: skey, chatId: prepared.chatId, prompt: prepared.prompt,
        isDelta: prepared.isDelta, deltaMessages: prepared.delta, messages, tools: [], choice: { type: 'none', name: null },
        model: DEFAULT_MODEL, images: [], signal: undefined, responseFormat: null, stop, maxTokens,
      });
      if (!skey) driver.closeChat(prepared.chatId).catch(() => {});
      return res.json({
        id, object: 'text_completion', created, model: modelReq,
        choices: [{ text: out.text, index: 0, logprobs: null, finish_reason: out.finish }],
        usage: out.usage,
      });
    } catch (e) {
      if (!skey) driver.closeChat(prepared.chatId).catch(() => {});
      return oaiError(res, upstreamStatus(e), upstreamMessage(e), 'api_error', e.code || 'upstream_error');
    }
  }
  res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'X-Model-Served': DEFAULT_MODEL });
  res.flushHeaders();
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const base = { id, object: 'text_completion', created, model: modelReq };
  const buffered = stop.length > 0 || maxTokens > 0;
  const onDelta = buffered ? null : (d) => {
    if (!d || d.startsWith('\u0000')) return;
    sseChunk(res, { ...base, choices: [{ text: d, index: 0, logprobs: null, finish_reason: null }] });
  };
  try {
    const out = await runEngine({
      clientId, sessionKey: skey, chatId: prepared.chatId, prompt: prepared.prompt,
      isDelta: prepared.isDelta, deltaMessages: prepared.delta, messages, tools: [], choice: { type: 'none', name: null },
      model: DEFAULT_MODEL, images: [], signal: abort.signal, onDelta, responseFormat: null, stop, maxTokens,
    });
    if (buffered) {
      for (const part of chunks(out.text)) {
        sseChunk(res, { ...base, choices: [{ text: part, index: 0, logprobs: null, finish_reason: null }] });
      }
    }
    sseChunk(res, { ...base, choices: [{ text: '', index: 0, logprobs: null, finish_reason: out.finish }] });
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (e) {
    oaiError(res, upstreamStatus(e), upstreamMessage(e), 'api_error', e.code || 'upstream_error');
  } finally {
    if (!skey) driver.closeChat(prepared.chatId).catch(() => {});
  }
}

app.post(['/v1/completions', '/completions'], (req, res) => {
  legacyCompletions(req, res).catch((e) => oaiError(res, 500, e.message || 'internal error', 'api_error', 'internal_error'));
});
app.post('/openai/deployments/:deployment/completions', (req, res) => {
  legacyCompletions(req, res).catch((e) => oaiError(res, 500, e.message || 'internal error', 'api_error', 'internal_error'));
});

app.post(['/v1/embeddings', '/embeddings'], (req, res) => {
  oaiError(res, 501, 'Embeddings are not available: this gateway drives a chat website. Point RAG features at a real embedding provider.', 'invalid_request_error', 'embeddings_not_supported');
});

// ---------- Anthropic Messages API (Claude Code compatible) ----------

async function anthropicMessages(req, res) {
  const body = req.body || {};
  if (!Array.isArray(body.messages) || !body.messages.length) {
    return anthropicError(res, 400, 'invalid_request_error', 'messages must be a non-empty array');
  }
  const conv = tc.fromAnthropic(body);
  const messages = limitApiMessages(conv.systemText
    ? [{ role: 'system', content: conv.systemText }, ...conv.messages]
    : conv.messages);
  if (!messages.some((m) => m.role === 'user' || m.role === 'tool')) {
    return anthropicError(res, 400, 'invalid_request_error', 'at least one user message is required');
  }
  const clientId = apiClientId(req);
  const sid = (body.metadata && body.metadata.user_id) ||
    req.header('x-session-id') || req.header('x-user-id') || req.header('user');
  const skey = sessionKey('anth:', clientId, sid);
  const modelReq = String(body.model || DEFAULT_MODEL);
  const maxTokens = parseInt(body.max_tokens || '0', 10) || 0;
  const stop = tc.normalizeStop(body.stop_sequences);
  const stream = !!body.stream;
  const id = 'msg_' + crypto.randomBytes(12).toString('hex');
  const images = tc.lastUserImages(conv.messages).slice(0, 4);
  stats.requests++;

  let prepared;
  try {
    prepared = await prepareApiCall({
      clientId, sessionKey: skey, messages, tools: conv.tools,
      choice: conv.choice, responseFormat: null, parallel: true,
    });
  } catch (e) {
    return anthropicError(res, upstreamStatus(e), 'api_error', upstreamMessage(e));
  }

  const makeResponse = (out) => ({
    id, type: 'message', role: 'assistant', model: modelReq,
    content: tc.anthropicContent(out.text, out.calls),
    stop_reason: out.calls.length ? 'tool_use' : (out.finish === 'length' ? 'max_tokens' : 'end_turn'),
    stop_sequence: null,
    usage: { input_tokens: out.usage.prompt_tokens, output_tokens: out.usage.completion_tokens },
  });

  if (!stream) {
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const out = await runEngine({
        clientId, sessionKey: skey, chatId: prepared.chatId, prompt: prepared.prompt,
        isDelta: prepared.isDelta, deltaMessages: prepared.delta, messages,
        tools: conv.tools, choice: conv.choice, model: DEFAULT_MODEL, images,
        signal: abort.signal, responseFormat: null, stop, maxTokens,
      });
      if (!skey) driver.closeChat(prepared.chatId).catch(() => {});
      res.setHeader('X-Model-Served', DEFAULT_MODEL);
      return res.json(makeResponse(out));
    } catch (e) {
      if (!skey) driver.closeChat(prepared.chatId).catch(() => {});
      return anthropicError(res, upstreamStatus(e), 'api_error', upstreamMessage(e));
    }
  }

  res.status(200).set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Model-Served': DEFAULT_MODEL,
  });
  res.flushHeaders();
  const abort = new AbortController();
  res.on('close', () => abort.abort());

  const buffered = conv.tools.length > 0 || stop.length > 0 || maxTokens > 0;
  const inputTokens = tc.estimateTokens(prepared.prompt);
  tc.sseData(res, 'message_start', {
    type: 'message_start',
    message: {
      id, type: 'message', role: 'assistant', model: modelReq, content: [],
      stop_reason: null, stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 0 },
    },
  });

  let liveIndex = 0;
  let liveOpen = false;
  if (!buffered) {
    tc.sseData(res, 'content_block_start', {
      type: 'content_block_start', index: liveIndex,
      content_block: { type: 'text', text: '' },
    });
    liveOpen = true;
  }
  const onDelta = buffered ? null : (d) => {
    if (!d || d.startsWith('\u0000')) return;
    tc.sseData(res, 'content_block_delta', {
      type: 'content_block_delta', index: liveIndex,
      delta: { type: 'text_delta', text: d },
    });
  };

  try {
    const out = await runEngine({
      clientId, sessionKey: skey, chatId: prepared.chatId, prompt: prepared.prompt,
      isDelta: prepared.isDelta, deltaMessages: prepared.delta, messages,
      tools: conv.tools, choice: conv.choice, model: DEFAULT_MODEL, images,
      signal: abort.signal, onDelta, responseFormat: null, stop, maxTokens,
    });
    if (!buffered) {
      if (liveOpen) {
        tc.sseData(res, 'content_block_stop', { type: 'content_block_stop', index: liveIndex });
        liveIndex++;
      }
    } else {
      let index = 0;
      if (out.text) {
        tc.sseData(res, 'content_block_start', {
          type: 'content_block_start', index, content_block: { type: 'text', text: '' },
        });
        for (const part of chunks(out.text, 64)) {
          tc.sseData(res, 'content_block_delta', {
            type: 'content_block_delta', index, delta: { type: 'text_delta', text: part },
          });
        }
        tc.sseData(res, 'content_block_stop', { type: 'content_block_stop', index });
        index++;
      }
      for (const call of out.calls) {
        tc.sseData(res, 'content_block_start', {
          type: 'content_block_start', index,
          content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
        });
        for (const part of chunks(call.arguments, 64)) {
          tc.sseData(res, 'content_block_delta', {
            type: 'content_block_delta', index,
            delta: { type: 'input_json_delta', partial_json: part },
          });
        }
        tc.sseData(res, 'content_block_stop', { type: 'content_block_stop', index });
        index++;
      }
      if (!out.text && !out.calls.length) {
        tc.sseData(res, 'content_block_start', {
          type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' },
        });
        tc.sseData(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
      }
    }

    const stopReason = out.calls.length ? 'tool_use' : (out.finish === 'length' ? 'max_tokens' : 'end_turn');
    tc.sseData(res, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: out.usage.completion_tokens },
    });
    tc.sseData(res, 'message_stop', { type: 'message_stop' });
    res.end();
  } catch (e) {
    anthropicError(res, upstreamStatus(e), 'api_error', upstreamMessage(e));
  } finally {
    if (!skey) driver.closeChat(prepared.chatId).catch(() => {});
  }
}

app.post(['/v1/messages', '/messages'], (req, res) => {
  anthropicMessages(req, res).catch((e) => anthropicError(res, 500, 'api_error', e.message || 'internal error'));
});

app.post(['/v1/messages/count_tokens', '/messages/count_tokens'], (req, res) => {
  try {
    const conv = tc.fromAnthropic(req.body || {});
    const messages = conv.systemText
      ? [{ role: 'system', content: conv.systemText }, ...conv.messages]
      : conv.messages;
    const prompt = tc.buildFullPrompt(messages, conv.tools, conv.choice);
    res.json({ input_tokens: tc.estimateTokens(prompt) });
  } catch (e) {
    anthropicError(res, 400, 'invalid_request_error', e.message);
  }
});

// ---------- Ollama-compatible ----------

function ollamaModel() {
  return {
    name: 'gpt-6:latest',
    model: 'gpt-6:latest',
    modified_at: new Date(STARTED).toISOString(),
    size: 0,
    digest: 'sha256:' + crypto.createHash('sha256').update('gpt-6-gateway').digest('hex'),
    details: {
      parent_model: '', format: 'api', family: 'gpt6', families: ['gpt6'],
      parameter_size: 'unknown', quantization_level: 'none',
    },
  };
}

app.get('/api/version', (req, res) => res.json({ version: '0.5.0-gateway' }));
app.get('/api/tags', (req, res) => res.json({ models: [ollamaModel()] }));
app.post('/api/show', (req, res) => {
  res.json({
    ...ollamaModel(),
    modelfile: '# AI Gateway: gpt-6 is served by a browser-driven upstream\nFROM gpt-6',
    parameters: '',
    template: '{{ .Prompt }}',
    capabilities: ['completion', 'tools'],
    model_info: {
      'general.architecture': 'gpt6',
      'general.name': 'GPT-6 Gateway',
      'gpt6.context_length': context.budget(),
    },
  });
});

async function ollamaChat(req, res) {
  const body = req.body || {};
  const messages = limitApiMessages(Array.isArray(body.messages) ? body.messages : null);
  if (!messages || !messages.length) return res.status(400).json({ error: 'messages must be a non-empty array' });
  const clientId = apiClientId(req);
  const sid = req.header('x-session-id') || req.header('x-conversation-id') || req.header('user');
  const skey = sessionKey('oll:', clientId, sid);
  const tools = tc.normalizeTools(body);
  const choice = tc.normalizeToolChoice('auto', tools);
  const modelReq = String(body.model || DEFAULT_MODEL);
  const modelOut = modelReq.includes(':') ? modelReq : modelReq + ':latest';
  const generate = !!body._generate;
  const stream = body.stream !== false;
  const options = body.options && typeof body.options === 'object' ? body.options : {};
  const stop = tc.normalizeStop(options.stop || body.stop);
  const maxTokens = parseInt(options.num_predict || body.max_tokens || '0', 10) || 0;
  const images = tc.lastUserImages(messages).slice(0, 4);
  stats.requests++;

  const prepared = await prepareApiCall({
    clientId, sessionKey: skey, messages, tools, choice, responseFormat: null, parallel: true,
  });
  const created_at = new Date().toISOString();
  const started = Date.now();
  const buffered = tools.length > 0 || stop.length > 0 || maxTokens > 0;

  if (!stream) {
    try {
      const out = await runEngine({
        clientId, sessionKey: skey, chatId: prepared.chatId, prompt: prepared.prompt,
        isDelta: prepared.isDelta, deltaMessages: prepared.delta, messages, tools, choice,
        model: DEFAULT_MODEL, images, signal: undefined, responseFormat: null, stop, maxTokens,
      });
      if (!skey) driver.closeChat(prepared.chatId).catch(() => {});
      const meta = {
        model: modelOut, created_at, done: true,
        done_reason: out.calls.length ? 'tool_calls' : 'stop',
        total_duration: (Date.now() - started) * 1e6,
        prompt_eval_count: out.usage.prompt_tokens, eval_count: out.usage.completion_tokens,
      };
      if (generate) return res.json({ ...meta, response: out.text || '' });
      const msg = { role: 'assistant', content: out.text || '' };
      if (out.calls.length) {
        msg.tool_calls = out.calls.map((c) => ({ function: { name: c.name, arguments: tc.safeJson(c.arguments) } }));
      }
      return res.json({ ...meta, message: msg });
    } catch (e) {
      if (!skey) driver.closeChat(prepared.chatId).catch(() => {});
      return res.status(upstreamStatus(e)).json({ error: upstreamMessage(e) });
    }
  }

  res.status(200).set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const write = (obj) => { if (!res.writableEnded) res.write(JSON.stringify(obj) + '\n'); };
  const textChunk = (text) => (generate
    ? { model: modelOut, created_at, response: text, done: false }
    : { model: modelOut, created_at, message: { role: 'assistant', content: text }, done: false });
  const onDelta = buffered ? null : (d) => {
    if (!d || d.startsWith('\u0000')) return;
    write(textChunk(d));
  };
  try {
    const out = await runEngine({
      clientId, sessionKey: skey, chatId: prepared.chatId, prompt: prepared.prompt,
      isDelta: prepared.isDelta, deltaMessages: prepared.delta, messages, tools, choice,
      model: DEFAULT_MODEL, images, signal: abort.signal, onDelta, responseFormat: null, stop, maxTokens,
    });
    if (buffered && out.text) {
      for (const part of chunks(out.text)) write(textChunk(part));
    }
    if (out.calls.length) {
      const calls = out.calls.map((c) => ({ function: { name: c.name, arguments: tc.safeJson(c.arguments) } }));
      write(generate
        ? { model: modelOut, created_at, response: '', done: false, tool_calls: calls }
        : { model: modelOut, created_at, message: { role: 'assistant', content: '', tool_calls: calls }, done: false });
    }
    write({
      model: modelOut, created_at,
      ...(generate ? { response: '' } : { message: { role: 'assistant', content: '' } }),
      done: true,
      done_reason: out.calls.length ? 'tool_calls' : 'stop',
      total_duration: (Date.now() - started) * 1e6,
      prompt_eval_count: out.usage.prompt_tokens, eval_count: out.usage.completion_tokens,
    });
    res.end();
  } catch (e) {
    write({ error: upstreamMessage(e), done: true });
    res.end();
  } finally {
    if (!skey) driver.closeChat(prepared.chatId).catch(() => {});
  }
}

app.get('/api/ps', (req, res) => {
  res.json({ models: [{ ...ollamaModel(), expires_at: new Date(Date.now() + 3600_000).toISOString(), size_vram: 0 }] });
});

app.post('/api/embeddings', (req, res) => {
  res.status(501).json({ error: 'Embeddings are not available: this gateway drives a chat website.' });
});

app.post('/api/generate', async (req, res) => {
  const body = req.body || {};
  const prompt = String(body.prompt || '');
  if (!prompt.trim()) return res.status(400).json({ error: 'prompt is required' });
  const images = Array.isArray(body.images) ? body.images.slice(0, 4).map((raw) => {
    let url = String(raw || '');
    if (url && !/^data:/i.test(url)) url = 'data:image/png;base64,' + url;
    return { type: 'image_url', image_url: { url } };
  }).filter((p) => p.image_url.url) : [];
  const content = images.length ? [{ type: 'text', text: prompt }, ...images] : prompt;
  const messages = [];
  if (body.system) messages.push({ role: 'system', content: String(body.system) });
  messages.push({ role: 'user', content });
  req.body = { ...body, messages, stream: body.stream !== false, _generate: true };
  return ollamaChat(req, res);
});

// ---------- OpenAI Responses API (Codex CLI and newer SDKs) ----------

// Responses clients chain turns with previous_response_id instead of resending
// the whole transcript. Keep a bounded, per-client store of the exact messages
// we delivered so the next request can continue in the same live tab.
const responseStore = new Map();

function responsesId() { return 'resp_' + crypto.randomBytes(12).toString('hex'); }
function responsesItemId(prefix) { return prefix + '_' + crypto.randomBytes(10).toString('hex'); }

function getResponseRecord(id, clientId) {
  const rec = id ? responseStore.get(id) : null;
  if (!rec) return null;
  if (rec.clientId !== clientId || Date.now() - rec.updatedAt > API_SESSION_TTL_MS) {
    if (rec.clientId === clientId) responseStore.delete(id);
    return null;
  }
  return rec;
}
function putResponseRecord(rec) {
  responseStore.set(rec.id, rec);
  if (responseStore.size > API_SESSION_CAP) {
    let oldestId = null, oldest = Infinity;
    for (const [id, r] of responseStore) if (r.updatedAt < oldest) { oldest = r.updatedAt; oldestId = id; }
    if (oldestId) responseStore.delete(oldestId);
  }
}

function responsesContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const p of content) {
    if (!p) continue;
    if (typeof p === 'string') { parts.push({ type: 'text', text: p }); continue; }
    if (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') {
      if (p.text) parts.push({ type: 'text', text: p.text });
    } else if (p.type === 'input_image' || p.type === 'image_url') {
      let url = p.image_url || p.url;
      if (url && typeof url === 'object') url = url.url;
      if (url) parts.push({ type: 'image_url', image_url: { url } });
    }
  }
  if (!parts.length) return '';
  if (parts.every((p) => p.type === 'text')) return parts.map((p) => p.text).join('\n');
  return parts;
}

function responsesInputMessages(input) {
  if (typeof input === 'string') return input.trim() ? [{ role: 'user', content: input }] : [];
  if (!Array.isArray(input)) return [];
  const out = [];
  let pendingCalls = [];
  const flushCalls = () => {
    if (!pendingCalls.length) return;
    out.push({ role: 'assistant', content: '', tool_calls: pendingCalls });
    pendingCalls = [];
  };
  for (const item of input) {
    if (!item) continue;
    if (typeof item === 'string') { flushCalls(); out.push({ role: 'user', content: item }); continue; }
    const type = item.type || (item.role ? 'message' : '');
    if (type === 'function_call') {
      let args = item.arguments;
      if (args == null) args = {};
      if (typeof args !== 'string') { try { args = JSON.stringify(args); } catch { args = '{}'; } }
      pendingCalls.push({
        id: item.call_id || item.id || responsesItemId('call'),
        type: 'function',
        function: { name: String(item.name || ''), arguments: args },
      });
      continue;
    }
    flushCalls();
    if (type === 'function_call_output' || type === 'computer_call_output') {
      const output = item.output !== undefined ? item.output : item.content;
      const text = typeof output === 'string' ? output : (tc.textFromContent(output) || JSON.stringify(output || {}));
      out.push({ role: 'tool', tool_call_id: item.call_id || item.id || '', content: text || '(empty)' });
      continue;
    }
    if (type === 'message' || item.role) {
      const role = item.role === 'developer' ? 'system' : (item.role || 'user');
      if (!['user', 'assistant', 'system'].includes(role)) continue;
      const content = responsesContent(item.content);
      const hasContent = Array.isArray(content) ? content.length > 0 : !!(content && content.trim());
      if (hasContent) out.push({ role, content });
    }
  }
  flushCalls();
  return out;
}

function responsesTools(tools) {
  if (!Array.isArray(tools)) return [];
  const mapped = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    if (t.type && t.type !== 'function') continue; // built-in hosted tools are not available here
    if (t.function) mapped.push(t);
    else if (t.name) mapped.push({ type: 'function', function: t });
  }
  return tc.normalizeTools({ tools: mapped });
}

function responsesChoice(choice, tools) {
  if (!choice) return tc.normalizeToolChoice('auto', tools);
  if (typeof choice === 'string') return tc.normalizeToolChoice(choice, tools);
  if (choice && choice.type === 'function' && choice.name) {
    return tc.normalizeToolChoice({ type: 'function', function: { name: choice.name } }, tools);
  }
  return tc.normalizeToolChoice(choice, tools);
}

function responsesUsage(out) {
  const input = out.usage.prompt_tokens;
  const output = out.usage.completion_tokens;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: input + output,
  };
}

function responsesOutput(out) {
  const items = [];
  if (out.text) {
    items.push({
      id: responsesItemId('msg'),
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: out.text, annotations: [], logprobs: [] }],
    });
  }
  for (const call of out.calls) {
    items.push({
      id: responsesItemId('fc'),
      type: 'function_call',
      status: 'completed',
      arguments: call.arguments,
      call_id: call.id,
      name: call.name,
    });
  }
  return items;
}

function responsesObject({ id, createdAt, model, body, status, output, usage, error, previousId }) {
  const text = (output || [])
    .filter((i) => i.type === 'message')
    .flatMap((i) => i.content || [])
    .filter((p) => p.type === 'output_text')
    .map((p) => p.text)
    .join('');
  const obj = {
    id,
    object: 'response',
    created_at: createdAt,
    status,
    error: error || null,
    incomplete_details: null,
    instructions: body.instructions ? String(body.instructions) : null,
    max_output_tokens: body.max_output_tokens != null ? parseInt(body.max_output_tokens, 10) || null : null,
    model,
    output: output || [],
    parallel_tool_calls: body.parallel_tool_calls !== false,
    previous_response_id: previousId || null,
    reasoning: { effort: null, summary: null },
    store: body.store !== false,
    temperature: body.temperature != null ? body.temperature : 1,
    text: body.text || { format: { type: 'text' } },
    tool_choice: body.tool_choice || 'auto',
    tools: Array.isArray(body.tools) ? body.tools : [],
    top_p: body.top_p != null ? body.top_p : 1,
    truncation: 'disabled',
    usage: usage || null,
    user: body.user || null,
    metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
  };
  if (status === 'completed') obj.output_text = text;
  return obj;
}

function responseSse(res, type, payload, seq) {
  if (res.writableEnded || res.destroyed) return false;
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload, sequence_number: seq.n++ })}\n\n`);
  return true;
}

function emitResponseTextItem(res, seq, item, text) {
  const outputIndex = item.output_index;
  responseSse(res, 'response.output_item.added', {
    output_index: outputIndex,
    item: { id: item.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
  }, seq);
  responseSse(res, 'response.content_part.added', {
    item_id: item.id, output_index: outputIndex, content_index: 0,
    part: { type: 'output_text', text: '', annotations: [] },
  }, seq);
  for (const part of chunks(text, 48)) {
    responseSse(res, 'response.output_text.delta', {
      item_id: item.id, output_index: outputIndex, content_index: 0, delta: part,
    }, seq);
  }
  const donePart = { type: 'output_text', text, annotations: [], logprobs: [] };
  responseSse(res, 'response.output_text.done', {
    item_id: item.id, output_index: outputIndex, content_index: 0, text,
  }, seq);
  responseSse(res, 'response.content_part.done', {
    item_id: item.id, output_index: outputIndex, content_index: 0, part: donePart,
  }, seq);
  responseSse(res, 'response.output_item.done', {
    output_index: outputIndex,
    item: { id: item.id, type: 'message', status: 'completed', role: 'assistant', content: [donePart] },
  }, seq);
}

function emitResponseCallItem(res, seq, item, call) {
  const outputIndex = item.output_index;
  responseSse(res, 'response.output_item.added', {
    output_index: outputIndex,
    item: {
      id: item.id, type: 'function_call', status: 'in_progress',
      arguments: '', call_id: call.id, name: call.name,
    },
  }, seq);
  for (const part of chunks(call.arguments, 48)) {
    responseSse(res, 'response.function_call_arguments.delta', {
      item_id: item.id, output_index: outputIndex, delta: part,
    }, seq);
  }
  responseSse(res, 'response.function_call_arguments.done', {
    item_id: item.id, output_index: outputIndex, arguments: call.arguments,
  }, seq);
  responseSse(res, 'response.output_item.done', {
    output_index: outputIndex,
    item: {
      id: item.id, type: 'function_call', status: 'completed',
      arguments: call.arguments, call_id: call.id, name: call.name,
    },
  }, seq);
}

async function responsesApi(req, res) {
  const body = req.body || {};
  const clientId = apiClientId(req);
  const previousId = body.previous_response_id ? String(body.previous_response_id) : '';
  const previous = previousId ? getResponseRecord(previousId, clientId) : null;
  let inputMessages = responsesInputMessages(body.input);
  if (!inputMessages.length && !previous && previousId) {
    return oaiError(res, 400, 'input is required (or previous_response_id is unknown)', 'invalid_request_error', 'invalid_input');
  }
  if (!inputMessages.length && !previous) {
    return oaiError(res, 400, 'input is required', 'invalid_request_error', 'invalid_input');
  }

  // Reconstruct the chained conversation. If the client re-sent the full
  // history anyway, use it verbatim; otherwise append the new items.
  let messages;
  if (previous) {
    const full = inputMessages.length >= previous.messages.length &&
      tc.fingerprint(inputMessages.slice(0, previous.messages.length)) === previous.fingerprint;
    messages = full ? inputMessages : [...previous.messages, ...inputMessages];
  } else {
    messages = inputMessages;
  }

  if (body.instructions) {
    const sys = String(body.instructions);
    if (!messages.length || messages[0].role !== 'system') messages = [{ role: 'system', content: sys }, ...messages];
  }
  messages = limitApiMessages(messages);

  const id = responsesId();
  const sid = body.user || body.conversation_id || req.header('x-session-id') || req.header('x-conversation-id') || req.header('user');
  const skey = previous ? previous.skey : sessionKey('resp:', clientId, sid || previousId || id);
  const modelReq = String(body.model || DEFAULT_MODEL);
  const tools = responsesTools(body.tools);
  const choice = responsesChoice(body.tool_choice, tools);
  const parallel = body.parallel_tool_calls !== false;
  const maxTokens = parseInt(body.max_output_tokens || '0', 10) || 0;
  const stop = [];
  const stream = !!body.stream;
  const images = tc.lastUserImages(messages).slice(0, 4);
  const createdAt = Math.floor(Date.now() / 1000);
  let responseFormat = null;
  if (body.text && body.text.format) {
    const f = body.text.format;
    if (f.type === 'json_object') responseFormat = { type: 'json_object' };
    else if (f.type === 'json_schema' && f.schema) responseFormat = { type: 'json_schema', json_schema: { name: f.name || 'output', schema: f.schema } };
  }
  stats.requests++;

  let prepared;
  try {
    prepared = await prepareApiCall({
      clientId, sessionKey: skey, messages, tools, choice, responseFormat, parallel,
    });
  } catch (e) {
    stats.errors++;
    return oaiError(res, upstreamStatus(e), upstreamMessage(e), 'api_error', e.code || 'upstream_error');
  }

  const common = { clientId, sessionKey: skey, chatId: prepared.chatId, prompt: prepared.prompt, isDelta: prepared.isDelta, deltaMessages: prepared.delta, messages, tools, choice, model: DEFAULT_MODEL, images, responseFormat, stop, maxTokens };
  const finishRecord = (out, responseObj) => {
    putResponseRecord({
      id, clientId, skey, chatId: prepared.chatId,
      messages: out.nextMessages,
      fingerprint: tc.fingerprint(out.nextMessages),
      updatedAt: Date.now(),
      response: responseObj,
    });
  };

  if (!stream) {
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const out = await runEngine({ ...common, signal: abort.signal, onDelta: () => {} });
      const output = responsesOutput(out);
      const responseObj = responsesObject({
        id, createdAt, model: modelReq, body, status: 'completed', output,
        usage: responsesUsage(out), previousId,
      });
      finishRecord(out, responseObj);
      res.setHeader('X-Model-Served', DEFAULT_MODEL);
      return res.json(responseObj);
    } catch (e) {
      stats.errors++;
      return oaiError(res, upstreamStatus(e), upstreamMessage(e), 'api_error', e.code || 'upstream_error');
    }
  }

  res.status(200).set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Model-Served': DEFAULT_MODEL,
    'OpenAI-Beta': 'responses=experimental',
  });
  res.flushHeaders();
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const seq = { n: 0 };
  const initial = responsesObject({
    id, createdAt, model: modelReq, body, status: 'in_progress', output: [], usage: null, previousId,
  });
  responseSse(res, 'response.created', { response: initial }, seq);
  responseSse(res, 'response.in_progress', { response: initial }, seq);

  const buffered = tools.length > 0 || maxTokens > 0 || !!responseFormat;
  let liveItem = null;
  if (!buffered) {
    liveItem = { id: responsesItemId('msg'), type: 'message', status: 'in_progress', role: 'assistant', content: [] };
    responseSse(res, 'response.output_item.added', { output_index: 0, item: liveItem }, seq);
    responseSse(res, 'response.content_part.added', {
      item_id: liveItem.id, output_index: 0, content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    }, seq);
  }
  const onDelta = buffered ? null : (d) => {
    if (!d || d.startsWith('\u0000')) return;
    responseSse(res, 'response.output_text.delta', {
      item_id: liveItem.id, output_index: 0, content_index: 0, delta: d,
    }, seq);
  };

  try {
    const out = await runEngine({ ...common, signal: abort.signal, onDelta });
    const output = responsesOutput(out);
    const completed = responsesObject({
      id, createdAt, model: modelReq, body, status: 'completed', output,
      usage: responsesUsage(out), previousId,
    });
    finishRecord(out, completed);

    if (buffered) {
      output.forEach((item, index) => {
        if (item.type === 'message') {
          emitResponseTextItem(res, seq, { ...item, output_index: index }, out.text);
        }
      });
      output.filter((i) => i.type === 'function_call').forEach((item, i) => {
        const call = out.calls[i];
        const index = output.indexOf(item);
        if (call) emitResponseCallItem(res, seq, { ...item, output_index: index }, call);
      });
    } else {
      const donePart = { type: 'output_text', text: out.text, annotations: [], logprobs: [] };
      responseSse(res, 'response.output_text.done', {
        item_id: liveItem.id, output_index: 0, content_index: 0, text: out.text,
      }, seq);
      responseSse(res, 'response.content_part.done', {
        item_id: liveItem.id, output_index: 0, content_index: 0, part: donePart,
      }, seq);
      responseSse(res, 'response.output_item.done', {
        output_index: 0,
        item: { id: liveItem.id, type: 'message', status: 'completed', role: 'assistant', content: [donePart] },
      }, seq);
    }

    responseSse(res, 'response.completed', { response: completed }, seq);
    res.end();
  } catch (e) {
    stats.errors++;
    const failed = responsesObject({
      id, createdAt, model: modelReq, body, status: 'failed', output: [], usage: null,
      previousId, error: { code: e.code || 'upstream_error', message: upstreamMessage(e) },
    });
    responseSse(res, 'response.failed', { response: failed }, seq);
    res.end();
  }
}

app.post(['/v1/responses', '/responses'], (req, res) => {
  responsesApi(req, res).catch((e) => oaiError(res, 500, e.message || 'internal error', 'api_error', 'internal_error'));
});

app.post(['/v1/responses/input_tokens', '/responses/input_tokens'], (req, res) => {
  try {
    const body = req.body || {};
    let messages = responsesInputMessages(body.input);
    if (body.instructions && (!messages.length || messages[0].role !== 'system')) {
      messages = [{ role: 'system', content: String(body.instructions) }, ...messages];
    }
    const tools = responsesTools(body.tools);
    const choice = responsesChoice(body.tool_choice, tools);
    const prompt = tc.buildFullPrompt(limitApiMessages(messages), tools, choice);
    res.json({ object: 'response.input_tokens', input_tokens: tc.estimateTokens(prompt) });
  } catch (e) {
    oaiError(res, 400, e.message || 'invalid input', 'invalid_request_error', 'invalid_input');
  }
});

app.get(['/v1/responses/:id', '/responses/:id'], (req, res) => {
  const clientId = apiClientId(req);
  const rec = getResponseRecord(req.params.id, clientId);
  if (!rec || !rec.response) return oaiError(res, 404, 'response not found', 'invalid_request_error', 'not_found');
  res.json(rec.response);
});

// ---------- health ----------

function healthPayload() {
  return {
    ok: true, ready: driver.status().ready, version: VERSION,
    upstream: driver.status().pointedAt, channel: driver.status().channel,
    models: MODELS.map((m) => m.id),
    api: {
      openai: true, responses: true, anthropic: true, ollama: true,
      tools: true, parallel_tool_calls: true, streaming: true,
    },
    endpoints: [
      '/v1/chat/completions', '/v1/completions', '/v1/responses', '/v1/models',
      '/v1/messages', '/v1/messages/count_tokens',
      '/api/chat', '/api/generate', '/api/tags',
    ],
  };
}
app.get(['/health', '/v1/health'], (req, res) => res.json(healthPayload()));

// API clients expect JSON even for misses and malformed bodies. Express's
// default handlers return HTML with a stack trace, which leaks local paths.
app.use((req, res, next) => {
  if (!/^\/(?:v1|api|openai)(?:\/|$)/.test(req.path)) return next();
  res.status(404).json({
    error: {
      message: `Unknown endpoint: ${req.method} ${req.path}`,
      type: 'invalid_request_error', param: null, code: 'not_found',
    },
  });
});
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = Number(err.status || err.statusCode) || 500;
  const invalid = status >= 400 && status < 500;
  const message = status === 413 ? 'Request body too large'
    : invalid ? 'Invalid request body'
      : 'Internal server error';
  if (status >= 500) log('request error:', err.message);
  if (/^\/v1\/messages(?:\/|$)/.test(req.path)) {
    return res.status(status).json({
      type: 'error',
      error: { type: invalid ? 'invalid_request_error' : 'api_error', message },
    });
  }
  return res.status(status).json({
    error: {
      message, type: invalid ? 'invalid_request_error' : 'server_error', param: null,
      code: status === 413 ? 'request_too_large' : invalid ? 'invalid_request' : 'internal_error',
    },
  });
});

// ---------- boot ----------
const server = http.createServer(app);
server.listen(PORT, HOST_IP, async () => {
  const loopback = /^(127\.0\.0\.1|localhost|::1)$/i.test(HOST_IP);
  const nets = require('os').networkInterfaces();
  const lan = [];
  for (const n of Object.values(nets)) for (const a of (n || [])) if (a.family === 'IPv4' && !a.internal) lan.push(`http://${a.address}:${PORT}`);
  log(`AI Gateway v${VERSION} → http://localhost:${PORT}`);
  if (!loopback && lan.length) log('LAN: ' + lan.join('  '));
  else if (loopback) log('bind: loopback only (set HOST=0.0.0.0 and AUTH_TOKEN for LAN access)');
  if (AUTH_TOKEN) log('auth enabled');
  await ensureDriver();
});

async function ensureDriver() {
  try { await driver.init(); log('engine:', driver.status().pointedAt, '| channel:', driver.status().channel); return true; }
  catch (e) { log('browser not ready:', e.message); return false; }
}

// Close the browser on Ctrl+C / SIGTERM so the persistent profile is released
// cleanly and no headless Edge process is left behind.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('shutting down (' + signal + ')');
  server.close();
  try { flushStores(); } catch {}
  const force = setTimeout(() => process.exit(0), 8000);
  force.unref?.();
  try { await driver.dispose(); } catch {}
  clearTimeout(force);
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = { app };
