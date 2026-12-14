'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { proxyPeers } = require('../src/lib/peers-proxy');

test('the peers service stays same-origin, read-only, and never receives credentials', async (t) => {
  const requests = [];
  const upstream = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Security-Policy', "default-src 'self'");
    if (req.url === '/api/peers?moved=1') { res.writeHead(301, { Location: 'https://elsewhere.test/' }); return res.end(); }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const gateway = http.createServer((req, res) => {
    if (!proxyPeers(req, res, new URL(req.url, 'http://local'), target)) res.writeHead(404).end();
  });
  await new Promise(r => gateway.listen(0, '127.0.0.1', r));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); gateway.closeAllConnections(); gateway.close(); });
  const base = `http://127.0.0.1:${gateway.address().port}`;
  for (const path of ['/peers?peer=x', '/peers/']) {
    const redirect = await fetch(base + path, { redirect: 'manual' });
    assert.equal(redirect.status, 308, `${path} leads to the page`);
    assert.equal(redirect.headers.get('location'), '/');
  }
  const response = await fetch(base + '/peers/api/peers?peer=x', {
    headers: { Cookie: 'session=secret', Authorization: 'Bearer secret', 'X-Forwarded-Host': 'evil.test' },
  });
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(response.headers.get('content-security-policy'), "default-src 'self'");
  assert.equal(requests[0].url, '/api/peers?peer=x');
  for (const name of ['cookie', 'authorization', 'x-forwarded-host']) assert.equal(requests[0].headers[name], undefined);
  assert.equal((await fetch(base + '/peers/api/peers', { method: 'POST' })).status, 405);
  // Only the page's three paths go through, spelled exactly: Core's raw list
  // is the profiler's, however the path is written.
  for (const path of ['/peers/api/peerinfo', '/peers/api/%70eerinfo', '/peers/%61pi/peerinfo', '/peers/api/kinds',
    '/peers//attacker.test/resource', '/peers/api/peers/', '/peers/API/peers', '/peers/api%2Fpeers', '/peers/index.html']) {
    assert.equal((await fetch(base + path, { redirect: 'manual' })).status, 404, path);
  }
  assert.equal(requests.length, 1, 'none of them reached the service');
  assert.equal((await fetch(base + '/peers/api/peers?moved=1', { redirect: 'manual' })).headers.get('location'), null, 'a redirect from inside is not passed on');
  upstream.closeAllConnections();
  await new Promise(r => upstream.close(r));
  assert.equal((await fetch(base + '/peers/api/peers')).status, 502);
});

test('a browser revalidating the map or script gets the service\'s 304 through the proxy', async (t) => {
  let seen;
  const upstream = http.createServer((req, res) => {
    seen = req.headers['if-none-match'];
    if (seen === '"abc-gz"') { res.writeHead(304, { ETag: '"abc-gz"', 'Cache-Control': 'no-cache' }); return res.end(); }
    res.writeHead(200, { ETag: '"abc-gz"', 'Cache-Control': 'no-cache', 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const front = http.createServer((req, res) => proxyPeers(req, res, new URL(req.url, 'http://x'), `http://127.0.0.1:${upstream.address().port}`));
  await new Promise(r => front.listen(0, '127.0.0.1', r));
  t.after(() => { front.close(); upstream.close(); });
  const url = `http://127.0.0.1:${front.address().port}/peers/world.json`;
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('etag'), '"abc-gz"');
  await first.text();
  const again = await new Promise((resolve, reject) => {
    http.get(url, { headers: { 'If-None-Match': '"abc-gz"' } }, resolve).on('error', reject);
  });
  assert.equal(seen, '"abc-gz"');
  assert.equal(again.statusCode, 304);
  assert.equal(again.headers.etag, '"abc-gz"');
  assert.equal(again.headers['cache-control'], 'no-cache');
  again.resume();
});

test('the proxy sends the app\'s token to the peers service, never the browser\'s (R-0512-04)', async () => {
  const http = require('node:http');
  const { proxyPeers } = require('../src/lib/peers-proxy');
  let seen;
  const upstream = http.createServer((req, res) => { seen = req.headers['x-peer-lab-token']; res.end('{}'); });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const front = http.createServer((req, res) => proxyPeers(req, res, new URL(req.url, 'http://x'), `http://127.0.0.1:${upstream.address().port}`));
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  const before = process.env.PEERS_TOKEN;
  try {
    process.env.PEERS_TOKEN = 'app-token';
    await fetch(`http://127.0.0.1:${front.address().port}/peers/api/peers`, { headers: { 'X-Peer-Lab-Token': 'from-browser' } });
    assert.equal(seen, 'app-token');
  } finally {
    if (before === undefined) delete process.env.PEERS_TOKEN; else process.env.PEERS_TOKEN = before;
    front.close();
    upstream.close();
  }
});
