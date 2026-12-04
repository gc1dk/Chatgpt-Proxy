'use strict';
/* AI Gateway frontend — streaming SSE chat, context ring, auto-compaction,
   command palette, attachments, voice, and full mobile support. */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const el = (tag, cls, html) => { const n = document.createElement(tag); if (cls) n.className = cls; if (html !== undefined) n.innerHTML = html; return n; };
const est = (s) => Math.ceil(String(s || '').length / 4);
const fmt = (n) => {
  n = Number(n) || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k';
  return String(Math.round(n));
};

const state = {
  chatId: null,
  messages: [],
  models: [],
  model: 'gpt-6',
  clientId: localStorage.getItem('ag_cid') || '',
  token: localStorage.getItem('ag_token') || '',
  streaming: false,
  context: { used: 0, budget: 96000, percent: 0, saved: 0, compactions: 0 },
  usage: { tokensUsed: 0, tokensSaved: 0, compactions: 0, allTime: { tokensUsed: 0, tokensSaved: 0, compactions: 0 } },
  attachments: [],
  search: '',
  listening: false,
  speakingBtn: null,
  paletteIndex: 0,
  paletteResults: [],
};

const SUGGESTIONS = [
  'Explain how auto-compaction keeps a chat alive',
  'Write a Python script that renames files safely',
  'Draft a punchy product tagline for a browser AI gateway',
  'Summarize the history of the internet in 5 bullets',
  'Give me a regex that validates semver',
];

/* ---------------- networking ---------------- */

function headers() {
  const h = { 'Content-Type': 'application/json' };
  if (state.clientId) h['x-client-id'] = state.clientId;
  if (state.token) h['x-api-key'] = state.token;
  return h;
}
function noteClientId(res) {
  const cid = res.headers.get('x-client-id');
  if (cid) { state.clientId = cid; localStorage.setItem('ag_cid', cid); }
}
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { ...headers(), ...(opts.headers || {}) } });
  noteClientId(res);
  if (res.status === 401 && !state.token) { showAuthWall(); throw new Error('unauthorized'); }
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(j.error?.message || j.error || j.message || String(res.status));
  }
  return res;
}
async function apiJson(path, opts = {}) {
  const res = await api(path, opts);
  return res.json();
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    try {
      const ta = el('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); return true;
    } catch { return false; }
  }
}

/* ---------------- toasts ---------------- */

function toast(msg, kind = 'info', ms = 4200) {
  const icons = { info: 'i', warn: '!', err: '✕' };
  const t = el('div', 'toast ' + kind);
  t.innerHTML = `<span class="t-ico">${icons[kind] || ''}</span><span></span>`;
  t.lastElementChild.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), ms);
}

/* ---------------- boot ---------------- */

const bootSteps = ['starting driver…', 'connecting engine…', 'syncing chats…', 'ready'];
function setBoot(i, pct) {
  $('#bootMsg').textContent = bootSteps[i] || '';
  $('#bootFill').style.width = pct + '%';
}
function finishBoot() {
  setBoot(3, 100);
  setTimeout(() => $('#boot').classList.add('gone'), 350);
  setTimeout(() => $('#boot').remove(), 1200);
}

/* ---------------- models ---------------- */

