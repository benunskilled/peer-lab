'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-api-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';
// No real Core: removing a peer sends addnode remove, which must not reach a
// node that happens to run on this machine.
process.env.BITCOIN_RPC_HOST = '127.0.0.1';
process.env.BITCOIN_RPC_PORT = '9';
// No neighbour in a test: 'off' skips the check entirely, so /api/status does
// not spend a DNS lookup on a container name that only exists on Umbrel.
process.env.PEERS_HEALTH_URL = 'off';

const db = require('../src/lib/db');
const health = require('../src/lib/health');
const { server } = require('../src/dashboard-server');

let baseUrl;

test.before(async () => {
  // No network in the tests: names resolve unless they end in .invalid
  // (RFC 6761), which never does - as the pool form and the probe now check.
  require('dns').promises.lookup = async (host) => {
    if (/\.invalid$/i.test(host)) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return { address: '192.0.2.1', family: 4 };
  };
  db.open();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server.close();
});

async function api(pathname, options = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', ...(options.headers || {}) },
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

test('POST /api/pools rejects a port that would crash the stratum service', async () => {
  // The HTML input has min/max attributes, but the API is reachable directly
  // and a stored out-of-range port used to put stratum-race into a restart
  // loop nothing could clear. Rejection has to happen here, not in the form.
  for (const port of [333333, 0, -1, 65536, 'abc']) {
    const { status, body } = await api('/api/pools', {
      method: 'POST',
      body: JSON.stringify({ label: 'Typo', host: 'pool.example', port }),
    });
    assert.equal(status, 400, `port ${port} must be rejected`);
    assert.match(body.error, /port|required/);
  }
  const stored = db.instance.prepare(`SELECT COUNT(*) AS n FROM stratum_pool WHERE label = 'Typo'`).get().n;
  assert.equal(stored, 0, 'nothing invalid may reach the database');
});

test('POST /api/pools rejects a malformed host and accepts a good one', async () => {
  const bad = await api('/api/pools', {
    method: 'POST',
    body: JSON.stringify({ label: 'Bad', host: 'http://pool.example/x', port: 3333 }),
  });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /host/);

  const good = await api('/api/pools', {
    method: 'POST',
    body: JSON.stringify({ label: '  Good Pool  ', host: ' pool.example ', port: '3333' }),
  });
  assert.equal(good.status, 200);
  const row = db.instance.prepare(`SELECT label, host, port FROM stratum_pool WHERE host = 'pool.example'`).get();
  assert.deepEqual(row, { label: 'Good Pool', host: 'pool.example', port: 3333 });
});

test('POST /api/pools answers 409 only for a duplicate, 500 for any other database error', async () => {
  const pool = { label: 'Twice', host: 'twice.example', port: 3333 };
  const first = await api('/api/pools', { method: 'POST', body: JSON.stringify(pool) });
  assert.equal(first.status, 200);
  const dup = await api('/api/pools', { method: 'POST', body: JSON.stringify(pool) });
  assert.equal(dup.status, 409);

  // A read-only database stands in for a full disk: the insert fails, but not
  // because the pool exists.
  db.instance.pragma('query_only = ON');
  try {
    const broken = await api('/api/pools', {
      method: 'POST',
      body: JSON.stringify({ label: 'New', host: 'new.example', port: 3333 }),
    });
    assert.equal(broken.status, 500);
    assert.equal(broken.body.error, 'internal error');
  } finally {
    db.instance.pragma('query_only = OFF');
  }
});

test('POST /api/pools refuses a host name that does not exist', async () => {
  const res = await fetch(`${baseUrl}/api/pools`, { method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ label: 'Typo', host: 'pool.typo.invalid', port: 3333 }) });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /not a name that exists/);
});

test('POST /api/pools stops at twenty pools', async () => {
  const before = db.instance.prepare('SELECT COUNT(*) AS n FROM stratum_pool').get().n;
  const add = (i) => api('/api/pools', { method: 'POST', body: JSON.stringify({ label: `Cap ${i}`, host: `cap${i}.example`, port: 3333 }) });
  try {
    for (let i = before; i < 20; i++) assert.equal((await add(i)).status, 200);
    const over = await add(99);
    assert.equal(over.status, 409);
    assert.match(over.body.error, /at most 20 pools/);
    assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM stratum_pool').get().n, 20);
  } finally {
    db.instance.prepare("DELETE FROM stratum_pool WHERE host LIKE 'cap%.example'").run();
  }
});

test('a request line that is no URL is answered 400, and the server keeps going', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '//' }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 400);
  assert.equal((await api('/api/health')).status, 200);
});

test('GET /api/health reports this process and every background service', async () => {
  const { status, body } = await api('/api/health');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(Object.keys(body.services).sort(), ['peer-profiler', 'relay-profiler', 'stratum-race']);
  // Nothing has written a heartbeat yet, so all three must read as not ok -
  // exactly the state that used to be invisible from anywhere.
  assert.equal(body.allServicesOk, false);
  for (const service of Object.values(body.services)) assert.equal(service.ok, false);

  health.write(db, 'peer-profiler');
  const after = await api('/api/health');
  assert.equal(after.body.services['peer-profiler'].ok, true);
  assert.equal(after.body.services['relay-profiler'].ok, false);
});

