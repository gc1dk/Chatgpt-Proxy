'use strict';

// Renders public/icon.svg into the PNG sizes used by the web manifest.
// Run: node test/make-icons.js

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const svg = fs.readFileSync(path.join(ROOT, 'public', 'icon.svg'), 'utf8');

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ channel: 'msedge' });
  } catch {
    browser = await chromium.launch();
  }
  try {
    for (const size of [192, 512]) {
      const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
      const scaled = svg.replace('width="512" height="512"', `width="${size}" height="${size}"`);
      await page.setContent(
        `<style>html,body{margin:0;width:${size}px;height:${size}px;overflow:hidden;background:#080c12}svg{display:block;width:${size}px;height:${size}px}</style>${scaled}`
      );
      await page.screenshot({ path: path.join(ROOT, 'public', `icon-${size}.png`), clip: { x: 0, y: 0, width: size, height: size } });
      await page.close();
      console.log('wrote public/icon-' + size + '.png');
    }
  } finally {
    await browser.close();
  }
})();