let svgUid = 0;
function modelSvg(svg, size) {
  const wrap = el('span', 'model-svg');
  // Keep the original gradients, but namespace their ids so several copies of
  // the same model glyph can coexist without fighting over defs.
  const uid = 'mg' + (++svgUid);
  const s = String(svg)
    .replace(/id="([^"]+)"/g, (m, id) => `id="${uid}-${id}"`)
    .replace(/url\(#([^)]+)\)/g, (m, id) => `url(#${uid}-${id})`);
  wrap.innerHTML = s;
  const node = wrap.querySelector('svg');
  if (node) { node.setAttribute('width', size); node.style.width = size; node.style.height = size; }
  return wrap;
}

function renderModelSelector() {
  const menu = $('#msMenu');
  menu.innerHTML = '';
  const note = el('div', 'ms-note', 'The engine serves a single live model right now — <b>GPT-6</b>. The upstream site always has the final say.');
  menu.appendChild(note);
  state.models.forEach((m) => {
    const item = el('div', 'ms-item sel');
    item.setAttribute('role', 'option');
    item.appendChild(modelSvg(m.svg, '36px'));
    const body = el('div', 'ms-body');
    body.innerHTML = `<div class="t">${m.name}<em>${m.provider}</em></div><div class="s">${m.tagline}</div>`;
    if (m.features?.length) {
      const fe = el('div', 'ms-feat');
      m.features.forEach((f) => fe.appendChild(el('span', '', f)));
      body.appendChild(fe);
    }
    item.appendChild(body);
    item.appendChild(el('span', 'ms-check', '<svg viewBox="0 0 24 24"><path d="M5 13l4 4L19 7"/></svg>'));
    menu.appendChild(item);
  });
  const usage = el('div', 'ms-usage');
  usage.innerHTML = '<span>Tokens saved (all time)</span><b></b>';
  usage.querySelector('b').textContent = fmt(state.usage.allTime.tokensSaved);
  menu.appendChild(usage);

  const m = state.models[0];
  if (m) {
    $('#msSvg').innerHTML = '';
    $('#msSvg').appendChild(modelSvg(m.svg, '26px'));
    $('#msName').textContent = m.name;
  }
  renderEmptyBadges();
}
function renderEmptyBadges() {
  const box = $('#emptyBadges'); if (!box) return;
  box.innerHTML = '';
  state.models.forEach((m) => {
    const b = el('span', 'empty-badge');
    b.append(modelSvg(m.svg, '13px'));
    b.append(document.createTextNode(m.name));
    box.appendChild(b);
  });
}

/* ---------------- usage + context ring ---------------- */

function setUsage(u) {
  state.usage = u;
  $('#tokensSaved').textContent = fmt(u.allTime?.tokensSaved || 0);
  $('#tokensUsed').textContent = fmt(u.allTime?.tokensUsed || 0);
  $('#compactionStat').textContent = `${u.allTime?.compactions || 0} compactions · all time`;
  $('#cpSaved').textContent = fmt(u.allTime?.tokensSaved || 0);
  $('#cpTotal').textContent = fmt(u.allTime?.tokensUsed || 0);
  const b = $('#msMenu .ms-usage b'); if (b) b.textContent = fmt(u.allTime?.tokensSaved || 0);
}
function setContext(ctx) {
  state.context = { ...state.context, ...ctx };
  const pct = Math.max(0, Math.min(100, Number(state.context.percent) || 0));
  const C = 2 * Math.PI * 11;
  const arc = $('#ctxArc');
  arc.style.strokeDasharray = C.toFixed(2);
  arc.style.strokeDashoffset = (C * (1 - pct / 100)).toFixed(2);
  arc.style.stroke = pct >= 90 ? 'var(--danger)' : pct >= 70 ? 'var(--warn)' : 'var(--accent2)';
  const tiny = (Number(state.context.used) || 0) > 0 && pct < 1;
  $('#ctxPct').textContent = tiny ? '<1%' : Math.round(pct) + '%';
  $('#cpPct').textContent = tiny ? '<1%' : pct.toFixed(1) + '%';
  $('#cpUsed').textContent = fmt(state.context.used);
  $('#cpBudget').textContent = fmt(state.context.budget);
  $('#cpCompactions').textContent = state.context.compactions || 0;
  $('#cpBar').style.width = pct + '%';
  $('#cpBar').style.background = pct >= 90 ? 'var(--danger)' : pct >= 70 ? 'var(--warn)' : 'var(--grad)';
}
async function refreshUsage() {
  try {
    const u = await apiJson('/api/usage');
    setUsage(u);
    if (!state.chatId) setContext({ used: 0, percent: 0, saved: 0, compactions: 0, budget: u.budget });
  } catch {}
}

/* ---------------- theme + settings ---------------- */

function applyTheme(t) {
  document.documentElement.dataset.theme = t === 'light' ? 'light' : 'dark';
  localStorage.setItem('ag_theme', t);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', t === 'light' ? '#f5f7fb' : '#0a0e14');
}
async function loadSettings() {
  try {
    const s = await apiJson('/api/settings');
    if (s.systemPrompt) $('#sysPrompt').value = s.systemPrompt;
    if (s.style) $('#styleSel').value = s.style;
    if (s.theme) applyTheme(s.theme);
  } catch {}
}

/* ---------------- sidebar / chats ---------------- */

function closeSidebar() { $('#sidebar').classList.remove('open'); $('#scrim').classList.remove('show'); }
function openSidebar() { $('#sidebar').classList.add('open'); $('#scrim').classList.add('show'); }

function groupChats(chats) {
  const now = new Date();
  const startOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const today = startOf(now);
  const groups = new Map();
  for (const c of chats) {
    let key;
    if (c.pinned) key = 'Pinned';
    else {
      const d = new Date(c.updatedAt || 0);
      const day = startOf(d);
      if (day === today) key = 'Today';
      else if (day === today - 86400000) key = 'Yesterday';
      else if (day > today - 7 * 86400000) key = 'Previous 7 days';
      else key = 'Older';
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  return groups;
}
const GROUP_ORDER = ['Pinned', 'Today', 'Yesterday', 'Previous 7 days', 'Older'];

async function loadChats() {
  try {
    const q = state.search ? '?q=' + encodeURIComponent(state.search) : '';
    const { chats } = await apiJson('/api/chats' + q);
    const list = $('#chatList');
    list.innerHTML = '';
    if (!chats.length) {
      list.appendChild(el('div', 'empty-sub', state.search ? 'No matches.' : 'No chats yet — start one.'));
      return;
    }
    const groups = groupChats(chats);
    for (const key of GROUP_ORDER) {
      const items = groups.get(key);
      if (!items?.length) continue;
      list.appendChild(el('div', 'side-group', key));
      for (const c of items) list.appendChild(chatItem(c));
    }
  } catch (e) { if (!/unauthorized/.test(e.message)) toast(e.message, 'err'); }
}

function chatItem(c) {
  const item = el('div', 'chat-item' + (c.id === state.chatId ? ' active' : '') + (c.pinned ? ' pinned' : ''));
  item.dataset.id = c.id;
  item.innerHTML = c.pinned
    ? '<svg viewBox="0 0 24 24"><path d="M9 4l6 0 1 6 4 4-8 0-3 7-3-7-8 0 4-4 1-6z"/></svg>'
    : '<svg viewBox="0 0 24 24"><path d="M4 5h16v12H4zM4 5l8 6 8-6"/></svg>';
  const title = el('span', 'ci-title');
  title.textContent = c.title;
  item.appendChild(title);
  if (c.percent >= 5) item.appendChild(el('span', 'ci-pct', Math.round(c.percent) + '%'));
  const menu = el('span', 'ci-menu');
  const pin = el('button', '', '<svg viewBox="0 0 24 24"><path d="M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2 2-6z"/></svg>');
  const rename = el('button', '', '<svg viewBox="0 0 24 24"><path d="M4 20l1-4L16 5l3 3L8 19l-4 1zM13 7l3 3"/></svg>');
  const del = el('button', '', '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>');
  pin.title = c.pinned ? 'Unpin' : 'Pin';
  rename.title = 'Rename';
  del.title = 'Delete';
  pin.addEventListener('click', async (e) => {
    e.stopPropagation();
    await api('/api/chat-pin', { method: 'POST', body: JSON.stringify({ chatId: c.id, pinned: !c.pinned }) }).catch(() => {});
    loadChats();
  });
  rename.addEventListener('click', async (e) => {
    e.stopPropagation();
    const t = prompt('Rename chat', c.title);
    if (t && t.trim()) { await api('/api/chat-rename', { method: 'POST', body: JSON.stringify({ chatId: c.id, title: t.trim() }) }).catch(() => {}); loadChats(); }
  });
  del.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!confirm('Delete this chat?')) return;
    await api('/api/chat-delete', { method: 'POST', body: JSON.stringify({ chatId: c.id }) }).catch(() => {});
    if (state.chatId === c.id) { state.chatId = null; state.messages = []; showEmpty(true); setContext({ used: 0, percent: 0, saved: 0, compactions: 0 }); }
    loadChats(); refreshUsage();
  });
  menu.append(pin, rename, del);
  item.appendChild(menu);
  item.addEventListener('click', () => openChat(c.id));
  return item;
}

