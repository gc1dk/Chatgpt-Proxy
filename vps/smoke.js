#!/usr/bin/env node
'use strict';

// vps/smoke.js — zero-dependency health check for a deployed gateway.
//
//   node vps/smoke.js [base-url] [auth-token] [--full]
//
// Default checks are safe to run on every deploy: health, model catalog,
// capabilities, auth enforcement and API shape. --full additionally asks the
// upstream for a short reply and reads a streaming response. Generation can
// fail when the upstream guest session is rate-limited; that is reported as a
// warning-style failure so operators do not confuse it with a broken proxy.
//
// Inside the Docker stack:
//   docker compose exec gateway node vps/smoke.js
// Bare metal:
//   AUTH_TOKEN=... node vps/smoke.js http://127.0.0.1:3000

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('-')));
const positional = args.filter((a) => !a.startsWith('-'));

if (flags.has('--help') || flags.has('-h')) {
  console.log(`Usage: node vps/smoke.js [base-url] [auth-token] [--full]

  base-url     default: GATEWAY_URL or http://127.0.0.1:3000
  auth-token   default: AUTH_TOKEN environment variable
  --full       also run one non-streaming and one streaming completion
  --json       print the summary as JSON (useful for monitoring)`);
  process.exit(0);
}

for (const flag of flags) {
  if (!['--full', '--json', '--help', '-h'].includes(flag)) {
    console.error(`Unknown option: ${flag}. Use --help.`);
    process.exit(2);
  }
}

let base = (positional[0] || process.env.GATEWAY_URL || 'http://127.0.0.1:3000')
  .replace(/\/+$/, '');
if (!/^https?:\/\//i.test(base)) base = 'http://' + base;
const token = positional[1] || process.env.AUTH_TOKEN || '';
const full = flags.has('--full');
const jsonOut = flags.has('--json');
const checks = [];
let failures = 0;

const color = process.stdout.isTTY && !jsonOut;
const green = (s) => (color ? `\x1b[32m${s}\x1b[0m` : s);
const red = (s) => (color ? `\x1b[31m${s}\x1b[0m` : s);
const dim = (s) => (color ? `\x1b[2m${s}\x1b[0m` : s);

function record(ok, name, detail) {
  checks.push({ ok, name, detail: detail || '' });
  if (!ok) failures++;
  if (!jsonOut) {
    const mark = ok ? green('PASS') : red('FAIL');
    console.log(`  ${mark}  ${name}${detail ? dim(' — ' + detail) : ''}`);
  }
}

function headers(extra = {}, withAuth = true) {
  return {
    'Content-Type': 'application/json',
    ...(withAuth && token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

async function request(path, options = {}, withAuth = true) {
  const timeout = options.timeout || (full ? 360000 : 20000);
  const res = await fetch(base + path, {
    ...options,
    headers: headers(options.headers || {}, withAuth),
    signal: AbortSignal.timeout(timeout),
  });
  return res;
}

async function jsonRequest(path, options = {}, withAuth = true) {
  const res = await request(path, options, withAuth);
  let body = null;
  try { body = await res.json(); } catch {}
  return { res, body };
}

function text(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((part) => text(part)).join('');
  if (typeof value === 'object' && typeof value.text === 'string') return value.text;
  return text(value.content);
}

async function checkHealth() {
  try {
    const { res, body } = await jsonRequest('/health', {}, false);
    record(res.status === 200, 'GET /health returns 200', `HTTP ${res.status}`);
    record(!!body && body.ok === true, 'health payload is ok');
    record(Array.isArray(body?.models) && body.models.includes('gpt-6'),
      'health advertises gpt-6');
    record(body?.api?.tools === true, 'health advertises tool support');
  } catch (e) {
    record(false, 'GET /health reaches the gateway', e.message);
  }
}

async function checkAuth() {
  const { res, body } = await jsonRequest('/v1/models');
  record(res.status === 200, 'GET /v1/models returns 200', `HTTP ${res.status}`);
  const models = Array.isArray(body?.data) ? body.data : [];
  record(models.some((m) => m.id === 'gpt-6'), 'model catalog contains gpt-6');
  const model = models.find((m) => m.id === 'gpt-6');
  record(Array.isArray(model?.supported_parameters) && model.supported_parameters.includes('tools'),
    'model advertises tools');
  record(model?.capabilities?.tools === true, 'model capabilities include tools');

  if (!token) {
    record(true, 'AUTH_TOKEN is unset (gateway is open)', 'set AUTH_TOKEN before public exposure');
    return;
  }

  const unauth = await request('/v1/models', {}, false);
  record(unauth.status === 401, 'AUTH_TOKEN rejects requests without a key', `HTTP ${unauth.status}`);

  const alt = await request('/v1/models', { headers: { 'x-api-key': token } }, false);
  record(alt.status === 200, 'AUTH_TOKEN also accepts x-api-key', `HTTP ${alt.status}`);

  const alias = await request('/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'gpt-6', messages: [{ role: 'user', content: 'Hi' }] }),
  }, false);
  record(alias.status === 401, 'auth also protects convenience aliases', `HTTP ${alias.status}`);
}

async function checkMeta() {
  const { res, body } = await jsonRequest('/api/meta');
  record(res.status === 200, 'GET /api/meta returns 200', `HTTP ${res.status}`);
  record(body?.capabilities?.tools === true, 'meta advertises tools');
  record(body?.capabilities?.responses === true, 'meta advertises the Responses API');
  record(body?.capabilities?.anthropic === true && body?.capabilities?.ollama === true,
    'meta advertises Anthropic and Ollama protocols');
}

async function checkChat() {
  let res;
  try {
    res = await request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-6',
        messages: [{ role: 'user', content: 'Reply with exactly: gateway-ok' }],
      }),
    });
  } catch (e) {
    record(false, 'non-streaming chat completes', e.message);
    return;
  }
  const body = await res.json().catch(() => null);
  const content = text(body?.choices?.[0]?.message?.content);
  record(res.status === 200, 'non-streaming chat returns 200', `HTTP ${res.status}`);
  record(content.length > 0, 'non-streaming chat returns text', content.slice(0, 60));
  if (res.status !== 200) {
    record(false, 'upstream answered', body?.error?.message || 'no error detail');
  }
}

