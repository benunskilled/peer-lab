'use strict';

// A browser that leaves while the caller's address is being looked up must not
// take a place for good: after 16 such reads the peer list, after 8 such writes
// every button answered "busy" until a restart (review 22.12.2026).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('node:http');
const net = require('node:net');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-left-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';
process.env.BITCOIN_RPC_HOST = '127.0.0.1';
process.env.BITCOIN_RPC_PORT = '9';
process.env.PEERS_HEALTH_URL = 'off';

const db = require('../src/lib/db');
const { server, setWriteSourceForTest } = require('../src/dashboard-server');

const upstream = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end('{}'); });
let waitMs = 0;
let port;

test.before(async () => {
  db.open();
  const check = async () => { if (waitMs) await new Promise((r) => setTimeout(r, waitMs)); return true; };
  check.describe = () => ({});
  setWriteSourceForTest(check);
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  process.env.PEERS_URL = `http://127.0.0.1:${upstream.address().port}`;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
test.after(() => { for (const s of [server, upstream]) { s.closeAllConnections(); s.close(); } });

const leave = (request) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => { s.write(request); setTimeout(() => { s.destroy(); resolve(); }, 10); });
  s.on('error', () => {});
});

test('reads, writes and event streams left during the look-up take no place', async () => {
  waitMs = 60;
  const body = '{"enabled":false}';
  await Promise.all([
    ...Array.from({ length: 20 }, () => leave('GET /peers/api/peers HTTP/1.1\r\nHost: x\r\n\r\n')),
    ...Array.from({ length: 12 }, () => leave(`POST /api/stratum/toggle HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`)),
    ...Array.from({ length: 40 }, () => leave('GET /api/events HTTP/1.1\r\nHost: x\r\n\r\n')),
  ]);
  await new Promise((r) => setTimeout(r, 200));
  waitMs = 0;
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/peers/api/peers`)).status, 200);
  assert.equal((await fetch(`${base}/api/stratum/toggle`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body })).status, 200);
  const stream = new AbortController();
  assert.equal((await fetch(`${base}/api/events`, { signal: stream.signal })).status, 200);
  stream.abort();
});