async function openChat(id) {
  if (state.streaming) { toast('Wait for the current reply to finish.', 'warn'); return; }
  if (state.chatId === id) { closeSidebar(); return; }
  state.chatId = id;
  state.messages = [];
  showEmpty(false);
  $('#messages').innerHTML = '';
  closeSidebar();
  try {
    const h = await apiJson('/api/history?chatId=' + encodeURIComponent(id));
    state.messages = h.messages || [];
    setContext(h.context || { used: 0, percent: 0, saved: 0, compactions: 0 });
    renderMessages();
    loadChats();
  } catch (e) { toast(e.message, 'err'); }
}

function newChat() {
  if (state.streaming) { toast('Wait for the current reply to finish.', 'warn'); return; }
  state.chatId = null;
  state.messages = [];
  state.attachments = [];
  renderAttachments();
  showEmpty(true);
  $('#messages').innerHTML = '';
  setContext({ used: 0, percent: 0, saved: 0, compactions: 0 });
  closeSidebar();
  $('#input').focus();
  loadChats();
}

/* ---------------- messages ---------------- */

function showEmpty(v) {
  $('#empty').classList.toggle('hidden', !v);
  $('#messages').classList.toggle('hidden', v);
}
function scrollBottom(force) {
  const box = $('#messages');
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 200;
  if (force || near) box.scrollTop = box.scrollHeight;
  updateScrollFab();
}
function updateScrollFab() {
  const box = $('#messages');
  const show = box.scrollHeight - box.scrollTop - box.clientHeight > 220;
  $('#scrollFab').classList.toggle('hidden', !show);
}

let markedReady = false;
function renderMarkdown(container, text) {
  try {
    if (window.marked) {
      if (!markedReady) {
        // Model output is untrusted. Resolve URLs against the page and allow
        // only ordinary web/mail links; marked no longer sanitises by default.
        const safeUrl = (href, allowMailto) => {
          const raw = String(href == null ? '' : href).trim();
          if (!raw) return '';
          let u;
          try { u = new URL(raw, location.href); } catch { return ''; }
          if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
          if (allowMailto && u.protocol === 'mailto:') return u.href;
          return '';
        };
        window.marked.setOptions({
          breaks: true, gfm: true,
          renderer: (() => {
            const r = new window.marked.Renderer();
            r.html = (html) => String(html).replace(/</g, '&lt;').replace(/>/g, '&gt;');
            r.link = (href, title, txt) => {
              const safe = safeUrl(href, true);
              if (!safe) {
                const span = document.createElement('span');
                span.innerHTML = txt;
                return span.outerHTML;
              }
              const a = document.createElement('a');
              a.href = safe;
              a.target = '_blank';
              a.rel = 'noopener noreferrer';
              if (title) a.title = title;
              a.innerHTML = txt; // inline HTML was already escaped by r.html
              return a.outerHTML;
            };
            r.image = (href, title, txt) => {
              const safe = safeUrl(href, false);
              if (!safe) return '';
              const img = document.createElement('img');
              img.src = safe;
              img.alt = String(txt || '');
              if (title) img.title = title;
              return img.outerHTML;
            };
            return r;
          })(),
          highlight(code, lang) {
            try {
              if (lang && hljs.getLanguage(lang)) return hljs.highlight(code, { language: lang }).value;
              return hljs.highlightAuto(code).value;
            } catch {
              // Never return raw code: this string is inserted as HTML.
              return String(code).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            }
          },
        });
        markedReady = true;
      }
      container.innerHTML = '';
      container.classList.add('md');
      const inner = el('div', 'md-inner');
      inner.innerHTML = window.marked.parse(text);
      container.appendChild(inner);
      $$('pre code', container).forEach(decorateCode);
      return;
    }
  } catch {}
  container.textContent = text;
}