async function checkStream() {
  let res;
  try {
    res = await request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-6',
        stream: true,
        messages: [{ role: 'user', content: 'Count from one to three.' }],
      }),
    });
  } catch (e) {
    record(false, 'streaming chat connects', e.message);
    return;
  }
  record(res.status === 200, 'streaming chat returns 200', `HTTP ${res.status}`);
  if (!res.ok || !res.body) return;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let events = 0;
  let content = '';
  let done = false;

  while (true) {
    const { value, done: finished } = await reader.read();
    if (finished) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      events++;
      if (data === '[DONE]') { done = true; continue; }
      try {
        const chunk = JSON.parse(data);
        content += text(chunk.choices?.[0]?.delta?.content);
      } catch {}
    }
  }
  // Flush a final line if the server closed without a trailing newline.
  if (buffer.startsWith('data:')) {
    const data = buffer.slice(5).trim();
    if (data === '[DONE]') done = true;
  }
  record(events > 0, 'streaming chat emits SSE events', `${events} events`);
  record(content.length > 0, 'streaming chat emits text', content.slice(0, 60));
  record(done, 'streaming chat ends with [DONE]');
}

(async () => {
  if (!jsonOut) {
    console.log(`AI Gateway smoke test`);
    console.log(`  target: ${base}`);
    console.log(`  auth:   ${token ? 'token supplied' : 'none'}`);
    console.log(`  mode:   ${full ? 'full (includes upstream generation)' : 'quick'}`);
    console.log('');
  }

  try {
    await checkHealth();
    await checkAuth();
    await checkMeta();
    if (full) {
      await checkChat();
      await checkStream();
    }
  } catch (e) {
    record(false, 'smoke test aborted', e.message);
  }

  if (jsonOut) {
    console.log(JSON.stringify({
      target: base,
      ok: failures === 0,
      passed: checks.filter((c) => c.ok).length,
      failed: failures,
      checks,
    }, null, 2));
  } else {
    const passed = checks.filter((c) => c.ok).length;
    console.log('');
    if (failures === 0) {
      console.log(green(`ALL PASSED — ${passed} checks`));
      if (!full) console.log(dim('Run again with --full to test an actual upstream completion.'));
    } else {
      console.log(red(`FAILURES — ${passed} passed, ${failures} failed`));
      if (full) {
        console.log(dim('Upstream generation can fail independently when the guest session is rate-limited.'));
        console.log(dim('Re-run quick mode; if it passes, the gateway itself is healthy.'));
      }
    }
  }

  // Set the code instead of calling process.exit() so stdout can flush fully
  // when output is piped or redirected (notably on Windows).
  process.exitCode = failures === 0 ? 0 : 1;
})();
