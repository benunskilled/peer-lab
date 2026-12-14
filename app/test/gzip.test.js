'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-gzip-'));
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

test.after(() => {
  server.close();
});

// fetch unpacks on its own, so this looks at the raw bytes.
function get(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('text answers are packed for a browser that takes gzip', async () => {
  for (const pathname of ['/', '/app.js', '/style.css']) {
    const res = await get(pathname, { 'Accept-Encoding': 'gzip, deflate, br' });
    assert.equal(res.status, 200, pathname);
    assert.equal(res.headers['content-encoding'], 'gzip', pathname);
    assert.equal(Number(res.headers['content-length']), res.body.length, pathname);
    const plain = await get(pathname);
    assert.equal(plain.headers['content-encoding'], undefined, `${pathname} unpacked without gzip`);
    assert.deepEqual(zlib.gunzipSync(res.body), plain.body, `${pathname} unpacks to the same bytes`);
  }
});

test('a small answer stays plain: packing it would not pay', async () => {
  const res = await get('/api/peers/ranking', { 'Accept-Encoding': 'gzip' });
  assert.equal(res.status, 200);
  assert.ok(res.body.length < 1024, 'an empty database gives a short ranking');
  assert.equal(res.headers['content-encoding'], undefined);
  assert.ok(Array.isArray(JSON.parse(res.body)));
});

test('the event stream is never packed', async () => {
  await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
      assert.equal(res.headers['content-encoding'], undefined);
      res.destroy();
      resolve();
    }).on('error', reject);
  });
});

test('a page file is packed once and the packed copy reused (R-1012-02)', async () => {
  const zlibMod = require('zlib');
  const real = zlibMod.gzipSync;
  let calls = 0;
  zlibMod.gzipSync = (...a) => { calls += 1; return real(...a); };
  try {
    await get('/style.css', { 'Accept-Encoding': 'gzip' }); // fills the cache if it was empty
    calls = 0;
    const a = await get('/style.css', { 'Accept-Encoding': 'gzip' });
    const b = await get('/style.css', { 'Accept-Encoding': 'gzip' });
    assert.equal(calls, 0, 'no new packing for a file already packed');
    assert.deepEqual(a.body, b.body);
  } finally {
    zlibMod.gzipSync = real;
  }
});

// A reload asks "still the same?" and gets 304 without the body (review
// 14.12.2026): before, no-cache had no tag to ask with, so every reload
// fetched the whole page again.
test('a page file answers a matching If-None-Match with 304, per encoding', async () => {
  const packed = await get('/app.js', { 'Accept-Encoding': 'gzip' });
  const plain = await get('/app.js');
  assert.ok(packed.headers.etag && plain.headers.etag);
  assert.notEqual(packed.headers.etag, plain.headers.etag, 'packed and plain bytes differ, so do their tags');
  const again = await get('/app.js', { 'Accept-Encoding': 'gzip', 'If-None-Match': packed.headers.etag });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  assert.equal(again.headers['cache-control'], 'no-cache');
  // The plain tag does not fit the packed answer: the full answer comes.
  const other = await get('/app.js', { 'Accept-Encoding': 'gzip', 'If-None-Match': plain.headers.etag });
  assert.equal(other.status, 200);
  assert.ok(other.body.length > 0);
  // API answers carry no tag.
  const api = await get('/api/peers/ranking');
  assert.equal(api.headers.etag, undefined);
});