function decorateCode(code) {
  const pre = code.closest('pre');
  if (!pre || pre.dataset.deco) return;
  pre.dataset.deco = '1';
  const head = el('div', 'code-head');
  const left = el('div', 'ch-left');
  const langMatch = code.className.match(/language-([\w+-]+)/);
  const lang = langMatch ? langMatch[1] : '';
  left.appendChild(el('span', '', lang || 'code'));
  head.appendChild(left);
  const right = el('div', 'ch-right');
  const runnable = ['html', 'svg'].includes(lang);
  if (runnable) {
    const run = el('button', '', '▶ Run');
    run.addEventListener('click', () => {
      const type = lang === 'svg' ? 'image/svg+xml' : 'text/html';
      const blob = new Blob([code.innerText], { type });
      window.open(URL.createObjectURL(blob), '_blank');
    });
    right.appendChild(run);
  }
  const dl = el('button', '', '↓');
  dl.title = 'Download';
  dl.addEventListener('click', () => {
    const ext = { javascript: 'js', typescript: 'ts', python: 'py', bash: 'sh', shell: 'sh', json: 'json', html: 'html', css: 'css', svg: 'svg', markdown: 'md', md: 'md' }[lang] || 'txt';
    const blob = new Blob([code.innerText], { type: 'text/plain' });
    const a = el('a'); a.href = URL.createObjectURL(blob); a.download = 'code.' + ext; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  right.appendChild(dl);
  const cp = el('button', '', 'Copy');
  cp.addEventListener('click', async () => { if (await copyText(code.innerText)) { cp.textContent = 'Copied'; setTimeout(() => cp.textContent = 'Copy', 1200); } });
  right.appendChild(cp);
  head.appendChild(right);
  pre.insertBefore(head, pre.firstChild);
}

function makeMsg(role, text, ts, images) {
  const m = el('div', 'msg ' + role);
  const a = el('div', 'avatar');
  if (role === 'user') a.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 4-6 8-6s8 2 8 6"/></svg>';
  else {
    const cur = state.models[0];
    a.append(modelSvg(cur ? cur.svg : '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>', '15px'));
  }
  m.appendChild(a);
  const body = el('div', 'msg-body');
  const meta = el('div', 'msg-meta');
  meta.appendChild(el('span', 'who', role === 'user' ? 'You' : 'GPT-6'));
  if (ts) meta.appendChild(el('span', 'when', new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
  const actions = el('div', 'msg-actions');
  const copyBtn = el('button', '', '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>');
  copyBtn.title = 'Copy';
  copyBtn.addEventListener('click', async () => {
    const txt = m._rawText || m.querySelector('.bubble')?.innerText || '';
    if (await copyText(txt)) toast('Copied', 'info', 1500);
  });
  actions.appendChild(copyBtn);
  if (role === 'assistant') {
    const speakBtn = el('button', '', '<svg viewBox="0 0 24 24"><path d="M5 9v6h4l5 4V5L9 9H5zM17 9a4 4 0 0 1 0 6"/></svg>');
    speakBtn.title = 'Read aloud';
    speakBtn.addEventListener('click', () => speak(m._rawText || '', speakBtn));
    actions.appendChild(speakBtn);
    const regenBtn = el('button', '', '<svg viewBox="0 0 24 24"><path d="M4 4v6h6M20 20v-6h-6"/><path d="M20 9a8 8 0 0 0-14-2M4 15a8 8 0 0 0 14 2"/></svg>');
    regenBtn.title = 'Regenerate';
    regenBtn.addEventListener('click', () => regenerate(m));
    actions.appendChild(regenBtn);
    m._regenBtn = regenBtn;
  }
  meta.appendChild(actions);
  body.appendChild(meta);
  const bubble = el('div', 'bubble');
  m.appendChild(body);
  m._bubble = bubble;
  m._rawText = text || '';
  if (role === 'assistant' && text) renderMarkdown(bubble, text);
  else if (role === 'user') {
    if (images?.length) {
      const imgs = el('div', 'imgs');
      for (const img of images) { const im = el('img'); im.src = img.dataUrl || img; im.alt = img.name || 'attachment'; imgs.appendChild(im); }
      bubble.appendChild(imgs);
    }
    bubble.append(document.createTextNode(text));
  }
  body.appendChild(bubble);
  return m;
}

function renderMessages() {
  const box = $('#messages');
  box.innerHTML = '';
  const wrap = el('div', 'msgs');
  for (const msg of state.messages) {
    const m = makeMsg(msg.role, msg.text, msg.ts, msg.images);
    wrap.appendChild(m);
  }
  box.appendChild(wrap);
  // only last assistant gets regenerate
  const assistants = $$('.msg.assistant', wrap);
  assistants.forEach((m, i) => { if (i !== assistants.length - 1 && m._regenBtn) m._regenBtn.remove(); });
  scrollBottom(true);
}

function appendLocal(role, text, ts, images) {
  let wrap = $('#messages .msgs');
  if (!wrap) {
    $('#messages').innerHTML = '';
    wrap = el('div', 'msgs');
    $('#messages').appendChild(wrap);
  }
  const m = makeMsg(role, text, ts, images);
  wrap.appendChild(m);
  scrollBottom();
  return m;
}

/* ---------------- attachments ---------------- */

function renderAttachments() {
  const strip = $('#attachStrip');
  strip.innerHTML = '';
  if (!state.attachments.length) { strip.classList.add('hidden'); return; }
  strip.classList.remove('hidden');
  state.attachments.forEach((att, i) => {
    const item = el('div', 'attach-item');
    const img = el('img'); img.src = att.dataUrl; img.alt = att.name;
    item.appendChild(img);
    const rm = el('button', '', '×');
    rm.title = 'Remove';
    rm.addEventListener('click', () => { state.attachments.splice(i, 1); renderAttachments(); });
    item.appendChild(rm);
    strip.appendChild(item);
  });
}
async function addFiles(files) {
  for (const f of files) {
    if (state.attachments.length >= 4) { toast('Up to 4 images.', 'warn'); break; }
    if (!f.type.startsWith('image/')) { toast('Images only.', 'warn'); continue; }
    if (f.size > 6 * 1024 * 1024) { toast('Image over 6 MB.', 'warn'); continue; }
    const dataUrl = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(f); });
    state.attachments.push({ name: f.name, dataUrl, size: f.size });
  }
  renderAttachments();
}

/* ---------------- composer ---------------- */

function resizeInput() {
  const t = $('#input');
  t.style.height = 'auto';
  t.style.height = Math.min(200, Math.max(46, t.scrollHeight)) + 'px';
  $('#charCount').textContent = t.value.length ? fmt(t.value.length) : '0';
}

function setStreaming(on) {
  state.streaming = on;
  $('#sendBtn').classList.toggle('hidden', on);
  $('#stopBtn').classList.toggle('hidden', !on);
  $('#input').disabled = on;
  if (!on) { $('#input').disabled = false; $('#input').focus(); }
}

function stopGeneration() {
  if (!state.streaming) return;
  fetch('/api/stop', { method: 'POST', headers: headers(), body: JSON.stringify({ chatId: state.chatId }) }).catch(() => {});
}

/* ---------------- streaming core ---------------- */

function sseInto(handler) {
  return async (res) => {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '', event = '', data = '';
    const dispatch = () => {
      if (!event) { event = ''; data = ''; return; }
      try { handler(event, data ? JSON.parse(data) : {}); } catch {}
      event = ''; data = '';
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) event = line.slice(7).trim();
          else if (line.startsWith('data: ')) data += line.slice(6).trim();
        }
        dispatch();
      }
    }
  };
}

