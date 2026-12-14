'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-route-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

// A stand-in for Core's RPC, started before rpc.js reads the config.
let reply = () => ({ status: 200, body: '{"result":{},"error":null,"id":1}' });
const core = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const { status, body } = reply();
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body);
  });
});

const db = require('../src/lib/db');
const blocks = require('../src/lib/queries/blocks');
const relay = require('../src/relay-profiler');
const prevhash = require('../src/lib/prevhash');

let rpc;
test.before(async () => {
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  process.env.BITCOIN_RPC_HOST = '127.0.0.1';
  process.env.BITCOIN_RPC_PORT = String(core.address().port);
  delete require.cache[require.resolve('../src/lib/config')];
  delete require.cache[require.resolve('../src/lib/rpc')];
  rpc = require('../src/lib/rpc');
  db.open();
});
test.after(() => { rpc.agent.destroy(); core.close(); });

test.beforeEach(() => {
  for (const t of ['stratum_observation', 'stratum_race', 'stratum_pool', 'relay_observation', 'relay_race']) {
    db.instance.prepare(`DELETE FROM ${t}`).run();
  }
});

// ---- the delivering peer's ping -------------------------------------------

test('the ping is the last one Core measured to the nearest credited peer', () => {
  const at = 1_700_000_000_000;
  const peers = [
    { addr: '1.1.1.1:8333', last_block: at / 1000, minping: 0.040, pingtime: 0.090 },
    { addr: '2.2.2.2:8333', last_block: at / 1000, minping: 0.025, pingtime: 0.030 },
    { addr: '3.3.3.3:8333', last_block: at / 1000 - 600, minping: 0.001 }, // not credited
  ];
  assert.equal(relay.firstPeerPingMs(peers, at), 30, 'its last ping, not the lowest ever');
  assert.equal(relay.firstPeerPingMs([{ addr: '4.4.4.4:8333', last_block: at / 1000, minping: 0.020 }], at), 20, 'the lowest when there is no last one');
});

test('no credited peer, no ping - rather than someone else\'s', () => {
  const at = 1_700_000_000_000;
  assert.equal(relay.firstPeerPingMs([{ addr: 'x:1', last_block: at / 1000 - 600, minping: 0.01 }], at), null);
});

test('recording a block keeps the delivering peer\'s ping with it', () => {
  const at = 1_700_000_000_000;
  const id = relay.recordRace({
    blockHash: 'ab'.repeat(32),
    detectedAtMs: at,
    peers: [{ addr: '1.1.1.1:8333', last_block: at / 1000, minping: 0.098 }],
  });
  const row = db.instance.prepare('SELECT first_ping_ms AS p FROM relay_race WHERE id = ?').get(id);
  assert.equal(row.p, 98);
});

// ---- was the delivering peer high-bandwidth before the block? -------------

function sessionWithHb(addr, hbTo) {
  const peer = db.getOrCreatePeer(addr);
  db.instance.prepare('DELETE FROM peer_session WHERE peer_id = ?').run(peer.id);
  db.instance
    .prepare(`INSERT INTO peer_session (peer_id, core_peer_id, direction, connection_type, network, subver, started_at, hb_to)
              VALUES (?, 1, 'outbound', 'outbound-full-relay', 'ipv4', '/Satoshi:32.1.0/', 0, ?)`)
    .run(peer.id, hbTo);
}

test('the last poll says whether the deliverer was high-bandwidth, not the snapshot after the block', () => {
  const at = 1_700_000_000_000;
  sessionWithHb('4.4.4.4:8333', 0);
  // Core has already made it high-bandwidth by the time of this snapshot.
  const id = relay.recordRace({
    blockHash: 'cd'.repeat(32),
    detectedAtMs: at,
    peers: [{ addr: '4.4.4.4:8333', last_block: at / 1000, minping: 0.02, bip152_hb_to: true }],
  });
  assert.equal(db.instance.prepare('SELECT first_hb AS h FROM relay_race WHERE id = ?').get(id).h, 0);
  sessionWithHb('4.4.4.4:8333', 1);
  assert.equal(relay.firstPeerWasHb([{ addr: '4.4.4.4:8333', last_block: at / 1000 }], at), 1);
});

