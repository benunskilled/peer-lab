'use strict';

// R-1012-02: bounds on what many requests at once can hold, and a log that a
// caller refused over and over cannot fill.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-limits-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';
process.env.PEERS_HEALTH_URL = 'off';

const db = require('../src/lib/db');
const { server } = require('../src/dashboard-server');

let port;
test.before(async () => {
  db.open();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
test.after(() => { server.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

// A write that starts its body and never finishes it: holds a place.
function openWrite() {
  const req = http.request({ host: '127.0.0.1', port, path: '/api/rotation/toggle', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': '100', 'Sec-Fetch-Site': 'same-origin' } });
  req.on('error', () => {});
  req.write('{"enabled":');
  return req;
}

function post(pathname, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'Sec-Fetch-Site': 'same-origin' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('past eight bodies being read at once, a write is told to wait, and the places come back', async () => {
  const held = Array.from({ length: 8 }, openWrite);
  await new Promise((r) => setTimeout(r, 200));
  const busy = await post('/api/rotation/toggle', { enabled: false });
  assert.equal(busy.status, 503, busy.body);
  for (const r of held) r.destroy();
  await new Promise((r) => setTimeout(r, 200));
  const again = await post('/api/rotation/toggle', { enabled: false });
  assert.notEqual(again.status, 503, 'the places were given back when the connections closed');
});

test('past sixteen requests waiting on the peers service, the next one is told to wait', async () => {
  const pending = [];
  let answer = false;
  const hang = http.createServer((req, res) => { if (answer) res.end('ok'); else pending.push(res); });
  await new Promise((r) => hang.listen(0, '127.0.0.1', r));
  process.env.PEERS_URL = `http://127.0.0.1:${hang.address().port}`;
  const opened = [];
  try {
    for (let i = 0; i < 16; i += 1) {
      const req = http.get({ host: '127.0.0.1', port, path: '/peers/app.js' });
      req.on('error', () => {});
      opened.push(req);
    }
    await new Promise((r) => setTimeout(r, 300));
    const status = await new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: '/peers/app.js' }, (res) => { res.resume(); resolve(res.statusCode); }));
    assert.equal(status, 503);
    for (const r of opened) r.destroy();
    await new Promise((r) => setTimeout(r, 300));
    answer = true;
    const after = await new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: '/peers/app.js' }, (res) => { res.resume(); resolve(res.statusCode); }));
    assert.equal(after, 200, 'the places came back');
  } finally {
    for (const res of pending) res.end();
    hang.close();
    delete process.env.PEERS_URL;
  }
});