async function streamReply({ message, images, regen = false }) {
  const asst = appendLocal('assistant', '', Date.now());
  asst._bubble.innerHTML = '<span class="thinking"><i></i><i></i><i></i></span>';
  asst._bubble.classList.add('streaming');
  asst._rawText = '';
  const baseUsed = state.context.used;
  let acc = '';
  const localAssistant = { role: 'assistant', text: '', ts: Date.now() };

  setStreaming(true);
  try {
    const body = { model: state.model, regen };
    if (state.chatId) body.chatId = state.chatId;
    if (!regen) { body.message = message; if (images?.length) body.images = images; }
    const res = await fetch('/api/chat', { method: 'POST', headers: headers(), body: JSON.stringify(body) });
    noteClientId(res);
    if (res.status === 401 && !state.token) { showAuthWall(); throw new Error('unauthorized'); }
    if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || String(res.status)); }

    let pendingChip = null;
    await sseInto((event, p) => {
      if (event === 'chat') {
        state.chatId = p.chatId;
      } else if (event === 'queue') {
        if (p.position > 1) toast('Queued — position ' + p.position, 'info', 2500);
      } else if (event === 'delta') {
        if (!acc) asst._bubble.innerHTML = '';
        acc += p.text;
        asst._rawText = acc;
        asst._bubble.textContent = acc;
        asst._bubble.appendChild(el('span', 'cursor'));
        setContext({ used: baseUsed + est(message || '') + est(acc), percent: Math.min(99, (baseUsed + est(message || '') + est(acc)) / state.context.budget * 100) });
        scrollBottom();
      } else if (event === 'reset') {
        acc = '';
        asst._rawText = '';
        asst._bubble.innerHTML = '<span class="thinking"><i></i><i></i><i></i></span>';
      } else if (event === 'retry') {
        toast((p.reason === 'empty_reply' ? 'Empty reply from engine — retrying' : 'Rate-limited — retrying') + ' (' + p.attempt + ')…', 'warn', 3800);
      } else if (event === 'compacting') {
        if (!pendingChip) {
          pendingChip = el('div', 'compaction-chip', '<svg viewBox="0 0 24 24"><path d="M12 3v6m0 6v6M3 12h6m6 0h6"/></svg><span>Auto-compacting context…</span>');
          asst._bubble.before(pendingChip);
        }
        toast('Context full — folding older turns into a summary…', 'info', 5000);
      } else if (event === 'compacted') {
        if (pendingChip) pendingChip.remove();
        pendingChip = null;
        setContext(p.context || {});
        toast('Compacted: ' + fmt(p.saved) + ' tokens saved', 'info', 4000);
        refreshUsage();
      } else if (event === 'compact_error') {
        if (pendingChip) pendingChip.remove();
        pendingChip = null;
        toast('Compaction failed: ' + p.message, 'warn', 5000);
      } else if (event === 'done') {
        asst._bubble.classList.remove('streaming');
        asst._rawText = p.text || acc;
        renderMarkdown(asst._bubble, asst._rawText);
        localAssistant.text = asst._rawText;
        if (p.context) setContext(p.context);
        refreshUsage();
      } else if (event === 'error') {
        asst._bubble.classList.remove('streaming');
        asst._bubble.classList.add('err');
        asst._bubble.textContent = '⚠ ' + (p.message || p.text || 'Error');
        localAssistant.text = '⚠ ' + (p.message || p.text || 'Error');
        if (p.code !== 'stopped') toast(p.message || p.text || 'Error', 'err');
      }
    })(res);
  } catch (e) {
    asst._bubble.classList.remove('streaming');
    if (!/stopped|unauthorized/i.test(e.message)) {
      asst._bubble.textContent = '⚠ ' + e.message;
      localAssistant.text = '⚠ ' + e.message;
      toast(e.message, 'err');
    } else if (/stopped/i.test(e.message)) {
      asst._bubble.textContent = 'Stopped.';
      localAssistant.text = 'Stopped.';
    }
  } finally {
    asst._bubble.classList.remove('streaming');
    state.messages.push(localAssistant);
    setStreaming(false);
    loadChats();
    scrollBottom();
    updateRegenButtons();
  }
}

function updateRegenButtons() {
  const assistants = $$('#messages .msg.assistant');
  assistants.forEach((m, i) => {
    if (i !== assistants.length - 1 && m._regenBtn) m._regenBtn.remove();
  });
}

async function sendMessage() {
  const text = $('#input').value.trim();
  if (!text || state.streaming) return;
  $('#input').value = '';
  resizeInput();
  const images = state.attachments.slice();
  state.attachments = [];
  renderAttachments();

  showEmpty(false);
  state.messages.push({ role: 'user', text, images, ts: Date.now() });
  appendLocal('user', text, Date.now(), images);
  closeSidebar();
  await streamReply({ message: text, images: images.map((i) => ({ name: i.name, dataUrl: i.dataUrl })), regen: false });
}

async function regenerate(msgEl) {
  if (state.streaming) { toast('Already generating.', 'warn'); return; }
  if (!state.chatId) { toast('Nothing to regenerate yet.', 'warn'); return; }
  const assistants = $$('#messages .msg.assistant');
  if (assistants[assistants.length - 1] !== msgEl) { toast('Only the last reply can be regenerated.', 'warn'); return; }
  const last = state.messages[state.messages.length - 1];
  if (last && last.role === 'assistant') state.messages.pop();
  msgEl.remove();
  await streamReply({ regen: true });
}

/* ---------------- voice ---------------- */

