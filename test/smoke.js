'use strict';
// smoke test: sends a real message through /api/chat, prints SSE events.
// usage: node test/smoke.js [port]
const port = process.argv[2] || process.env.PORT || 3000;
const base = 'http://localhost:' + port;
const msg = process.argv[3] || 'Reply with only the word: pong';

(async () => {
  const res = await fetch(base + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-client-id': 'smoketest' },
    body: JSON.stringify({ message: msg, model: 'auto' }),
  });
  if (!res.ok) {
    console.log('HTTP', res.status, await res.text());
    process.exit(1);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', event = '', data = '', got = 0, out = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7).trim();
        else if (line.startsWith('data: ')) data += line.slice(6).trim();
      }
      if (event) {
        got++;
        if (event === 'delta') { try { out += JSON.parse(data).text; } catch {} }
        else if (event === 'done') console.log('  …reply:', (JSON.parse(data).text || '').slice(0, 120));
        else if (event === 'error') console.log('  ✕ error:', JSON.parse(data));
        else console.log('  ↳', event, data.slice(0, 90));
      }
      event = ''; data = '';
    }
  }
  console.log('events:', got, '| reply chars:', out.length);
  if (out.length === 0) process.exit(2);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