test('no stored session, no answer - rather than a guess', () => {
  const at = 1_700_000_000_000;
  assert.equal(relay.firstPeerWasHb([{ addr: '9.9.9.9:8333', last_block: at / 1000 }], at), null);
});

test('the hop into Core counts pings as BIP152 does', () => {
  assert.equal(blocks.hopPings(1, 'mempool'), 0.5);
  assert.equal(blocks.hopPings(1, 'asked'), 1.5);
  assert.equal(blocks.hopPings(0, 'mempool'), 1.5);
  assert.equal(blocks.hopPings(0, 'asked'), 2.5);
  assert.equal(blocks.hopPings(null, null), 1);
  assert.equal(blocks.hopPings(null, 'asked'), 2);
});

// ---- timing a reply without keeping it ------------------------------------

test('a large reply is timed to its last byte and not kept', async () => {
  const big = '{"result":{"transactions":["' + 'a'.repeat(3_000_000) + '"]},"error":null,"id":1}';
  reply = () => ({ status: 200, body: big });
  const got = await rpc.timeCall('getblocktemplate', [{ rules: ['segwit'] }]);
  assert.equal(got.bytes, Buffer.byteLength(big));
  assert.ok(Number.isFinite(got.ms) && got.ms > 0, `a time was taken: ${got.ms}`);
  assert.equal(Object.keys(got).sort().join(','), 'bytes,ms');
});

// An error is a short reply, and it must not pass for a very fast template.
test('an RPC error is an error, not a fast answer', async () => {
  reply = () => ({ status: 500, body: '{"result":null,"error":{"code":-10,"message":"Bitcoin is downloading blocks..."},"id":1}' });
  await assert.rejects(rpc.timeCall('getblocktemplate', []), /downloading blocks/);
});

// ---- the typical block ----------------------------------------------------

let n = 0;
function seedBlock({ core, ping, tx = null, own }) {
  n += 1;
  const hash = n.toString(16).padStart(64, '0');
  const created = 1_700_000_000_000 + n * 600_000;
  db.instance
    .prepare(`INSERT INTO relay_race (block_hash, detected_at, template_tx, first_ping_ms) VALUES (?, ?, ?, ?)`)
    .run(hash, created + core, tx, ping);
  const pools = db.instance.prepare('SELECT id, is_default FROM stratum_pool').all();
  const race = db.instance
    .prepare('INSERT INTO stratum_race (prevhash, created_at) VALUES (?, ?)')
    .run(prevhash.encodings(hash)[3], created); // word order reversed, as seen on a real node
  for (const p of pools) {
    db.instance
      .prepare('INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank) VALUES (?, ?, ?, ?)')
      .run(race.lastInsertRowid, p.id, p.is_default ? 0 : own, p.is_default ? 1 : 2);
  }
}

test('the typical route is the median of every stop, each counted from its own first job', () => {
  db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES ('Public', 'a', 1, 1, 1, 0)`).run();
  db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES ('GoBrrr', 'gobrrr-pool_ckpool_1', 3333, 1, 0, 0)`).run();
  seedBlock({ core: 100, ping: 40, tx: 2000, own: 300 });
  seedBlock({ core: 200, ping: 60, tx: 3000, own: 400 });
  seedBlock({ core: 300, ping: 80, tx: 4000, own: 500 });

  const m = blocks.routeMedian();
  assert.equal(m.blocks, 3);
  assert.deepEqual(m.core, { ms: 200, n: 3 });
  assert.deepEqual(m.peer, { ms: 140, n: 3 });     // 60, 140, 220
  assert.equal(m.template, undefined, 'no Template stop since 12.12.2026');
  assert.deepEqual(m.tx, { ms: 3000, n: 3 }, 'the size from every block');
  assert.deepEqual(m.own, { ms: 400, n: 3 });
  assert.equal(m.ownLabel, 'GoBrrr');
});