function speak(text, btn) {
  if (!('speechSynthesis' in window)) { toast('Speech synthesis is not available.', 'warn'); return; }
  if (state.speakingBtn === btn) {
    window.speechSynthesis.cancel();
    btn.classList.remove('active'); state.speakingBtn = null; return;
  }
  window.speechSynthesis.cancel();
  if (state.speakingBtn) state.speakingBtn.classList.remove('active');
  const clean = String(text || '').replace(/```[\s\S]*?```/g, ' code block ').replace(/[#*_`>]/g, ' ').slice(0, 12000);
  const u = new SpeechSynthesisUtterance(clean);
  u.lang = navigator.language || 'en-US';
  u.rate = 1.02;
  u.onend = () => { btn.classList.remove('active'); state.speakingBtn = null; };
  u.onerror = () => { btn.classList.remove('active'); state.speakingBtn = null; };
  state.speakingBtn = btn;
  btn.classList.add('active');
  window.speechSynthesis.speak(u);
}

let recognition = null;
function toggleMic() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { toast('Dictation is not supported in this browser.', 'warn'); return; }
  if (state.listening) { recognition?.stop(); return; }
  try {
    recognition = new SR();
    recognition.lang = navigator.language || 'en-US';
    recognition.interimResults = false;
    recognition.continuous = false;
    recognition.onstart = () => { state.listening = true; $('#micBtn').classList.add('active'); toast('Listening…', 'info', 1800); };
    recognition.onresult = (e) => {
      const t = e.results[0][0].transcript;
      const input = $('#input');
      input.value = (input.value ? input.value + ' ' : '') + t;
      resizeInput(); input.focus();
    };
    recognition.onerror = (e) => { toast('Mic error: ' + e.error, 'warn'); };
    recognition.onend = () => { state.listening = false; $('#micBtn').classList.remove('active'); };
    recognition.start();
  } catch (e) { toast('Could not start dictation: ' + e.message, 'warn'); }
}

/* ---------------- export ---------------- */

async function exportChat() {
  if (!state.chatId) { toast('Open a chat first.', 'warn'); return; }
  try {
    const res = await api('/api/export?chatId=' + encodeURIComponent(state.chatId) + '&format=md');
    const blob = await res.blob();
    const a = el('a'); a.href = URL.createObjectURL(blob); a.download = `chat-${state.chatId}.md`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    toast('Exported Markdown', 'info');
  } catch (e) { toast(e.message, 'err'); }
}

/* ---------------- command palette ---------------- */

function paletteActions() {
  return [
    { icon: '＋', label: 'New chat', kbd: 'Ctrl N', run: newChat },
    { icon: '⌕', label: 'Search chats', run: () => { closeModals(); openSidebar(); $('#chatSearch').focus(); } },
    { icon: '◐', label: 'Toggle theme', kbd: 'Ctrl J', run: toggleTheme },
    { icon: '⚙', label: 'Settings', kbd: 'Ctrl ,', run: () => openModal('#settingsModal') },
    { icon: '⇄', label: 'API panel (OpenAI compatible)', run: () => openApiModal() },
    { icon: '↓', label: 'Export current chat (Markdown)', run: exportChat },
    { icon: '⧉', label: 'Copy last reply', run: copyLastReply },
    { icon: '◌', label: 'Compact context now', run: manualCompact },
    { icon: '↺', label: 'Reset engine session', run: resetSession },
    { icon: '⌨', label: 'Keyboard shortcuts', run: () => openModal('#shortcutsModal') },
  ];
}
async function copyLastReply() {
  const lasts = $$('#messages .msg.assistant');
  const last = lasts[lasts.length - 1];
  if (!last) { toast('No reply to copy.', 'warn'); return; }
  if (await copyText(last._rawText || last._bubble?.innerText || '')) toast('Last reply copied', 'info');
}
async function manualCompact() {
  if (!state.chatId) { toast('Open a chat first.', 'warn'); return; }
  toast('Compacting context…', 'info', 3000);
  try {
    const r = await apiJson('/api/compact', { method: 'POST', body: JSON.stringify({ chatId: state.chatId }) });
    if (r.skipped) toast('Not enough history to compact yet.', 'info');
    else {
      if (r.context) setContext(r.context);
      toast('Compacted: ' + fmt(r.saved) + ' tokens saved', 'info');
      refreshUsage();
    }
  } catch (e) { toast(e.message, 'err'); }
}
async function resetSession() {
  try { await api('/api/reset-session', { method: 'POST' }); toast('Fresh engine session.', 'info'); }
  catch (e) { toast(e.message, 'err'); }
}

async function openPalette() {
  $('#paletteModal').classList.remove('hidden');
  $('#paletteInput').value = '';
  state.paletteIndex = 0;
  await renderPalette('');
  setTimeout(() => $('#paletteInput').focus(), 50);
}
function closeModals() {
  $$('.modal').forEach((m) => m.classList.add('hidden'));
  $('#ctxPop').classList.add('hidden');
}
async function renderPalette(q) {
  q = q.trim().toLowerCase();
  const list = $('#paletteList');
  list.innerHTML = '';
  state.paletteResults = [];
  const actions = paletteActions().filter((a) => !q || a.label.toLowerCase().includes(q));
  actions.forEach((a) => state.paletteResults.push({ type: 'action', ...a }));
  if (q) {
    try {
      const { chats } = await apiJson('/api/chats?q=' + encodeURIComponent(q));
      chats.slice(0, 6).forEach((c) => state.paletteResults.push({ type: 'chat', label: c.title, id: c.id }));
    } catch {}
  }
  if (!state.paletteResults.length) { list.appendChild(el('div', 'palette-empty', 'Nothing matches.')); return; }
  state.paletteResults.forEach((r, i) => {
    const item = el('div', 'palette-item' + (i === state.paletteIndex ? ' sel' : ''));
    item.innerHTML = `<span class="pi-ico">${r.type === 'chat' ? '💬' : r.icon || '›'}</span>`;
    const label = el('span');
    label.textContent = r.label;
    item.appendChild(label);
    if (r.kbd) item.appendChild(el('kbd', '', r.kbd));
    item.addEventListener('click', () => runPaletteResult(r));
    list.appendChild(item);
  });
}
function runPaletteResult(r) {
  closeModals();
  if (r.type === 'chat') { openChat(r.id); return; }
  try { r.run(); } catch {}
}
function movePalette(delta) {
  const n = state.paletteResults.length;
  if (!n) return;
  state.paletteIndex = (state.paletteIndex + delta + n) % n;
  $$('#paletteList .palette-item').forEach((it, i) => it.classList.toggle('sel', i === state.paletteIndex));
  $$('#paletteList .palette-item')[state.paletteIndex]?.scrollIntoView({ block: 'nearest' });
}
function runPaletteCurrent() {
  const r = state.paletteResults[state.paletteIndex];
  if (r) runPaletteResult(r);
}

/* ---------------- modals ---------------- */

function openModal(sel) { $(sel).classList.remove('hidden'); }
function closeModal(sel) { $(sel).classList.add('hidden'); }

function renderApiBadges() {
  const box = $('#apiBadges');
  if (!box) return;
  const caps = (state.models[0] && state.models[0].capabilities) || {};
  const labels = [
    ['tools', 'tools'],
    ['parallel_tool_calls', 'parallel tools'],
    ['streaming', 'streaming'],
    ['vision', 'vision'],
    ['json_mode', 'JSON mode'],
    ['responses_api', 'Responses'],
    ['anthropic_messages', 'Anthropic'],
    ['ollama_chat', 'Ollama'],
  ];
  box.innerHTML = '';
  for (const [key, label] of labels) if (caps[key]) box.appendChild(el('span', 'api-badge', label));
  if (!box.children.length) box.innerHTML = '<span class="api-badge">tools</span><span class="api-badge">streaming</span>';
}

function selectApiTab(name) {
  $$('.api-tab').forEach((b) => {
    const on = b.dataset.apiTab === name;
    b.classList.toggle('sel', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  $$('.api-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.apiPane !== name));
}

async function openApiModal() {
  const base = location.origin;
  const auth = state.token ? 'Authorization: Bearer ' + state.token : 'None — set AUTH_TOKEN to lock the gateway';
  const cid = state.clientId || '<auto>';
  const openai = [
    `curl ${base}/v1/chat/completions \\`,
    '  -H "Content-Type: application/json" \\',
    ...(state.token ? [`  -H "Authorization: Bearer ${state.token}" \\`] : []),
    `  -H "x-client-id: ${cid}" \\`,
    `  -d '{"model":"gpt-6","messages":[{"role":"user","content":"Hello"}],"stream":true}'`,
  ].join('\n');
  const anthropic = [
    `curl ${base}/v1/messages \\`,
    '  -H "Content-Type: application/json" \\',
    '  -H "anthropic-version: 2023-06-01" \\',
    `  -H "x-api-key: ${state.token || 'none'}" \\`,
    `  -d '{"model":"gpt-6","max_tokens":1024,"messages":[{"role":"user","content":"Hello"}]}'`,
  ].join('\n');
  const ollama = [
    `curl ${base}/api/chat \\`,
    '  -H "Content-Type: application/json" \\',
    ...(state.token ? [`  -H "x-api-key: ${state.token}" \\`] : []),
    `  -d '{"model":"gpt-6","stream":false,"messages":[{"role":"user","content":"Hello"}]}'`,
  ].join('\n');
  $('#apiBase').textContent = base;
  $('#apiAuth').textContent = auth;
  $('#apiCurl').textContent = openai;
  $('#apiAnthropic').textContent = anthropic;
  $('#apiOllama').textContent = ollama;
  $('#apiOut').textContent = '';
  renderApiBadges();
  selectApiTab('openai');
  openModal('#apiModal');
}

function apiErrorMessage(j, status) {
  return j?.error?.message || j?.error || j?.message || String(status);
}

async function apiTry() {
  const out = $('#apiOut');
  const btn = $('#apiTryBtn');
  out.textContent = 'connecting…';
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/v1/chat/completions', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ model: 'gpt-6', messages: [{ role: 'user', content: 'Reply with exactly: pong' }], stream: true }),
    });
    noteClientId(res);
    if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(apiErrorMessage(j, res.status)); }
    out.textContent = '';
    const reader = res.body.getReader(); const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      const lines = buf.split('\n'); buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim();
        if (!d || d === '[DONE]') continue;
        try {
          const j = JSON.parse(d);
          const c = j.choices?.[0]?.delta?.content || j.error?.message;
          if (c) out.textContent += c;
        } catch {}
      }
      out.scrollTop = out.scrollHeight;
    }
    out.textContent += '\n▶ stream complete';
  } catch (e) { out.textContent = '✕ ' + e.message; }
  finally { if (btn) btn.disabled = false; }
}

