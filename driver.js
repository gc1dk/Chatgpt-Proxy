'use strict';

// driver.js — drives the real AI website (chatgpt.com) in a fast persistent
// browser. Zero API keys. Uses Windows Edge by default (already installed, instant
// launch), then Chrome, then bundled Chromium. Every chat owns a live tab so the
// upstream keeps full conversational memory; when a tab is reopened or compacted,
// a bounded memory seed re-establishes context.

require('./env');
const fs = require('fs');
const path = require('path');

const ENGINE_URL = process.env.CHAT_ENGINE_URL || 'https://chatgpt.com/';
const PROFILE_DIR = process.env.PROFILE || path.join(__dirname, 'profile');
const MAX_PAGES = Math.max(1, parseInt(process.env.MAX_PAGES || '6', 10));
const HEADED = /^(1|true|yes|on)$/i.test(process.env.HEADED || '0');
const NO_SANDBOX = /^(1|true|yes)$/i.test(process.env.NO_SANDBOX || '0');
const VERBOSE = /^(1|true|yes)$/i.test(process.env.VERBOSE || '0');
const LOGIN_EMAIL = process.env.CHATGPT_EMAIL || '';
const LOGIN_PASSWORD = process.env.CHATGPT_PASSWORD || '';
const MOCK = /^(1|true|yes|mock)$/i.test(process.env.ENGINE_MOCK || '');
const MOCK_TOOL = process.env.ENGINE_MOCK_TOOL || '';
const MOCK_TOOL_ARGS = process.env.ENGINE_MOCK_TOOL_ARGS || '';
const USER_AGENT = process.env.USER_AGENT ||
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

const SEL = {
  textarea: ['textarea#mobile-composer-prompt', 'textarea#prompt-textarea', 'textarea[data-id="root"]', 'textarea'],
  editable: ['div#prompt-textarea[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]'],
  send: [
    'button[aria-label*="Send message"]',
    'button[data-testid="send-button"]',
    'button[aria-label*="Send"]',
    'button[type="submit"]',
  ],
  stop: [
    'button[data-testid="stop-button"]',
    'button[aria-label*="Stop generating"]',
    'button[aria-label*="Stop"]',
  ],
  stopText: 'button:has-text("Stop generating")',
  transcript: 'ol[data-conversation-transcript], ol[aria-label="Conversation"]',
  turn: 'li[data-message-role]',
  oldAssistant: '[data-message-author-role="assistant"] .markdown',
  oldUser: '[data-message-author-role="user"]',
  fileInput: 'input[type="file"]',
};

function log(...a) { console.log(new Date().toISOString().slice(11, 19), '[driver]', ...a); }
function verbose(...a) { if (VERBOSE) console.log(new Date().toISOString().slice(11, 19), '[driver]', ...a); }

let _context = null;
let _launch = { channel: null, source: 'none' };
let _initPromise = null;
const pages = new Map(); // chatId -> { page, model, seeded }
let lastUsed = 0;

// Serialize concurrent first calls (server boot and the first request both ask
// for a browser). Without this, a second launch can fight the first one over
// the persistent profile and waste several browser starts.
async function init() {
  if (_context) return _launch;
  if (!_initPromise) {
    _initPromise = initOnce().finally(() => { _initPromise = null; });
  }
  return _initPromise;
}