test('a stale heartbeat is reported as unhealthy', async () => {
  db.instance
    .prepare(`INSERT INTO meta (key, value) VALUES ('heartbeat:stratum-race', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify({ at: Date.now() - 10 * 60 * 1000 }));
  const { body } = await api('/api/health');
  assert.equal(body.services['stratum-race'].ok, false);
  assert.ok(body.services['stratum-race'].ageMs > 120000);
});

test('GET /api/events streams the current block immediately', async () => {
  const raceId = db.instance
    .prepare('INSERT INTO relay_race (block_hash, block_height, detected_at) VALUES (?, ?, ?)')
    .run('00000000000000000000feedface', 912345, Date.now()).lastInsertRowid;
  assert.ok(raceId);

  const received = await new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}/api/events`, (res) => {
      assert.match(res.headers['content-type'], /text\/event-stream/);
      assert.equal(res.headers['cache-control'], 'no-store, no-transform');
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        if (buffer.includes('event: block')) {
          req.destroy();
          resolve(buffer);
        }
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
    setTimeout(() => {
      req.destroy();
      reject(new Error('no block event within 3s'));
    }, 3000).unref();
  });

  const payload = JSON.parse(received.slice(received.indexOf('data: ') + 6, received.indexOf('\n\n', received.indexOf('data: '))));
  assert.equal(payload.blockHeight, 912345);
  assert.equal(payload.blockHash, '00000000000000000000feedface');
});

test('an unknown API route is a 404, not a crash', async () => {
  const { status, body } = await api('/api/nope');
  assert.equal(status, 404);
  assert.equal(body.error, 'not found');
});

// --- Routes the frontend depends on and nothing tested ----------------------
//
// Twelve of sixteen API routes had no test at all, including the one behind
// the Test button and every "400 address required" guard the dashboard relies
// on. These cover the contract each route actually promises its caller.

test('GET /api/status reports the peer counts and the manual cap', async () => {
  const { status, body } = await api('/api/status');
  assert.equal(status, 200);
  assert.equal(typeof body.live.total, 'number');
  assert.equal(typeof body.live.inbound, 'number');
  assert.equal(typeof body.live.outbound, 'number');
  // The frontend sizes the Manual Peers panel from this; without it the empty
  // slot rows silently fall back to a hardcoded 8.
  assert.equal(typeof body.maxManualPeers, 'number');
  // The folded Storage card shows this.
  assert.ok(body.dbBytes > 0, 'the database has a size on disk');
});

test('GET /api/peers/ranking answers with an array the tables can render', async () => {
  const { status, body } = await api('/api/peers/ranking');
  assert.equal(status, 200);
  assert.ok(Array.isArray(body));
});

test('the ranking hands the page only what it reads, and no flag that is off', async () => {
  const now = Date.now();
  const id = db.instance.prepare('INSERT INTO peer (address, first_seen_at) VALUES (?, ?)').run('198.51.100.21:8333', now).lastInsertRowid;
  db.instance.prepare(
    `INSERT INTO peer_session (peer_id, direction, connection_type, network, subver, started_at, services)
     VALUES (?, 'outbound', 'outbound-full-relay', 'ipv4', '/Satoshi:31.0.0/', ?, 'NETWORK')`).run(id, now);
  const { body } = await api('/api/peers/ranking');
  const row = body.find((p) => p.address === '198.51.100.21:8333');
  assert.ok(row && row.live === true && row.client === '/Satoshi:31.0.0/');
  for (const gone of ['minPingMs', 'direction', 'connectionType', 'score', 'firstPct', 'everManual', 'trustedSince']) {
    assert.ok(!(gone in row), `${gone} is the server's, not the page's`);
  }
  assert.ok(!('trusted' in row) && !('kept' in row), 'flags that are off are left out');
});

// The peer detail's line on who brings transactions reads these through the
// page's answer (21.12.2026: left out of PAGE_FIELDS, the line never showed).
test('the ranking hands the page the live session\'s transaction checks', async () => {
  const now = Date.now();
  const id = db.instance.prepare('INSERT INTO peer (address, first_seen_at) VALUES (?, ?)').run('198.51.100.22:8333', now).lastInsertRowid;
  db.instance.prepare(
    `INSERT INTO peer_session (peer_id, direction, connection_type, network, subver, started_at, services, tx_polls, tx_new_polls)
     VALUES (?, 'outbound', 'outbound-full-relay', 'ipv4', '/Satoshi:31.0.0/', ?, 'NETWORK', 40, 12)`).run(id, now);
  const { body } = await api('/api/peers/ranking');
  const row = body.find((p) => p.address === '198.51.100.22:8333');
  assert.equal(row.txPolls, 40);
  assert.equal(row.txNewPolls, 12);
  const quiet = body.find((p) => p.address === '198.51.100.21:8333');
  assert.ok(!('txPolls' in quiet) && !('txNewPolls' in quiet), 'none is left out');
});

test('a peer offering no services is flagged, whatever it calls itself', async () => {
  // The table marks it "never first" like a wallet: it has no blocks to pass on.
  // Same rule as the peer list. An empty services list is the peer saying so;
  // NULL is Core not saying, and proves nothing.
  const now = Date.now();
  const add = db.instance.prepare('INSERT INTO peer (address, first_seen_at) VALUES (?, ?)');
  const live = db.instance.prepare(
    `INSERT INTO peer_session (peer_id, direction, connection_type, network, subver, started_at, services)
     VALUES (?, 'inbound', 'inbound', 'ipv4', ?, ?, ?)`,
  );
  const cases = [['198.51.100.7:50001', '/Satoshi:31.0.0/', '', true],
    ['198.51.100.8:50002', '/Satoshi:31.0.0/', 'NETWORK,WITNESS', false],
    ['198.51.100.9:50003', '/Satoshi:31.0.0/', null, false]];
  for (const [address, subver, services] of cases) {
    live.run(add.run(address, now).lastInsertRowid, subver, now, services);
  }
  const { body } = await api('/api/peers/ranking');
  for (const [address, , , nothing] of cases) {
    const row = body.find((p) => p.address === address);
    assert.ok(row, `${address} is live and must be ranked`);
    assert.equal(Boolean(row.offersNothing), nothing, address);
  }
});

test('the peer routes say what is missing rather than failing obscurely', async () => {
  for (const route of ['/api/peers/untrust', '/api/peers/add-manual', '/api/peers/disconnect']) {
    // eslint-disable-next-line no-await-in-loop
    const { status, body } = await api(route, { method: 'POST', body: JSON.stringify({}) });
    assert.equal(status, 400, `${route} must reject a body with no address`);
    assert.match(body.error, /address/i);
  }
});