async function apiToolTest() {
  const out = $('#apiOut');
  const btn = $('#apiToolBtn');
  const tool = {
    type: 'function',
    function: {
      name: 'weather',
      description: 'Get the current weather for a city',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string', description: 'City name' } },
        required: ['city'],
      },
    },
  };
  const question = 'What is the weather in Paris right now? Use the weather tool.';
  if (btn) btn.disabled = true;
  out.textContent = '1/2 — asking the engine to call the weather tool…\n';
  try {
    const first = await fetch('/v1/chat/completions', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({
        model: 'gpt-6', messages: [{ role: 'user', content: question }],
        tools: [tool], tool_choice: 'required', stream: false,
      }),
    });
    noteClientId(first);
    const jf = await first.json().catch(() => ({}));
    if (!first.ok) throw new Error(apiErrorMessage(jf, first.status));
    const msg = jf.choices?.[0]?.message || {};
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (!calls.length) {
      out.textContent += 'The API accepted the request but the live model answered without a tool call:\n\n' + (msg.content || '(empty reply)') + '\n\nTool support is enabled; the upstream model decides when to call.';
      return;
    }
    out.textContent += '✓ tool call received\n' + calls.map((c) => `${c.function.name}(${c.function.arguments})`).join('\n') + '\n\n2/2 — sending the tool result back…\n';
    const followMessages = [
      { role: 'user', content: question },
      { role: 'assistant', content: null, tool_calls: calls },
      ...calls.map((c) => ({
        role: 'tool', tool_call_id: c.id,
        content: JSON.stringify({ city: 'Paris', temp_c: 21, sky: 'sunny' }),
      })),
    ];
    const second = await fetch('/v1/chat/completions', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ model: 'gpt-6', messages: followMessages, tools: [tool], stream: false }),
    });
    noteClientId(second);
    const js = await second.json().catch(() => ({}));
    if (!second.ok) throw new Error(apiErrorMessage(js, second.status));
    const final = js.choices?.[0]?.message?.content || '(empty reply)';
    out.textContent += '✓ final answer\n' + final;
  } catch (e) {
    out.textContent = '✕ ' + e.message;
  } finally {
    if (btn) btn.disabled = false;
    out.scrollTop = out.scrollHeight;
  }
}

/* ---------------- status ---------------- */

async function refreshStatus() {
  try {
    const s = await apiJson('/api/status');
    $('#statusDot').className = 'dot ' + (s.ready ? 'ok' : 'bad');
    $('#statusText').textContent = s.ready ? (s.channel || 'online') : 'offline';
    const up = $('#upstreamPill');
    if (s.pointedAt) { up.textContent = new URL(s.pointedAt).hostname; up.dataset.full = s.pointedAt; }
    $('#settingsMeta').textContent = `AI Gateway v${s.version || '?'} · ${s.stats?.messages || 0} messages served · queue ${s.queueDepth || 0}`;
  } catch {
    $('#statusDot').className = 'dot bad';
    $('#statusText').textContent = 'offline';
  }
}

/* ---------------- auth ---------------- */

function showAuthWall() { $('#authWall').classList.remove('hidden'); }

/* ---------------- wiring ---------------- */

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  api('/api/settings', { method: 'POST', body: JSON.stringify({ theme: next }) }).catch(() => {});
}

function renderSuggestions() {
  const box = $('#suggest'); box.innerHTML = '';
  SUGGESTIONS.forEach((p) => {
    const b = el('button', '', p);
    b.addEventListener('click', () => { $('#input').value = p; resizeInput(); $('#input').focus(); });
    box.appendChild(b);
  });
}