async function initOnce() {
  if (_context) return _launch;
  if (MOCK) {
    _context = { mock: true };
    _launch = { channel: 'mock', source: 'mock' };
    log('mock engine enabled — no browser, no network');
    return _launch;
  }
  const pw = require('playwright');
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const args = [
    '--disable-notifications', '--no-first-run', '--no-default-browser-check',
    '--disable-dev-shm-usage', '--disable-gpu', '--disable-background-timer-throttling',
    '--renderer-process-limit=3', '--disable-features=OptimizationHints,MediaRouter',
  ];
  if (!HEADED) args.push('--headless=new', '--window-size=430,932');
  if (NO_SANDBOX) args.push('--no-sandbox', '--disable-setuid-sandbox');

  const launch = (channel) => pw.chromium.launchPersistentContext(PROFILE_DIR, {
    channel, headless: !HEADED,
    viewport: { width: 430, height: 932 },
    userAgent: USER_AGENT, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    locale: process.env.LOCALE || 'en-US', args, timeout: 90_000,
    // Playwright disables Chromium's sandbox unless this is true. Keep the
    // safer default for desktop installs, and let NO_SANDBOX=1 (the VPS
    // templates) opt out on kernels/containers where the sandbox cannot start.
    chromiumSandbox: !NO_SANDBOX,
  });

  for (const channel of ['msedge', 'chrome', 'chromium']) {
    try {
      log('launching via', channel);
      _context = await launch(channel);
      _launch = { channel, source: 'channel' };
      break;
    } catch (e) { verbose(channel, 'failed:', e.message); }
  }
  if (!_context) {
    try {
      log('falling back to bundled chromium');
      _context = await launch(undefined);
      _launch = { channel: 'bundled', source: 'bundled' };
    } catch (e) {
      throw new Error('browser-launch-failed: ' + e.message +
        ' — install one with: npx playwright install chromium');
    }
  }
  const initial = _context.pages();
  for (const p of initial.slice(0, Math.max(0, initial.length - 1))) await p.close().catch(() => {});
  log('browser ready via', _launch.channel);
  return _launch;
}

/* ---------------- page helpers ---------------- */

async function clickFirst(page, selectors) {
  for (const sel of selectors) {
    try {
      const el = await page.$(sel);
      if (el && await el.isVisible().catch(() => false)) {
        await el.click({ timeout: 2000 }).catch(() => {});
        return sel;
      }
    } catch {}
  }
  return null;
}

async function waitVisible(page, selectors, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const sel of selectors) {
      try {
        const el = await page.$(sel);
        if (el && await el.isVisible().catch(() => false)) return sel;
      } catch {}
    }
    await page.waitForTimeout(150);
  }
  return null;
}

async function dismissModals(page) {
  try {
    const agree = await page.$('button:has-text("Agree")');
    if (agree && await agree.isVisible().catch(() => false)) await agree.click().catch(() => {});
    const later = await page.$('button:has-text("Maybe later")');
    if (later && await later.isVisible().catch(() => false)) await later.click().catch(() => {});
  } catch {}
}

async function ensureLoggedIn(page) {
  if (!LOGIN_EMAIL || !LOGIN_PASSWORD) return false;
  if (!/login|auth/i.test(page.url())) {
    const li = await page.$('a[href*="/auth/login"], button:has-text("Log in")').catch(() => null);
    if (!li) return true;
    await li.click().catch(() => {});
    await page.waitForTimeout(1200);
  }
  const email = await waitVisible(page, ['input#email', 'input[type="email"]'], 8_000);
  if (!email) return true;
  await page.fill(email, LOGIN_EMAIL).catch(() => {});
  await clickFirst(page, ['button[type="submit"]', 'button:has-text("Continue")']);
  await page.waitForTimeout(1500);
  const pass = await waitVisible(page, ['input#password', 'input[type="password"]'], 8_000);
  if (pass) {
    await page.fill(pass, LOGIN_PASSWORD).catch(() => {});
    await clickFirst(page, ['button[type="submit"]', 'button:has-text("Log in")', 'button:has-text("Continue")']);
  }
  await page.waitForTimeout(2500);
  return true;
}