test('POST /api/peers/probe answers without touching anything', async () => {
  const before = db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer').get().n;
  const { status, body } = await api('/api/peers/probe', {
    method: 'POST',
    body: JSON.stringify({ host: 'not a host at all !!' }),
  });
  assert.equal(status, 422, 'unreachable is an answer, not a server error');
  assert.match(body.error, /not a valid address/i);
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer').get().n, before, 'probing is never an action');
});

// A typo is said as one: an IP with a number out of range, or a name that
// does not exist, used to come back as "no node answering" (21.11.2026).
test('POST /api/peers/probe calls an impossible IP or an unknown name invalid, not unreachable', async (t) => {
  // A name is looked up only on a node that reaches peers directly: through
  // Tor, the lookup would tell the local resolver (review 26.11.2026).
  t.mock.method(require('../src/lib/rpc'), 'getNetworkInfo', async () => ({ networks: [{ name: 'ipv4', limited: false, reachable: true, proxy: '' }, { name: 'ipv6', limited: false, reachable: true, proxy: '' }] }));
  for (const [host, want] of [['999.1.1.1', /not a valid IP address/], ['no-such-peer.invalid', /not a name that exists/]]) {
    const { status, body } = await api('/api/peers/probe', { method: 'POST', body: JSON.stringify({ host }) });
    assert.equal(status, 422);
    assert.match(body.error, want);
  }
});

test('a malformed body is the callers mistake, not a 500', async () => {
  const res = await fetch(`${baseUrl}/api/peers/untrust`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
    body: '{not json',
  });
  assert.equal(res.status, 400, 'answering 500 sends whoever is debugging this to the wrong place');
});

test('GET /api/rotation carries the toggle and the log', async () => {
  const { status, body } = await api('/api/rotation');
  assert.equal(status, 200);
  assert.equal(typeof body.enabled, 'boolean');
  assert.ok(Array.isArray(body.log));
});

test('POST /api/rotation/toggle round-trips, and GET agrees afterwards', async () => {
  const on = await api('/api/rotation/toggle', { method: 'POST', body: JSON.stringify({ enabled: true }) });
  assert.equal(on.status, 200);
  assert.equal(on.body.enabled, true);
  assert.equal((await api('/api/rotation')).body.enabled, true);

  const off = await api('/api/rotation/toggle', { method: 'POST', body: JSON.stringify({ enabled: false }) });
  assert.equal(off.body.enabled, false);
  assert.equal((await api('/api/rotation')).body.enabled, false, 'the dashboard reads this back on every poll');
});

test('PATCH /api/pools/:id will not disable a pool because the body was empty', async () => {
  const created = await api('/api/pools', {
    method: 'POST',
    body: JSON.stringify({ label: 'Patch Guard', host: 'patch.example', port: 3333 }),
  });
  assert.equal(created.status, 200);
  const id = db.instance.prepare(`SELECT id FROM stratum_pool WHERE label = 'Patch Guard'`).get().id;

  // This used to answer 200 and set enabled = 0.
  const empty = await api(`/api/pools/${id}`, { method: 'PATCH', body: JSON.stringify({}) });
  assert.equal(empty.status, 400);
  assert.equal(
    db.instance.prepare('SELECT enabled FROM stratum_pool WHERE id = ?').get(id).enabled,
    1,
    'the pool must still be enabled',
  );

  const real = await api(`/api/pools/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled: false }) });
  assert.equal(real.status, 200);
  assert.equal(db.instance.prepare('SELECT enabled FROM stratum_pool WHERE id = ?').get(id).enabled, 0);

  assert.equal((await api('/api/pools/999999', { method: 'PATCH', body: JSON.stringify({ enabled: true }) })).status, 404);
  assert.equal((await api(`/api/pools/${id}`, { method: 'DELETE' })).status, 200);
});

test('GET /api/widget/traffic gives Umbrel three tiles, the last one the peers in and out', async () => {
  const { status, body } = await api('/api/widget/traffic');
  assert.equal(status, 200);
  assert.equal(body.type, 'three-stats');
  assert.equal(body.items.length, 3, 'the three-stats widget type requires exactly three');
  for (const item of body.items) assert.equal(typeof item.text, 'string', 'a missing value renders as an empty tile on the home screen');
  assert.match(body.items[2].text, /^\d+ \/ \d+$/);
  assert.equal(body.items[2].subtext, 'peers in / out');
});

test('serveStatic refuses to walk out of the public directory', async () => {
  for (const attempt of ['/../package.json', '/..%2fpackage.json', '/%2e%2e/package.json']) {
    // eslint-disable-next-line no-await-in-loop
    const res = await fetch(`${baseUrl}${attempt}`);
    assert.ok(res.status === 404 || res.status === 403, `${attempt} must not be served`);
  }
  assert.equal((await fetch(`${baseUrl}/favicon.png`)).status, 200, 'but real assets still serve');
});

// --- security headers -------------------------------------------------------
//
// The same four on every response, and the CSP the same string the peers
// service sends (its main.go) - the page loads from both, so a rule that holds
// for one and not the other is a rule nobody can reason about.

const EXPECTED_CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";

test('the CSP is the peers service\'s, character for character', () => {
  const mainGo = process.env.PEERS_DIR
    ? path.join(process.env.PEERS_DIR, 'main.go')
    : path.join(__dirname, '..', '..', 'peers', 'main.go');
  const goCsp = fs.readFileSync(mainGo, 'utf8').match(/"Content-Security-Policy", "([^"]+)"/)[1];
  assert.equal(EXPECTED_CSP, goCsp);
});

function assertSecured(res, what) {
  assert.equal(res.headers.get('content-security-policy'), EXPECTED_CSP, `${what} must carry the CSP`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${what} must refuse sniffing`);
  assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN', `${what} must not be framable`);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer', `${what} must not leak a referrer`);
  // A self-hosted dashboard has no business being readable by another origin,
  // and adding CORS here would hand back exactly what the CSP above refuses.
  assert.equal(res.headers.get('access-control-allow-origin'), null, `${what} must not be CORS-open`);
}