function wire() {
  $('#newChatBtn').addEventListener('click', newChat);
  $('#menuBtn').addEventListener('click', openSidebar);
  $('#sideClose').addEventListener('click', closeSidebar);
  $('#scrim').addEventListener('click', closeSidebar);

  $('#sendBtn').addEventListener('click', sendMessage);
  $('#stopBtn').addEventListener('click', stopGeneration);
  $('#input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); }
  });
  $('#input').addEventListener('input', resizeInput);

  $('#modelSelect').addEventListener('click', (e) => {
    if (e.target.closest('.ms-item')) return;
    const closed = $('#msMenu').classList.contains('hidden');
    $('#msMenu').classList.toggle('hidden', !closed);
    $('#modelSelect').classList.toggle('open', closed);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#modelSelect')) { $('#msMenu').classList.add('hidden'); $('#modelSelect').classList.remove('open'); }
    if (!e.target.closest('.ctx-wrap')) $('#ctxPop').classList.add('hidden');
  });

  $('#themeBtn').addEventListener('click', toggleTheme);
  $('#settingsBtn').addEventListener('click', () => openModal('#settingsModal'));
  $('#apiBtn').addEventListener('click', openApiModal);
  $('#paletteBtn').addEventListener('click', openPalette);
  $('#upstreamPill').addEventListener('click', async () => {
    const full = $('#upstreamPill').dataset.full || $('#upstreamPill').textContent;
    if (await copyText(full)) toast('Upstream copied', 'info', 1500);
  });

  $('#resetSessionBtn').addEventListener('click', async () => {
    const b = $('#resetSessionBtn'); b.disabled = true; b.textContent = 'Resetting…';
    try { await api('/api/reset-session', { method: 'POST' }); toast('Fresh engine session.', 'info'); }
    catch (e) { toast(e.message, 'err'); }
    b.disabled = false; b.textContent = 'Reset engine session';
  });
  $('#saveSettingsBtn').addEventListener('click', async () => {
    try {
      await api('/api/settings', { method: 'POST', body: JSON.stringify({ systemPrompt: $('#sysPrompt').value, style: $('#styleSel').value }) });
      toast('Settings saved', 'info'); closeModals();
    } catch (e) { toast(e.message, 'err'); }
  });
  $('#apiTryBtn').addEventListener('click', apiTry);
  $('#apiToolBtn').addEventListener('click', apiToolTest);
  $$('.api-tab').forEach((b) => b.addEventListener('click', () => selectApiTab(b.dataset.apiTab)));

  $('#chatSearch').addEventListener('input', (e) => {
    state.search = e.target.value;
    clearTimeout(wire._t);
    wire._t = setTimeout(loadChats, 250);
  });

  $('#attachBtn').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', async (e) => { await addFiles(e.target.files); e.target.value = ''; });
  $('#micBtn').addEventListener('click', toggleMic);
  $('#composer').addEventListener('paste', async (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); await addFiles(files); }
  });
  $('#composer').addEventListener('dragover', (e) => e.preventDefault());
  $('#composer').addEventListener('drop', async (e) => {
    e.preventDefault();
    const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) await addFiles(files);
  });

  $('#ctxBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#ctxPop').classList.toggle('hidden');
  });
  $('#compactBtn').addEventListener('click', manualCompact);

  $('#scrollFab').addEventListener('click', () => scrollBottom(true));
  $('#messages').addEventListener('scroll', updateScrollFab, { passive: true });

  $('#paletteInput').addEventListener('input', (e) => { state.paletteIndex = 0; renderPalette(e.target.value); });
  $('#paletteInput').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); movePalette(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); movePalette(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); runPaletteCurrent(); }
  });

  $$('.modal [data-close]').forEach((b) => b.addEventListener('click', closeModals));
  $$('.modal').forEach((m) => m.addEventListener('click', (e) => { if (e.target === m) closeModals(); }));
  $$('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.copy;
    if (await copyText($('#' + id).textContent)) { b.textContent = 'Copied'; setTimeout(() => b.textContent = 'Copy', 1200); }
  }));

  // auth
  $('#authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    state.token = $('#authToken').value.trim();
    localStorage.setItem('ag_token', state.token);
    $('#authErr').textContent = '';
    try {
      await apiJson('/api/status');
      $('#authWall').classList.add('hidden');
      toast('Unlocked', 'info');
      initData();
    } catch (err) {
      $('#authErr').textContent = err.message;
      localStorage.removeItem('ag_token');
    }
  });

  // keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
    if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
    else if (mod && e.key.toLowerCase() === 'n') { e.preventDefault(); newChat(); }
    else if (mod && e.key.toLowerCase() === 'j') { e.preventDefault(); toggleTheme(); }
    else if (mod && e.key === ',') { e.preventDefault(); openModal('#settingsModal'); }
    else if (e.key === 'Escape') {
      if (!$('#paletteModal').classList.contains('hidden') || $$('.modal:not(.hidden)').length) closeModals();
      else if (state.streaming) stopGeneration();
      else if ($('#sidebar').classList.contains('open')) closeSidebar();
      else if (!$('#ctxPop').classList.contains('hidden')) $('#ctxPop').classList.add('hidden');
    }
    else if (!typing && e.key === '/') { e.preventDefault(); $('#input').focus(); }
    else if (!typing && e.key === '?') { e.preventDefault(); openModal('#shortcutsModal'); }
  });

  window.addEventListener('resize', updateScrollFab);
}

/* ---------------- init ---------------- */

async function initData() {
  try { setBoot(1, 25); await refreshModels(); } catch {}
  try { setBoot(2, 55); await refreshStatus(); } catch {}
  try { await loadSettings(); } catch {}
  try { await refreshUsage(); } catch {}
  try { await loadChats(); } catch {}
  renderSuggestions();
  finishBoot();
}

async function refreshModels() {
  const { models } = await apiJson('/api/models');
  state.models = models || [];
  if (state.models.length && !state.models.find((m) => m.id === state.model)) state.model = state.models[0].id;
  renderModelSelector();
}

async function init() {
  wire();
  applyTheme(localStorage.getItem('ag_theme') || 'dark');
  renderSuggestions();
  try {
    await initData();
  } catch (e) {
    finishBoot();
    if (!/unauthorized/i.test(e.message)) toast(e.message, 'err');
  }
  const params = new URLSearchParams(location.search);
  if (params.get('new') === '1') newChat();
  else if (params.get('api') === '1') openApiModal().catch(() => {});
  setInterval(refreshStatus, 30_000);
  setInterval(() => refreshUsage().catch(() => {}), 60_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshStatus().catch(() => {}); });
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
  }
}

init();