// Review R-1212-05 #11: the typical stretch is the median of each block's
// duration, not the difference of the two stops' medians.
test('the typical stretch from Core to the job is the median duration, not a gap between medians', () => {
  db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES ('Public', 'a', 1, 1, 1, 0)`).run();
  db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES ('GoBrrr', 'gobrrr-pool_ckpool_1', 3333, 1, 0, 0)`).run();
  seedBlock({ core: 0, ping: null, own: 500 });
  seedBlock({ core: 100, ping: null, own: 110 });
  seedBlock({ core: 200, ping: null, own: 210 });
  const m = blocks.routeMedian();
  assert.equal(m.own.ms - m.core.ms, 110, 'the medians are 100 and 210');
  assert.deepEqual(m.gaps.own, { ms: 10, n: 3 }, 'but the job came 10 ms after Core on a typical block');
});

// Blocks without a template read still count for the stops they have.
test('a block without its template still counts for its other stops', () => {
  db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES ('Public', 'a', 1, 1, 1, 0)`).run();
  db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES ('GoBrrr', 'gobrrr-pool_ckpool_1', 3333, 1, 0, 0)`).run();
  seedBlock({ core: 100, ping: null, tx: null, own: 300 });
  seedBlock({ core: 200, ping: 50, tx: 3000, own: 400 });

  const m = blocks.routeMedian();
  assert.equal(m.core.n, 2);
  assert.equal(m.tx.n, 1);
  assert.equal(m.peer.n, 1);
});

// Found by an outside review: with two own pools the route took the fastest
// of them per block, and showed the median of those under one pool's name.
test('with two own pools the route shows one pool and only its own times', () => {
  db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES ('Own A', 'gobrrr-pool_ckpool_1', 3333, 1, 0, 0)`).run();
  db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES ('Own B', 'bassin_ckpool_1', 3333, 1, 0, 0)`).run();
  const ids = Object.fromEntries(db.instance.prepare('SELECT label, id FROM stratum_pool').all().map((r) => [r.label, r.id]));
  const times = [{ 'Own A': 100, 'Own B': 200 }, { 'Own A': 1000, 'Own B': 900 }, { 'Own A': 1100 }];
  for (const t of times) {
    n += 1;
    const hash = n.toString(16).padStart(64, '0');
    const created = 1_700_000_000_000 + n * 600_000;
    db.instance.prepare(`INSERT INTO relay_race (block_hash, detected_at) VALUES (?, ?)`).run(hash, created + 50);
    const race = db.instance.prepare('INSERT INTO stratum_race (prevhash, created_at) VALUES (?, ?)').run(hash, created);
    Object.entries(t).sort((x, y) => x[1] - y[1]).forEach(([label, ms], i) => {
      db.instance
        .prepare('INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank) VALUES (?, ?, ?, ?)')
        .run(race.lastInsertRowid, ids[label], ms, i + 1);
    });
  }

  const m = blocks.routeMedian();
  assert.equal(m.ownLabel, 'Own A'); // measured in all three blocks
  assert.deepEqual(m.own, { ms: 1000, n: 3 }); // 100, 1000, 1100 - none of Own B's
});

