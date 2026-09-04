'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const mock = require('./mock-chatgpt');
const { ChatGPTDriver } = require('../chatgpt');

let port;
let driver;
let profileDir;

before(async () => {
  port = await mock.start(0);
  process.env.HOME_URL = `http://127.0.0.1:${port}/`;
  profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-recover-test-'));
  driver = new ChatGPTDriver({
    headed: false,
    profileDir,
    timeoutMs: 20000,
    selectorsFile: path.join(profileDir, 'selectors.json'),
  });
  await driver.start();
});

after(async () => {
  if (driver) await driver.dispose().catch(() => {});
  delete process.env.HOME_URL;
  fs.rmSync(profileDir, { recursive: true, force: true });
  await mock.stop().catch(() => {});
});

test('driver recovers when the browser dies mid-session', async () => {
  assert.equal(driver.ready, true);
  const chat = await driver.ensureChat('recover-1');
  assert.ok(chat, 'initial chat page created');

  // simulate a dead browser: kill the browser process behind the context
  const browser = driver.context.browser && driver.context.browser();
  assert.ok(browser, 'context should expose a browser');
  await browser.close().catch(() => {});

  // old cached page is now dead
  const stale = driver.pages['recover-1'];
  assert.ok(stale.isClosed(), 'cached page should be closed after browser death');

  // ensureChat must relaunch and still hand back a working page
  const fresh = await driver.ensureChat('recover-1');
  assert.ok(fresh && !fresh.isClosed(), 'ensureChat should return a live page after recovery');
  assert.equal(driver.ready, true);
  assert.ok(driver.context, 'context should be a fresh browser');
  const s = await driver.status();
  assert.equal(s.composerReady, true, 'recovered page should reach the composer');
  console.log('[test] recovery OK: browser relaunched, page usable');
});