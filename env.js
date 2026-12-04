'use strict';

// env.js — zero-dependency .env loader (loaded before driver/server constants).
// Real environment variables always win.

const fs = require('fs');
const path = require('path');

if (!global.__aiGatewayEnvLoaded) {
  global.__aiGatewayEnvLoaded = true;
  try {
    const file = path.join(__dirname, '.env');
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line || /^\s*#/.test(line)) continue;
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m || process.env[m[1]] !== undefined) continue;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      process.env[m[1]] = v.replace(/\\n/g, '\n');
    }
  } catch {}
}

module.exports = {};