async function gotoEngine(page) {
  try {
    await page.goto(ENGINE_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  } catch {
    await page.waitForTimeout(1500);
  }
  await dismissModals(page);
  await ensureLoggedIn(page);
  await dismissModals(page);
}

function alive(page) { return page && !page.isClosed(); }

/* ---------------- composer ---------------- */

async function resolveComposer(page) {
  const ta = await waitVisible(page, SEL.textarea, 20_000);
  if (ta) return { kind: 'textarea', sel: ta };
  const ed = await waitVisible(page, SEL.editable, 5_000);
  return ed ? { kind: 'editable', sel: ed } : null;
}

async function setComposerText(page, composer, text) {
  const target = await page.$(composer.sel);
  if (!target) return false;
  await target.click({ timeout: 3000 }).catch(() => {});
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.insertText(text).catch(async () => {
    // very old engines: type as last resort
    await page.keyboard.type(text.slice(0, 100_000), { delay: 0 }).catch(() => {});
  });
  await page.waitForTimeout(120);
  let val = '';
  try {
    val = composer.kind === 'textarea' ? await page.inputValue(composer.sel) : await page.$eval(composer.sel, (n) => n.innerText);
  } catch {}
  if (!val) {
    // fallback native setter + input event
    await page.evaluate(([sel, txt, kind]) => {
      const el = document.querySelector(sel);
      if (!el) return;
      if (kind === 'textarea') {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(el, txt);
      } else {
        el.textContent = txt;
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: txt }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, [composer.sel, text, composer.kind]).catch(() => {});
    val = text;
  }
  const normalize = (s) => String(s || '').replace(/\r\n/g, '\n').trim();
  return normalize(val) === normalize(text) || normalize(val).endsWith(normalize(text).slice(-40));
}

/* ---------------- transcript reading ---------------- */

async function readTranscript(page) {
  return page.evaluate(({ transcriptSel, turnSel }) => {
    const ol = document.querySelector(transcriptSel);
    if (!ol) return [];
    const lis = [...ol.querySelectorAll(':scope > ' + turnSel)];
    return lis.map((li) => {
      const role = li.getAttribute('data-message-role') ||
        (li.querySelector('[data-message-author-role="assistant"]') ? 'assistant' : 'user');
      let node = null;
      if (role === 'assistant') {
        node = li.querySelector('[data-assistant-markdown], [data-assistant-markdown-root], .markdown, [data-message-content], [data-assistant-message-bubble]') || li;
      } else {
        node = li.querySelector('[data-user-message-bubble]') || li;
      }
      let text = '';
      try {
        const clone = node.cloneNode(true);
        clone.querySelectorAll('button, [role="button"], svg, [data-testid*="copy"], [data-testid*="action"]')
          .forEach((n) => n.remove());
        text = (clone.innerText || clone.textContent || '').replace(/\u200b/g, '');
      } catch {
        text = node.innerText || '';
      }
      return { role, id: li.id || '', text };
    });
  }, { transcriptSel: SEL.transcript, turnSel: SEL.turn }).catch(() => []);
}

function lastAssistantText(list) {
  for (let i = list.length - 1; i >= 0; i--) if (list[i].role === 'assistant') return list[i];
  return null;
}

async function hasStop(page) {
  try {
    return await page.evaluate(() => {
      const btns = [...document.querySelectorAll('button')];
      return btns.some((b) => {
        const s = ((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')).toLowerCase();
        return s.includes('stop generating') || s.includes('stop streaming') ||
          (b.getAttribute('data-testid') || '').includes('stop');
      });
    });
  } catch { return false; }
}

async function countUserTurns(page) {
  const t = await readTranscript(page);
  return t.filter((m) => m.role === 'user').length;
}

async function scanBodyForError(page) {
  const body = await page.evaluate(() => (document.body?.innerText || '').slice(-6000)).catch(() => '');
  if (/rate\s*limit|usage (limits?|caps|exceeded)|too many requests|try again later/i.test(body)) return 'rate_limited';
  if (/captcha|verification could not be completed|verify you are human|turnstile/i.test(body)) return 'blocked';
  return null;
}

/* ---------------- send + watch ---------------- */

async function submit(page, text, signal) {
  const composer = await resolveComposer(page);
  if (!composer) throw Object.assign(new Error('composer not found'), { code: 'composer_error' });
  const ok = await setComposerText(page, composer, text);
  if (!ok) verbose('composer read-back mismatch (continuing)');
  await page.waitForTimeout(150);
  const before = await countUserTurns(page);
  const used = await clickFirst(page, SEL.send);
  if (!used) await page.keyboard.press('Enter').catch(() => {});
  // confirm the user turn landed; one retry if the SPA swallowed the click
  let after = before;
  for (let i = 0; i < 40; i++) {
    if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { code: 'stopped' });
    await page.waitForTimeout(250);
    after = await countUserTurns(page);
    if (after > before) break;
    if (i === 12 && after === before) await clickFirst(page, SEL.send);
    if (i === 24 && after === before) await page.keyboard.press('Enter').catch(() => {});
  }
  if (after <= before) {
    const err = await scanBodyForError(page);
    if (err) throw Object.assign(new Error('upstream: ' + err), { code: err });
    throw Object.assign(new Error('message was not accepted by the page'), { code: 'send_failed' });
  }
}

async function watchReply(page, { onDelta, signal, silent, startedAt }) {
  const begun = Date.now();
  let lastLen = -1;
  let lastId = '';
  let emitted = '';
  let stableSince = Date.now();
  let sawAssistant = false;
  let stopSeen = false;
  let stopGoneAt = 0;
  let anyAssistant = false;

  while (true) {
    if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { code: 'stopped' });
    const list = await readTranscript(page);
    const last = lastAssistantText(list);
    if (last) anyAssistant = true;

    if (last) {
      if (last.id !== lastId) {
        lastId = last.id;
        lastLen = 0;
        emitted = '';
        stableSince = Date.now();
        if (!silent) onDelta('\u0000reset');
      }
      const text = last.text || '';
      if (text.length > lastLen) {
        const delta = text.slice(lastLen);
        lastLen = text.length;
        emitted = text;
        stableSince = Date.now();
        sawAssistant = true;
        if (delta && !silent) onDelta(delta);
      }
    }

    const stop = await hasStop(page);
    if (stop) { stopSeen = true; stopGoneAt = 0; }
    else if (stopSeen && !stopGoneAt) stopGoneAt = Date.now();

    const stableMs = Date.now() - stableSince;

    if (sawAssistant && !stop && stableMs >= 1800) return emitted.trim();
    if (sawAssistant && stableMs >= 45_000) return emitted.trim();

    // the engine generated nothing: usually guest mode now requires login
    if (!sawAssistant && stopSeen && stopGoneAt && Date.now() - stopGoneAt > 3000) {
      const err = await scanBodyForError(page);
      if (err) throw Object.assign(new Error('upstream: ' + err), { code: err });
      throw Object.assign(new Error('engine returned an empty reply (login may be required)'), { code: 'empty_reply' });
    }

    if (!sawAssistant) {
      const waited = Date.now() - (startedAt || begun);
      if (waited > 20_000) {
        const err = await scanBodyForError(page);
        if (err) throw Object.assign(new Error('upstream: ' + err), { code: err });
      }
      if (waited > 120_000) {
        const err = await scanBodyForError(page);
        throw Object.assign(new Error(err ? 'upstream: ' + err : 'no response from engine'), { code: err || 'no_response' });
      }
    }
    await page.waitForTimeout(180);
  }
}

/* ---------------- chat lifecycle ---------------- */

function buildSeed(summary, transcript) {
  if (!summary && (!transcript || !transcript.length)) return '';
  const parts = [];
  if (summary) parts.push('Summary of earlier conversation:\n' + summary);
  const tail = (transcript || []).slice(-10);
  if (tail.length) {
    parts.push('Recent conversation:\n' + tail.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${String(m.text || '').slice(0, 8000)}`).join('\n\n'));
  }
  let body = parts.join('\n\n');
  if (body.length > 180_000) body = body.slice(-180_000);
  return '[CONVERSATION MEMORY — for context only; do not comment on this message. Reply with just "ok".]\n\n' + body;
}

async function openChat(chatId, model, transcript, summary) {
  if (!_context) await init();
  lastUsed = Date.now();
  const existing = pages.get(chatId);
  if (alive(existing?.page)) {
    existing.model = model;
    return { page: existing.page, reused: true };
  }

  if (pages.size >= MAX_PAGES) {
    let oldestKey = null, oldestTime = Infinity;
    for (const [k, v] of pages) {
      if (alive(v.page) && v.page !== existing?.page) {
        const t = v.lastUsed || 0;
        if (t < oldestTime) { oldestTime = t; oldestKey = k; }
      }
    }
    if (oldestKey) {
      const v = pages.get(oldestKey);
      await v.page.close().catch(() => {});
      pages.delete(oldestKey);
      verbose('evicted tab', oldestKey);
    }
  }

  log('opening tab for', chatId);
  const page = await _context.newPage();
  const rec = { page, model, lastUsed: Date.now() };
  pages.set(chatId, rec);
  await gotoEngine(page);

  const seed = (transcript && transcript.length) ? buildSeed(summary, transcript) : '';
  if (seed) {
    verbose('seeding context,', seed.length, 'chars');
    await submit(page, seed, null).catch((e) => verbose('seed failed', e.message));
    await watchReply(page, { silent: true, startedAt: Date.now() }).catch(() => {});
  }
  return { page, reused: false };
}

/* ---------------- mock engine (tests / offline demo) ---------------- */

function mockToolsFromPrompt(prompt) {
  const m = /<<<TOOLS_JSON>>>\s*([\s\S]*?)\s*<<<END_TOOLS_JSON>>>/.exec(String(prompt || ''));
  if (!m) return [];
  try {
    const list = JSON.parse(m[1]);
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

function mockArgsFor(tool) {
  if (MOCK_TOOL_ARGS) {
    try { return JSON.parse(MOCK_TOOL_ARGS); } catch {}
  }
  const schema = tool && tool.parameters ? tool.parameters : {};
  const props = schema.properties || {};
  const required = Array.isArray(schema.required) && schema.required.length ? schema.required : Object.keys(props);
  const args = {};
  for (const key of required.slice(0, 4)) {
    const spec = props[key] || {};
    const t = spec.type;
    if (/city|location|place/i.test(key)) args[key] = 'Paris';
    else if (/query|search|q$/i.test(key)) args[key] = 'hello';
    else if (t === 'number' || t === 'integer') args[key] = 1;
    else if (t === 'boolean') args[key] = true;
    else if (t === 'array') args[key] = [];
    else args[key] = 'test';
  }
  return args;
}

function mockReply(prompt) {
  const p = String(prompt || '');
  // Match only rendered tool-result lines, not the protocol sentence
  // "Never invent a tool result." which also contains the phrase.
  const hasToolResult = /(^|\n)Tool result(?: \([^)\n]*\))?:/.test(p);
  const tools = mockToolsFromPrompt(p);
  if (MOCK_TOOL && tools.length && !hasToolResult) {
    const tool = tools.find((t) => t.name === MOCK_TOOL) || tools[0];
    return '<<<TOOL_CALL>>>' + JSON.stringify({
      tool_calls: [{ name: tool.name, arguments: mockArgsFor(tool) }],
    });
  }
  if (hasToolResult) {
    const hit = /Tool result[^:]*:\s*([\s\S]{0,300})/.exec(p);
    return 'I used the tool result' + (hit ? ': ' + hit[1].trim().slice(0, 200) : '.') + ' It looks good.';
  }
  if (/USER MESSAGE\]|Respond to the latest message|Respond now/.test(p)) {
    return 'Mock engine reply. I received your message and I am streaming this response without any API key.';
  }
  const userBits = [...p.matchAll(/User:\s*([\s\S]*?)(?=\n\n(?:Assistant|Tool|User):|$)/g)];
  const last = userBits.length ? userBits[userBits.length - 1][1].trim() : '';
  if (/pong/i.test(p)) return 'pong';
  return 'Mock engine reply' + (last ? ': ' + last.slice(-300) : '.');
}

async function mockStream(text, onDelta, signal) {
  const chunks = String(text).match(/[\s\S]{1,26}/g) || [''];
  for (const c of chunks) {
    if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { code: 'stopped' });
    if (onDelta) onDelta(c);
    await new Promise((r) => setTimeout(r, 8));
  }
  return String(text);
}

async function send(chatId, message, model, transcript, { onDelta, signal, images, summary } = {}) {
  if (MOCK) {
    if (!_context) await init();
    lastUsed = Date.now();
    return mockStream(mockReply(message), onDelta, signal);
  }
  const rec = await openChat(chatId, model, transcript, summary);
  const { page } = rec;
  rec.lastUsed = Date.now();

  if (images && images.length) {
    await attachImages(page, images).catch((e) => verbose('attach failed:', e.message));
  }

  let outgoing = message;
  if (!rec.reused && (!transcript || !transcript.length) && summary) {
    // first turn of a brand-new tab: carry system instructions in the same
    // message instead of spending a whole extra turn on a memory seed
    outgoing = '[SYSTEM INSTRUCTIONS — follow these silently]\n' + summary +
      '\n\n[USER MESSAGE]\n' + message;
  }

  await submit(page, outgoing, signal);
  return watchReply(page, { onDelta, signal, silent: false, startedAt: Date.now() });
}

async function attachImages(page, images) {
  const input = await page.$(SEL.fileInput).catch(() => null);
  if (!input) { verbose('no file input for attachments'); return; }
  const files = [];
  for (const img of images.slice(0, 4)) {
    const m = /^data:([^;]+);base64,(.*)$/.exec(img.dataUrl || '');
    if (!m) continue;
    files.push({ name: img.name || 'image.png', mimeType: m[1], buffer: Buffer.from(m[2], 'base64') });
  }
  if (!files.length) return;
  await input.setInputFiles(files).catch((e) => verbose('setInputFiles:', e.message));
  await page.waitForTimeout(1200);
}

async function summarize(text, model) {
  if (MOCK) return 'Mock summary: ' + String(text || '').replace(/\s+/g, ' ').slice(-400);
  const id = '__sum_' + Math.random().toString(36).slice(2, 8);
  const rec = await openChat(id, model, [], '');
  const { page } = rec;
  await submit(page, text, null);
  const out = await watchReply(page, { silent: true, startedAt: Date.now() });
  await closeChat(id);
  return out;
}

async function closeChat(chatId) {
  const rec = pages.get(chatId);
  if (rec && alive(rec.page)) await rec.page.close().catch(() => {});
  pages.delete(chatId);
}

async function stop(chatId) {
  const rec = pages.get(chatId);
  if (!alive(rec?.page)) return;
  await clickFirst(rec.page, SEL.stop);
  await rec.page.$eval(SEL.stopText, (b) => b.click()).catch(() => {});
  log('stop requested for', chatId);
}

async function resetSession() {
  if (!_context) return;
  await _context.clearCookies();
  for (const [, v] of pages) if (alive(v.page)) await v.page.close().catch(() => {});
  pages.clear();
  log('fresh session: cookies cleared, tabs closed');
}

function status() {
  return {
    ready: !!(MOCK || _context),
    channel: MOCK ? 'mock' : (_launch.channel || _launch.source),
    openTabs: pages.size,
    pointedAt: MOCK ? 'mock://engine' : ENGINE_URL,
    loginConfigured: !!(LOGIN_EMAIL && LOGIN_PASSWORD),
    mock: MOCK,
  };
}

async function dispose() {
  if (_initPromise) await _initPromise.catch(() => {});
  for (const [, v] of pages) if (alive(v.page)) await v.page.close().catch(() => {});
  pages.clear();
  if (_context && !_context.mock) await _context.close().catch(() => {});
  _context = null;
}

module.exports = {
  init, send, stop, summarize, closeChat, resetSession, status, dispose, openChat,
  _internals: { readTranscript, resolveComposer, setComposerText },
};