test('API answers are kept by no cache (R-0512-04)', async () => {
  assert.equal((await fetch(`${baseUrl}/api/status`)).headers.get('cache-control'), 'no-store');
});

test('every response carries the security headers, page and API alike', async () => {
  assertSecured(await fetch(`${baseUrl}/`), 'the page');
  assertSecured(await fetch(`${baseUrl}/app.js`), 'a static asset');
  assertSecured(await fetch(`${baseUrl}/api/status`), 'an API reply');
  assertSecured(await fetch(`${baseUrl}/api/nope`), 'a 404');
  assertSecured(await fetch(`${baseUrl}/nope.html`), 'a missing file');
  assertSecured(await fetch(`${baseUrl}/../package.json`), 'a refused path');
});

// The policy is only worth serving if the page it is served with satisfies it.
// 'unsafe-inline' is not in that string, so a single inline handler or style
// attribute would silently stop half the dashboard working - and it would work
// perfectly in the developer's browser until the header was added.
test('the frontend satisfies the policy it is served with', async () => {
  const html = await (await fetch(`${baseUrl}/`)).text();
  const js = await (await fetch(`${baseUrl}/app.js`)).text();

  assert.equal(/<script(?![^>]*\bsrc=)/i.test(html), false, 'an inline <script> would need unsafe-inline');
  assert.equal(/<style[\s>]/i.test(html), false, 'an inline <style> block would need unsafe-inline');
  assert.equal(/\son[a-z]+\s*=\s*["']/i.test(html), false, 'an inline event handler would need unsafe-inline');
  assert.equal(/\sstyle\s*=\s*["']/i.test(html), false, 'a style="" attribute would need unsafe-inline');
  // Same three, written from JavaScript into innerHTML - the CSP does not care
  // which file the string came from.
  assert.equal(/<script|<style[\s>]|\sstyle="/i.test(js), false, 'app.js must not inject inline script or style either');
  // connect-src 'self': every request the page makes has to be same-origin.
  assert.equal(/fetch\(\s*(url|`\$\{location\.protocol\})/.test(js), false, 'a cross-origin fetch would be blocked');
});

// --- typed fields on the write endpoints ------------------------------------

test('a non-string address is refused with 422 rather than acted on', async () => {
  // A number here is not a bad address, it is a different instruction: Core's
  // disconnectnode takes either an address or a numeric peer id and picks by
  // JSON type, so this used to disconnect whatever session Core happened to
  // call peer 3 - one nobody selected and the page may never have shown.
  for (const route of ['/api/peers/untrust', '/api/peers/keep', '/api/peers/disconnect', '/api/peers/add-manual']) {
    for (const address of [3, true, { host: '1.2.3.4' }, ['1.2.3.4:8333'], '   ']) {
      // eslint-disable-next-line no-await-in-loop
      const { status, body } = await api(route, { method: 'POST', body: JSON.stringify({ address }) });
      assert.equal(status, 422, `${route} must refuse ${JSON.stringify(address)}`);
      assert.match(body.error, /address must be a string/, 'and say what it wanted instead');
    }
  }
});

test('a peer disconnected by hand is in the rotation log, with its recent record', async () => {
  const rpc = require('../src/lib/rpc');
  const { mock } = require('node:test');
  const disconnect = mock.method(rpc, 'disconnectNode', async () => {});
  const live = mock.method(rpc, 'getPeerInfo', async () => [{ id: 41, addr: '203.0.113.88:8333', network: 'ipv4' }]);
  try {
    const { status } = await api('/api/peers/disconnect', { method: 'POST', body: JSON.stringify({ address: '203.0.113.88:8333' }) });
    assert.equal(status, 200);
    assert.equal(disconnect.mock.callCount(), 1);
    assert.deepEqual(disconnect.mock.calls[0].arguments, [41], 'by Core\'s id for that very session');
    const row = db.instance.prepare("SELECT * FROM rotation_log WHERE action = 'disconnect' AND address = ?").get('203.0.113.88:8333');
    assert.ok(row, 'logged');
    assert.equal(row.note, null, 'no session, no direction; "by hand" is in the action\'s name');
  } finally {
    disconnect.mock.restore();
    live.mock.restore();
    db.instance.prepare("DELETE FROM rotation_log WHERE action = 'disconnect'").run();
  }
});

test('a peer disconnected by hand says whether it had dialled in or was dialled', async () => {
  const rpc = require('../src/lib/rpc');
  const { mock } = require('node:test');
  const disconnect = mock.method(rpc, 'disconnectNode', async () => {});
  const live = mock.method(rpc, 'getPeerInfo', async () => [
    { id: 1, addr: '203.0.113.89:50123', network: 'ipv4' }, { id: 2, addr: '203.0.113.90:8333', network: 'ipv4' }]);
  try {
    for (const [address, direction] of [['203.0.113.89:50123', 'inbound'], ['203.0.113.90:8333', 'outbound']]) {
      const peer = db.getOrCreatePeer(address);
      db.instance
        .prepare('INSERT INTO peer_session (peer_id, direction, connection_type, started_at, ended_at) VALUES (?, ?, ?, ?, NULL)')
        .run(peer.id, direction, direction === 'inbound' ? 'inbound' : 'outbound-full-relay', Date.now() - 60000);
      // eslint-disable-next-line no-await-in-loop
      await api('/api/peers/disconnect', { method: 'POST', body: JSON.stringify({ address }) });
      const row = db.instance.prepare("SELECT note FROM rotation_log WHERE action = 'disconnect' AND address = ?").get(address);
      assert.equal(row.note, direction);
    }
  } finally {
    disconnect.mock.restore();
    live.mock.restore();
    db.instance.prepare("DELETE FROM rotation_log WHERE action = 'disconnect'").run();
  }
});

test('a refused disconnect leaves no line in the rotation log', async () => {
  const rpc = require('../src/lib/rpc');
  const { mock } = require('node:test');
  const disconnect = mock.method(rpc, 'disconnectNode', async () => { throw new Error('Node not found in connected nodes'); });
  try {
    const { status } = await api('/api/peers/disconnect', { method: 'POST', body: JSON.stringify({ address: '203.0.113.89:8333' }) });
    assert.equal(status, 422);
    assert.equal(db.instance.prepare("SELECT COUNT(*) AS n FROM rotation_log WHERE action = 'disconnect'").get().n, 0);
  } finally {
    disconnect.mock.restore();
  }
});

test('a manual peer removed by hand asks the profiler for a pass and is not tried again; a never-manual one does neither', async () => {
  const peerRotation = require('../src/lib/peer-rotation');
  peerRotation.setEnabled(true);
  const tried = (a) => db.instance.prepare('SELECT ok, reason FROM slot_fill_tried WHERE address = ?').get(a);
  try {
    db.instance.prepare('INSERT INTO trusted_peer (address, created_at) VALUES (?, ?)').run('203.0.113.79:8333', Date.now());
    await api('/api/peers/untrust', { method: 'POST', body: JSON.stringify({ address: '203.0.113.79:8333' }) });
    assert.deepEqual({ ...tried('203.0.113.79:8333') }, { ok: 0, reason: 'removed' }, 'held against, like one Core could not reach');
    assert.equal(peerRotation.wantsPass(), true, 'the profiler runs a pass at its next poll');
    assert.equal(peerRotation.wantsPass(), false, 'once');
    await api('/api/peers/untrust', { method: 'POST', body: JSON.stringify({ address: '203.0.113.80:8333' }) });
    assert.equal(tried('203.0.113.80:8333'), undefined);
    assert.equal(peerRotation.wantsPass(), false, 'nothing was freed');
  } finally {
    peerRotation.setEnabled(false);
    db.instance.prepare("DELETE FROM rotation_log WHERE action = 'unmanual'").run();
    db.instance.prepare('DELETE FROM slot_fill_tried').run();
  }
});

test('a real trusted peer is still removable, and a missing address still says so', async () => {
  // The guard must reject the type, not the route: the string path is what the
  // dashboard's Remove button uses on every manual peer.
  db.instance
    .prepare(`INSERT INTO trusted_peer (address, created_at) VALUES (?, ?)`)
    .run('203.0.113.77:8333', Date.now());
  const { status } = await api('/api/peers/untrust', {
    method: 'POST',
    body: JSON.stringify({ address: '203.0.113.77:8333' }),
  });
  assert.equal(status, 200);
  assert.equal(db.instance.prepare(`SELECT COUNT(*) AS n FROM trusted_peer WHERE address = '203.0.113.77:8333'`).get().n, 0);
  const row = db.instance.prepare("SELECT * FROM rotation_log WHERE action = 'unmanual' AND address = ?").get('203.0.113.77:8333');
  assert.ok(row, 'a peer removed by hand is in the log');
  assert.equal(row.note, null, 'no note: the place is under the address');
  db.instance.prepare("DELETE FROM rotation_log WHERE action = 'unmanual'").run();
  await api('/api/peers/untrust', { method: 'POST', body: JSON.stringify({ address: '203.0.113.78:8333' }) });
  assert.equal(db.instance.prepare("SELECT COUNT(*) AS n FROM rotation_log WHERE action = 'unmanual'").get().n, 0, 'not one that was never manual');

  const missing = await api('/api/peers/untrust', { method: 'POST', body: JSON.stringify({}) });
  assert.equal(missing.status, 400, 'left out is still 400 - a different mistake from sent wrong');
});

test('Disconnect and Remove ask Core first: no session, another app here, or no manual peer is refused (R-0512-04)', async () => {
  const rpc = require('../src/lib/rpc');
  const config = require('../src/lib/config');
  const { mock } = require('node:test');
  const local = `${config.umbrelInternalNetworkCidr.split('/')[0].replace(/\.0$/, '.9')}:50000`;
  const disconnect = mock.method(rpc, 'disconnectNode', async () => {});
  const addnode = mock.method(rpc, 'addNode', async () => {});
  const live = mock.method(rpc, 'getPeerInfo', async () => [
    { id: 7, addr: local, network: 'ipv4', connection_type: 'inbound' },
    { id: 8, addr: '203.0.113.95:8333', network: 'ipv4', connection_type: 'manual' },
  ]);
  const added = mock.method(rpc, 'getAddedNodeInfo', async () => [{ addednode: '203.0.113.96:8333' }]);
  const post = (route, address) => api(route, { method: 'POST', body: JSON.stringify({ address }) }).then((r) => r.status);
  try {
    assert.equal(await post('/api/peers/disconnect', '203.0.113.94:8333'), 404, 'not connected');
    assert.equal(await post('/api/peers/disconnect', local), 422, 'another app on this Umbrel');
    assert.equal(disconnect.mock.callCount(), 0);

    assert.equal(await post('/api/peers/untrust', '203.0.113.94:8333'), 404, 'never manual anywhere');
    assert.equal(addnode.mock.callCount(), 0, 'Core was not told to remove anything');
    assert.equal(await post('/api/peers/untrust', '203.0.113.95:8333'), 200, 'a live manual connection');
    assert.equal(await post('/api/peers/untrust', '203.0.113.96:8333'), 200, 'in Core\'s addnode list, not adopted');
  } finally {
    disconnect.mock.restore();
    addnode.mock.restore();
    live.mock.restore();
    added.mock.restore();
    db.instance.prepare("DELETE FROM rotation_log WHERE action IN ('disconnect', 'unmanual')").run();
  }
});

// --- the range on /api/pools ------------------------------------------------

test('a huge range is capped instead of compiling a statement SQLite refuses', async () => {
  // "last N races" becomes one bound parameter per race, and SQLite will not
  // compile a statement with more than 32,766 of them. Number(range) was taken
  // as given, so the size of that list was the caller's to choose and grew with
  // the history on its own: past the limit the panel stopped answering at all.
  const rows = [];
  for (let i = 0; i < 33_000; i += 1) rows.push(i.toString(16).padStart(64, '0'));
  const insert = db.instance.prepare('INSERT INTO stratum_race (prevhash, created_at) VALUES (?, 1)');
  db.instance.transaction((all) => { for (const h of all) insert.run(h); })(rows);

  try {
    const { status, body } = await api('/api/pools?range=100000');
    assert.equal(status, 200, 'a range past the limit must still answer');
    assert.ok(Array.isArray(body));
    // And the ordinary windows are untouched by the cap.
    assert.equal((await api('/api/pools?range=10')).status, 200);
    assert.equal((await api('/api/pools?range=all')).status, 200, 'all-time binds no parameters at all');
  } finally {
    db.instance.prepare('DELETE FROM stratum_race').run();
  }
});

// --- how many event streams may be open -------------------------------------

test('the event stream is capped, and says so politely past the limit', async () => {
  // Each stream is a response held open for as long as its tab plus a
  // keepalive timer; nothing bounded the number, so a page anyone on the LAN
  // can open in a loop was enough to exhaust this process's descriptors.
  const open = [];
  const connect = () => new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}/api/events`, (res) => {
      res.resume();
      resolve({ req, status: res.statusCode });
    });
    req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
  });

  try {
    for (let i = 0; i < 32; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const c = await connect();
      open.push(c.req);
      assert.equal(c.status, 200, `stream ${i + 1} is within the limit`);
    }
    const refused = await connect();
    open.push(refused.req);
    assert.equal(refused.status, 503, 'the 33rd is refused');
  } finally {
    for (const req of open) req.destroy();
  }

  // And the limit is a limit, not a latch: closing a tab frees its slot - as
  // soon as the server has seen the close, which takes a moment, so it is
  // asked again until then (up to two seconds) rather than after a fixed wait.
  let again;
  for (const end = Date.now() + 2000; ;) {
    // eslint-disable-next-line no-await-in-loop
    again = await connect();
    again.req.destroy();
    if (again.status === 200 || Date.now() > end) break;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(again.status, 200, 'a freed slot is usable again');
});

// The peers service's endpoint. It polls this to mark the peer that
// delivered the last block, so it must answer before any block has ever been
// seen, and it must not hand out anything beyond the block itself.
test('GET /api/blocks/latest serves the neighbour', async () => {
  db.instance.prepare('DELETE FROM relay_observation').run();
  db.instance.prepare('DELETE FROM relay_race').run();

  const empty = await api('/api/blocks/latest');
  assert.equal(empty.status, 200);
  assert.equal(empty.body, null);

  const peer = db.getOrCreatePeer('1.2.3.4:8333');
  const race = db.instance
    .prepare(
      `INSERT INTO relay_race (block_hash, block_height, detected_at, pool_name, pool_tag, pool_source)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run('00beef', 967724, 1_700_000_000_000, 'Foundry USA', 'Foundry USA Pool', 'address');
  db.instance
    .prepare('INSERT INTO relay_observation (race_id, peer_id, eligible, first) VALUES (?, ?, 1, 1)')
    .run(race.lastInsertRowid, peer.id);

  const { status, body } = await api('/api/blocks/latest');
  assert.equal(status, 200);
  assert.equal(body.height, 967724);
  assert.equal(body.pool, 'Foundry USA');
  assert.equal(body.poolName, 'Foundry USA');
  assert.equal(body.poolSource, 'address');
  assert.deepEqual(body.firstPeers, ['1.2.3.4:8333']);
  // Addresses, not the owner's own labels for them.
  assert.equal('trustedLabel' in body, false);
  assert.equal(body.firstCount, null, 'older rows have no count');

  // Two peers fit the moment: nobody credited, and the page is told how many.
  db.instance.prepare('INSERT INTO relay_race (block_hash, block_height, detected_at, first_count) VALUES (?, ?, ?, ?)')
    .run('00cafe', 967725, 1_700_000_600_000, 2);
  const unclear = await api('/api/blocks/latest');
  assert.equal(unclear.body.height, 967725);
  assert.deepEqual(unclear.body.firstPeers, []);
  assert.equal(unclear.body.firstCount, 2);
});

// The block card's list of the blocks before the newest, and one of them.
test('GET /api/blocks/earlier and /api/blocks/detail', async () => {
  db.instance.prepare('DELETE FROM relay_observation').run();
  db.instance.prepare('DELETE FROM relay_race').run();
  const add = db.instance.prepare('INSERT INTO relay_race (block_hash, block_height, detected_at, pool_name) VALUES (?, ?, ?, ?)');
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const heights = async (q) => (await api(`/api/blocks/earlier${q}`)).body.map((r) => r.height);
  assert.deepEqual(await heights(''), [], 'a fresh install has none');
  add.run('00e1', 1, now - 9 * DAY, 'Luxor');
  add.run('00e2', 2, now - 3 * DAY, 'Luxor');
  const { lastInsertRowid } = add.run('00e3', 3, now - 1000, 'AntPool');
  assert.deepEqual(await heights(`?since=${now - DAY}`), [3]);
  // Never more than eight days, whatever is asked or left out.
  for (const q of ['', '?since=0', '?since=1', '?since=x']) assert.deepEqual(await heights(q), [3, 2], q);

  const one = await api(`/api/blocks/detail?id=${lastInsertRowid}`);
  assert.equal(one.status, 200);
  assert.equal(one.body.height, 3);
  assert.equal(one.body.pool, 'AntPool');
  assert.deepEqual(one.body.firstPeers, []);
  assert.equal((await api('/api/blocks/detail?id=999999')).status, 404);
  for (const q of ['', '?id=', '?id=x', '?id=1.5', '?id=-1']) assert.equal((await api(`/api/blocks/detail${q}`)).status, 400, q);
});

// The peers service decodes this reply into a struct of its own
// (peers/dashboard.go, "var got struct"): a field renamed here would vanish
// there without an error, and its tests only use copies written by hand. So
// every name that struct reads must be in the real reply.
test('GET /api/blocks/latest has every field the peers service reads', async () => {
  const go = fs.readFileSync(path.join(__dirname, '../../peers/dashboard.go'), 'utf8');
  const start = go.indexOf('var got struct {');
  assert.ok(start > 0, 'the struct is where it was');
  const struct = go.slice(start, go.indexOf('\n\t}\n', start));
  // A nested struct, by the tag on its closing line, taken out of the text so
  // that what is left is the top level.
  const names = (text) => {
    const out = [];
    for (const line of text.split('\n')) {
      const tag = /json:"([^",]+)/.exec(line);
      if (tag) { out.push(tag[1]); continue; }
      // "Blocks, Mempool, Asked, Full int": no tag, matched by name.
      const bare = /^\s*([A-Z][A-Za-z]*(?:, *[A-Z][A-Za-z]*)*)\s+\*?[a-z]/.exec(line);
      if (bare) for (const n of bare[1].split(',')) out.push(n.trim());
    }
    return out;
  };
  const fields = {};
  let rest = struct.slice('var got struct {'.length);
  const nested = /\n\t\t[A-Za-z0-9]+ +\*?(?:\[\])?struct \{([\s\S]*?)\n\t\t\} `json:"([^"]+)"`/g;
  for (const m of struct.matchAll(nested)) {
    fields[m[2]] = names(m[1].replace(/\n\t\t\t[A-Za-z]+ +\[\]struct \{[\s\S]*?\n\t\t\t\} `json:"[^"]+"`/g, (x) => `\n${x.split('\n').pop()}`));
    rest = rest.replace(m[0], `\n\t\tX x \`json:"${m[2]}"\``);
  }
  fields[''] = names(rest);
  const entries = /\n\t\t\t[A-Za-z]+ +\[\]struct \{([\s\S]*?)\n\t\t\t\} `json:"entries"`/.exec(struct);
  fields.entries = entries ? names(entries[1]) : [];
  assert.ok(fields[''].length > 10, `read ${fields[''].length} top-level names from the Go struct`);

  db.instance.prepare('DELETE FROM relay_observation').run();
  db.instance.prepare('DELETE FROM relay_race').run();
  const HASH = `0000000000000000000${'c'.repeat(45)}`;
  // A block with everything the reply can carry: a race of the own pool for
  // it, the template, the ping, how it was rebuilt.
  const peer = db.getOrCreatePeer('1.2.3.5:8333');
  const race = db.instance
    .prepare(`INSERT INTO relay_race (block_hash, block_height, detected_at, pool_name, pool_tag, pool_source,
                                      template_ms, template_tx, first_ping_ms, first_hb, recon, recon_missing_bytes)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(HASH, 967725, 1_700_000_600_000, 'Foundry USA', 'Foundry USA Pool', 'address', 40, 3000, 20, 1, 'asked', 1200);
  db.instance.prepare('INSERT INTO relay_observation (race_id, peer_id, eligible, first) VALUES (?, ?, 1, 1)')
    .run(race.lastInsertRowid, peer.id);
  const pool = db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at)
                                    VALUES ('Mine', 'own.example', 3333, 1, 0, 1)`).run();
  const sr = db.instance.prepare(`INSERT INTO stratum_race (prevhash, created_at) VALUES (?, ?)`).run(HASH, 1_700_000_599_900);
  db.instance.prepare(`INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank) VALUES (?, ?, 5, 1)`)
    .run(sr.lastInsertRowid, pool.lastInsertRowid);

  const { body } = await api('/api/blocks/latest');
  const keysOf = (o) => new Set(Object.keys(o || {}).map((k) => k.toLowerCase()));
  const top = keysOf(body);
  const missing = fields[''].filter((k) => !top.has(k.toLowerCase()));
  assert.deepEqual(missing, [], 'names the peers service reads that the reply does not have');
  // And inside the parts.
  const parts = { stratum: body.stratum, reconLast100: body.reconLast100, routeMedian: body.routeMedian,
    entries: body.stratum && body.stratum.entries[0] };
  for (const [part, value] of Object.entries(parts)) {
    assert.ok(value, `the test block has ${part}`);
    const have = keysOf(value);
    const gone = fields[part].filter((k) => !have.has(k.toLowerCase()));
    assert.deepEqual(gone, [], `${part}: names the peers service reads that the reply does not have`);
  }
  db.instance.exec('DELETE FROM stratum_observation; DELETE FROM stratum_race;');
  db.instance.prepare('DELETE FROM stratum_pool WHERE host = ?').run('own.example');
});

test('the rotation and stratum switches take only true or false', async () => {
  // Boolean("false") is true: a client sending the string switched the
  // feature ON while asking for off, and the reply said so as if asked.
  for (const route of ['/api/rotation/toggle', '/api/stratum/toggle']) {
    for (const enabled of ['false', 'true', 0, 1, null, undefined]) {
      const { status } = await api(route, { method: 'POST', body: JSON.stringify({ enabled }) });
      assert.equal(status, 400, `${route} with ${JSON.stringify(enabled)}`);
    }
    const off = await api(route, { method: 'POST', body: JSON.stringify({ enabled: false }) });
    assert.equal(off.status, 200);
    assert.equal(off.body.enabled, false);
  }
});

test('a body that is valid JSON but no object is a 400, not a 500', async () => {
  for (const raw of ['null', '5', '[]', '"x"']) {
    // eslint-disable-next-line no-await-in-loop
    const { status } = await api('/api/peers/keep', { method: 'POST', body: raw });
    assert.equal(status, 400, `${raw} must be refused as a bad body`);
  }
});

test('the lock wants a real true or false, not a string', async () => {
  // Boolean("false") is true: the string used to lock the peer.
  const { status, body } = await api('/api/peers/keep', {
    method: 'POST', body: JSON.stringify({ address: '198.51.100.250:8333', kept: 'false' }),
  });
  assert.equal(status, 400);
  assert.match(body.error, /true or false/);
});

test('deleting a pool that does not exist says so', async () => {
  const { status } = await api('/api/pools/987654', { method: 'DELETE' });
  assert.equal(status, 404);
});

// Found by an outside review: the button cut every address to its host and
// tried 8333/9333, so a peer this node had dialled on another port could not
// be added, or 8333 found a different node on the same IP.
test('Add as Manual keeps the port of a peer this node dialled, and only then', async () => {
  const net = require('net');
  const { mock } = require('node:test');
  const peerSync = require('../src/lib/peer-sync');
  const { versionMessage, MAGIC } = require('../src/lib/manual-peer');
  const node = net.createServer((socket) => {
    socket.once('data', () => socket.write(versionMessage(MAGIC.mainnet)));
    socket.on('error', () => {});
  });
  await new Promise((resolve) => node.listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${node.address().port}`;
  const added = [];
  const add = mock.method(peerSync, 'addTrustedPeer', async (addr) => { added.push(addr); return { ok: true }; });
  // Core says IPv4 and IPv6 go out directly: a direct test needs that answer (G1).
  const rpc = require('../src/lib/rpc');
  const netInfo = mock.method(rpc, 'getNetworkInfo', async () => ({ networks: [{ name: 'ipv4', limited: false, reachable: true, proxy: '' }, { name: 'ipv6', limited: false, reachable: true, proxy: '' }] }));
  try {
    const peer = db.getOrCreatePeer(address);
    db.instance
      .prepare('INSERT INTO peer_session (peer_id, direction, connection_type, started_at, ended_at) VALUES (?, ?, ?, ?, ?)')
      .run(peer.id, 'inbound', 'inbound', Date.now() - 60000, Date.now() - 30000);
    // Seen only as inbound: the port is its source port, so 8333/9333 are tried.
    let res = await api('/api/peers/add-manual', { method: 'POST', body: JSON.stringify({ address }) });
    assert.equal(res.status, 422);
    assert.deepEqual(added, []);
    db.instance
      .prepare('INSERT INTO peer_session (peer_id, direction, connection_type, started_at, ended_at) VALUES (?, ?, ?, ?, ?)')
      .run(peer.id, 'outbound', 'outbound-full-relay', Date.now() - 20000, Date.now() - 10000);
    res = await api('/api/peers/add-manual', { method: 'POST', body: JSON.stringify({ address }) });
    assert.equal(res.status, 200);
    assert.deepEqual(added, [address]);
  } finally {
    add.mock.restore();
    netInfo.mock.restore();
    node.close();
    db.instance.prepare('DELETE FROM rotation_log').run();
  }
});

test('GET /api/storage answers from a cache for a minute, and a reset clears it', async (t) => {
  let scans = 0;
  t.mock.method(db, 'storageBreakdown', () => { scans += 1; return { tables: [], scans }; });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await api('/api/storage');
  await api('/api/storage');
  assert.equal(scans, 1, 'the second look within a minute reads nothing');
  t.mock.timers.tick(60 * 1000);
  await api('/api/storage');
  assert.equal(scans, 2, 'a minute later it reads again');
  await api('/api/reset', { method: 'POST', body: JSON.stringify({ scope: 'pools' }) });
  await api('/api/storage');
  assert.equal(scans, 3, 'after a reset it reads again at once');
  t.mock.timers.setTime(Date.now() - 60 * 60 * 1000);
  await api('/api/storage');
  assert.equal(scans, 4, 'and after the clock stepped back, instead of waiting for it to catch up');
});

// 15.11.2026: a body over 1 MB cut the connection with no answer at all.
test('a request body over 1 MB gets a 413 answer, not a dropped connection', async () => {
  const http = require('http');
  const { port } = new URL(baseUrl);
  const status = await new Promise((resolve, reject) => {
    let answered = false;
    const req = http.request({ host: '127.0.0.1', port, path: '/api/peers/probe', method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' } }, (res) => {
      answered = true;
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ code: res.statusCode, body }));
      res.on('error', () => resolve({ code: res.statusCode, body }));
    });
    // Once the server has answered and closed, the rest of the upload fails: expected.
    req.on('error', (err) => setTimeout(() => { if (!answered) reject(err); }, 1000));
    const chunk = Buffer.alloc(64 * 1024, 'a');
    let sent = 0;
    const pump = () => {
      while (sent < 2 * 1024 * 1024 && !answered) {
        sent += chunk.length;
        if (!req.write(chunk)) return req.once('drain', pump);
      }
      req.end();
    };
    pump();
  });
  assert.equal(status.code, 413);
  assert.match(status.body, /too large/);
});

// Review G9: the same Accept-Encoding cases as the peers service
// (peers/testdata/accept-encoding.json), so the two never disagree.
test('gzip is offered by the same rule as the peers service', () => {
  const { acceptsGzip } = require('../src/dashboard-server');
  const cases = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '../../peers/testdata/accept-encoding.json'), 'utf8'));
  for (const [header, want] of cases) assert.equal(acceptsGzip(header), want, header);
});
