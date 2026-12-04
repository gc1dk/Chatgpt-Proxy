'use strict';

// Headless UI smoke test against the mock engine. Verifies the desktop shell,
// streaming chat, token accounting, the API panel and its tool-call demo, plus
// a mobile viewport with no horizontal overflow.
//
//   node test/ui-test.js
//
// No browser network access is needed. The mock engine serves all replies.

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const PORT = 3600 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = path.join(__dirname, 'tmp', 'ui-' + PORT);
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const env = {
  ...process.env,
  PORT: String(PORT),
  HOST: '127.0.0.1',
  ENGINE_MOCK: '1',
  ENGINE_MOCK_TOOL: 'weather',
  ENGINE_MOCK_TOOL_ARGS: '',
  CHATS_FILE: path.join(TMP, 'chats.json'),
  SETTINGS_FILE: path.join(TMP, 'settings.json'),
  USAGE_FILE: path.join(TMP, 'usage.json'),
  AUTH_TOKEN: '',
};

let child;
let browser;
let passed = 0;
let failed = 0;
const failures = [];

function check(cond, name, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

async function waitReady() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(BASE + '/health');
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server did not become ready');
}

async function launchBrowser() {
  const { chromium } = require('playwright');
  try {
    return await chromium.launch({ channel: 'msedge', headless: true });
  } catch {
    return chromium.launch({ headless: true });
  }
}

async function waitForReply(page) {
  await page.waitForFunction(() => {
    const nodes = [...document.querySelectorAll('#messages .msg.assistant .bubble')];
    return nodes.some((n) => (n.textContent || '').includes('Mock engine reply'));
  }, { timeout: 45000 });
}

async function desktopRun() {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#boot', { state: 'detached', timeout: 25000 });
  console.log('\n[1] desktop shell');
  check((await page.title()).includes('AI Gateway'), 'page title is present');
  check((await page.textContent('#msName')).trim() === 'GPT-6', 'model selector shows GPT-6');
  check(await page.isVisible('#empty'), 'empty state is visible');
  check(await page.isVisible('#composer'), 'composer is visible');
  const manifest = await page.getAttribute('link[rel="manifest"]', 'href');
  check(manifest === 'manifest.webmanifest', 'web manifest is linked');

  console.log('\n[2] streaming chat');
  await page.fill('#input', 'Hello from the UI test');
  await page.press('#input', 'Enter');
  await waitForReply(page);
  const assistant = (await page.textContent('#messages .msg.assistant .bubble')).trim();
  check(assistant.includes('Mock engine reply'), 'assistant reply renders');
  const user = (await page.textContent('#messages .msg.user .bubble')).trim();
  check(user.includes('Hello from the UI test'), 'user bubble renders');
  check(await page.isHidden('#empty'), 'empty state hides once a chat starts');
  await page.waitForFunction(() => {
    const n = document.querySelector('#tokensUsed');
    return n && n.textContent && n.textContent !== '0';
  }, { timeout: 15000 }).catch(() => {});
  const tokens = (await page.textContent('#tokensUsed')).trim();
  check(tokens !== '0', 'all-time tokens-used counter updates', tokens);
  await page.waitForFunction(() => document.querySelectorAll('#chatList .chat-item, #chatList > *').length > 0, { timeout: 8000 }).catch(() => {});
  const chatCount = await page.locator('#chatList > *').count();
  check(chatCount > 0, 'chat appears in the sidebar');

  await page.click('#ctxBtn');
  const cpUsed = (await page.textContent('#cpUsed')).trim();
  check(cpUsed !== '0', 'context popover shows used tokens', cpUsed);
  await page.click('#ctxBtn');

  console.log('\n[3] API panel and tool-call demo');
  await page.click('#apiBtn');
  await page.waitForSelector('#apiModal:not(.hidden)');
  check((await page.textContent('#apiBadges')).toLowerCase().includes('tools'), 'capability badges include tools');
  check((await page.textContent('#apiCurl')).includes('/v1/chat/completions'), 'OpenAI snippet is populated');
  await page.click('#apiToolBtn');
  await page.waitForFunction(() => {
    const t = document.querySelector('#apiOut')?.textContent || '';
    return t.includes('final answer') || t.includes('No tool call returned') || t.startsWith('✕');
  }, { timeout: 90000 });
  const toolOut = await page.textContent('#apiOut');
  check(toolOut.includes('weather(') && toolOut.includes('final answer'), 'tool-call demo completes the round trip', toolOut.slice(0, 160));
  check(toolOut.includes('21'), 'tool result is sent back to the engine');
  await page.screenshot({ path: path.join(__dirname, 'ui-api.png') });
  await page.click('.api-tab[data-api-tab="anthropic"]');
  check(await page.isVisible('[data-api-pane="anthropic"]'), 'Anthropic tab opens');
  check((await page.textContent('#apiAnthropic')).includes('/v1/messages'), 'Anthropic snippet is populated');
  await page.click('.api-tab[data-api-tab="ollama"]');
  check(await page.isVisible('[data-api-pane="ollama"]'), 'Ollama tab opens');
  check((await page.textContent('#apiOllama')).includes('/api/chat'), 'Ollama snippet is populated');
  await page.click('#apiModal [data-close]');
  check(await page.isHidden('#apiModal'), 'API modal closes');
  check(pageErrors.length === 0, 'no uncaught page errors', pageErrors.join(' | '));

  await page.screenshot({ path: path.join(__dirname, 'ui-desktop.png'), fullPage: false });
  await context.close();
}