// Review 12.12.2026: a pool removed since, or one on another machine, is no
// stop on this node's route.
test('the route leaves out own pools removed since and pools on other machines', () => {
  const add = db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, chosen, created_at) VALUES (?, ?, ?, 1, 0, ?, 0)`);
  add.run('GoBrrr', 'gobrrr-pool_ckpool_1', 3333, 0); // unticked since
  add.run('VPS pool', 'pool.example.com', 3333, 1); // somebody else's node
  add.run('Bassin', 'bassin_ckpool_1', 3333, 1);
  const ids = Object.fromEntries(db.instance.prepare('SELECT label, id FROM stratum_pool').all().map((r) => [r.label, r.id]));
  // Two blocks, GoBrrr and the VPS pool in both: either would be the most measured.
  for (const times of [[['VPS pool', 0], ['GoBrrr', 50], ['Bassin', 100]], [['VPS pool', 0], ['GoBrrr', 60]]]) {
    n += 1;
    const hash = n.toString(16).padStart(64, '0');
    const created = 1_700_000_000_000 + n * 600_000;
    db.instance.prepare(`INSERT INTO relay_race (block_hash, detected_at) VALUES (?, ?)`).run(hash, created + 50);
    const race = db.instance.prepare('INSERT INTO stratum_race (prevhash, created_at) VALUES (?, ?)').run(hash, created);
    times.forEach(([label, ms], i) => db.instance
      .prepare('INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank) VALUES (?, ?, ?, ?)')
      .run(race.lastInsertRowid, ids[label], ms, i + 1));
    if (times.length === 3) {
      const e = Object.fromEntries(blocks.stratumForBlock(hash).entries.map((x) => [x.label, x]));
      assert.deepEqual([e['GoBrrr'].chosen, e['VPS pool'].local, e['Bassin'].local], [false, false, true]);
    }
  }
  const m = blocks.routeMedian();
  assert.equal(m.ownLabel, 'Bassin');
  assert.deepEqual(m.own, { ms: 100, n: 1 });
});

test('no race recorded at all, no typical route', () => {
  db.instance.prepare(`INSERT INTO relay_race (block_hash, detected_at) VALUES (?, ?)`).run('cd'.repeat(32), 1);
  assert.equal(blocks.routeMedian(), null);
});

// ---- who has ever delivered ------------------------------------------------

test('the addresses that ever delivered first, and only those', () => {
  const at = 1_700_000_000_000;
  relay.recordRace({
    blockHash: 'e1'.repeat(32), detectedAtMs: at,
    peers: [
      { addr: '1.1.1.1:8333', last_block: at / 1000, minping: 0.02 },
      { addr: '2.2.2.2:8333', last_block: at / 1000 - 900, minping: 0.02 },
    ],
  });
  relay.recordRace({
    blockHash: 'e2'.repeat(32), detectedAtMs: at + 600_000,
    peers: [
      { addr: '2.2.2.2:8333', last_block: (at + 600_000) / 1000, minping: 0.02 },
      { addr: '3.3.3.3:8333', last_block: at / 1000, minping: 0.02 },
    ],
  });
  for (const addr of ['1.1.1.1:8333', '2.2.2.2:8333', '3.3.3.3:8333']) openSession(addr);
  assert.deepEqual(blocks.deliveredEver(), ['1.1.1.1:8333', '2.2.2.2:8333']);
});

function openSession(addr, endedAt = null) {
  const peer = db.getOrCreatePeer(addr);
  db.instance
    .prepare(`INSERT INTO peer_session (peer_id, direction, connection_type, started_at, ended_at) VALUES (?, 'inbound', 'inbound', 1, ?)`)
    .run(peer.id, endedAt);
}

test('only deliverers that are connected now - the list must not grow with the history', () => {
  // The peer list tints rows of its current peers, and the peers service
  // reads at most 64 KB. Every address that ever delivered - an inbound peer
  // comes back on a new port each time - grew without end and would one day
  // have cost the whole block card. A peer that is gone has no row there to tint.
  const at = 1_700_100_000_000;
  relay.recordRace({
    blockHash: 'e3'.repeat(32), detectedAtMs: at,
    peers: [{ addr: '4.4.4.4:51234', last_block: at / 1000, minping: 0.02 }],
  });
  openSession('4.4.4.4:51234', at + 1000);
  assert.ok(!blocks.deliveredEver().includes('4.4.4.4:51234'));
});

test('one peer\'s block stamp is not credited for the next block as well', () => {
  // Outside review, 26.11.2026: two blocks 1.3 s apart, the second not from
  // that peer, and its unchanged last_block won both.
  const at = 1_700_000_100_000;
  const peer = { addr: '5.5.5.5:8333', last_block: at / 1000, minping: 0.02 };
  const first = relay.recordRace({ blockHash: 'e1'.repeat(32), detectedAtMs: at, peers: [peer] });
  const second = relay.recordRace({ blockHash: 'e2'.repeat(32), detectedAtMs: at + 1300, peers: [peer] });
  const firsts = (id) => db.instance.prepare('SELECT SUM(first) AS n FROM relay_observation WHERE race_id = ?').get(id).n;
  assert.equal(firsts(first), 1);
  assert.equal(firsts(second), 0);
});