async function mobileRun() {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#boot', { state: 'detached', timeout: 25000 });

  console.log('\n[4] mobile layout');
  check(await page.isVisible('#menuBtn'), 'mobile menu button is visible');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(overflow <= 1, 'page has no horizontal overflow', String(overflow));
  await page.click('#menuBtn');
  check(await page.evaluate(() => document.querySelector('#sidebar').classList.contains('open')), 'sidebar opens on mobile');
  await page.click('#scrim');
  check(await page.evaluate(() => !document.querySelector('#sidebar').classList.contains('open')), 'sidebar closes on mobile');

  await page.fill('#input', 'Hello from a phone');
  await page.press('#input', 'Enter');
  await waitForReply(page);
  check((await page.textContent('#messages .msg.assistant .bubble')).includes('Mock engine reply'), 'mobile chat streams');

  await page.click('#menuBtn');
  await page.waitForFunction(() => document.querySelector('#sidebar').classList.contains('open'));
  await page.click('#apiBtn');
  await page.waitForSelector('#apiModal:not(.hidden)');
  const box = await page.locator('#apiModal .modal-card').boundingBox();
  check(!!box && box.width <= 390 && box.x >= -1, 'API modal fits the mobile viewport', JSON.stringify(box));
  await page.click('#apiModal [data-close]');
  await page.click('#sideClose');
  await page.waitForFunction(() => !document.querySelector('#sidebar').classList.contains('open'));
  await page.waitForTimeout(400);
  check(pageErrors.length === 0, 'no uncaught mobile page errors', pageErrors.join(' | '));
  await page.screenshot({ path: path.join(__dirname, 'ui-mobile.png') });
  await context.close();
}

(async () => {
  child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let boot = '';
  child.stdout.on('data', (d) => { boot += d.toString(); });
  child.stderr.on('data', (d) => { boot += d.toString(); });
  try {
    await waitReady();
    browser = await launchBrowser();
    await desktopRun();
    await mobileRun();
    console.log(`\n${failed === 0 ? 'ALL PASSED' : 'FAILURES'} — ${passed} passed, ${failed} failed`);
    if (failed) {
      console.log('\nFailed checks:');
      for (const f of failures) console.log('  - ' + f);
      console.log('\nServer output (tail):\n' + boot.slice(-3000));
      process.exitCode = 1;
    }
  } catch (e) {
    console.error('\nTEST CRASH:', e);
    console.error('\nServer output (tail):\n' + boot.slice(-4000));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (child) {
      try { child.kill(); } catch {}
      await new Promise((r) => setTimeout(r, 300));
      try { child.kill('SIGKILL'); } catch {}
    }
    setTimeout(() => process.exit(process.exitCode || 0), 100);
  }
})();
