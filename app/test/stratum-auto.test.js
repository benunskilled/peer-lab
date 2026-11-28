'use strict';

// "Find your fastest pool" (lib/stratum-auto.js): the test run over the
// public list, moved on block by block, and the dashboard locking the pools
// while it is on.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-auto-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';
process.env.PEERS_HEALTH_URL = 'off';

const db = require('../src/lib/db');
const auto = require('../src/lib/stratum-auto');
const toggle = require('../src/lib/stratum-race-toggle');
const list = require('../src/data/stratum-pools.json').pools;
const { server } = require('../src/dashboard-server');

const MIN = 60_000;
let baseUrl;
test.before(async () => {
  require('dns').promises.lookup = async () => ({ address: '192.0.2.1', family: 4 });
  db.open();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(pathname, body) {
  const res = await fetch(`${baseUrl}${pathname}`, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function reset() {
  for (const t of ['stratum_observation', 'stratum_race', 'stratum_pool', 'stratum_auto_pool']) db.instance.prepare(`DELETE FROM ${t}`).run();
  auto.stop();
}

function addPool(label, host, port, isDefault = 0) {
  return Number(db.instance
    .prepare('INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES (?, ?, ?, 1, ?, 0)')
    .run(label, host, port, isDefault).lastInsertRowid);
}

let raceNo = 0;
// One block: `ms(poolId)` gives each racing pool's time, null for a miss,
// undefined for no row at all (not connected).
function block(at, ms) {
  raceNo += 1;
  const id = Number(db.instance.prepare('INSERT INTO stratum_race (prevhash, created_at) VALUES (?, ?)').run(`h${raceNo}`, at).lastInsertRowid);
  for (const { id: poolId } of db.instance.prepare('SELECT id FROM stratum_pool WHERE chosen = 1 AND enabled = 1').all()) {
    const v = ms(poolId);
    if (v === undefined) continue;
    db.instance.prepare('INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank) VALUES (?, ?, ?, NULL)').run(id, poolId, v);
  }
}

const racing = () => db.instance.prepare('SELECT id, host, label FROM stratum_pool WHERE chosen = 1 AND enabled = 1 ORDER BY id').all();
const rows = (status) => db.instance.prepare('SELECT * FROM stratum_auto_pool WHERE status = ? ORDER BY pos').all(status);

test('start: the local pool stays, the rest of the choice goes, ten listed pools go on trial', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr-pool_ckpool_1', 3333);
  addPool('Mine', 'pool.example.org', 3333);
  addPool(list[0].name, list[0].host, list[0].port, 1);
  auto.start(0, () => 0.5);
  const r = racing();
  assert.equal(r.length, 11);
  assert.ok(r.some((p) => p.id === own));
  assert.ok(!r.some((p) => p.host === 'pool.example.org'), 'a hand-added public pool is out for the run');
  assert.equal(rows('probe').length, auto.PROBES);
  assert.equal(rows('queued').length, list.length - auto.PROBES);
  const s = auto.status(0);
  assert.equal(s.state, 'running');
  assert.equal(s.total, list.length);
  assert.equal(s.own, null, 'no yardstick before its first job in the run');
  // Every row kept: the numbers stay for later.
  assert.equal(db.instance.prepare(`SELECT chosen FROM stratum_pool WHERE host = 'pool.example.org'`).get().chosen, 0);
});

test('a probe that sends nothing still gets its 20 blocks, then goes, and the next takes its place', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  const dead = rows('probe')[0].pool_id;
  for (let i = 1; i <= 19; i += 1) {
    block(i * 10 * MIN, (id) => (id === dead ? undefined : id === own ? 100 : 200));
    auto.step(i * 10 * MIN + 1);
  }
  assert.equal(db.instance.prepare('SELECT status FROM stratum_auto_pool WHERE pool_id = ?').get(dead).status, 'probe', 'no one goes early');
  block(200 * MIN, (id) => (id === dead ? undefined : id === own ? 100 : 200));
  assert.equal(auto.step(201 * MIN), true);
  const gone = db.instance.prepare('SELECT * FROM stratum_auto_pool WHERE pool_id = ?').get(dead);
  assert.equal(gone.status, 'done');
  assert.equal(gone.blocks, 20);
  assert.equal(gone.misses, 20);
  assert.equal(rows('probe').length, auto.PROBES, 'its place is filled');
  assert.ok(!racing().some((p) => p.id === dead));
});

test('after 20 blocks the first probes fill the five; a clearly faster one replaces the slowest', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  const first = rows('probe').map((p) => p.pool_id);
  // Each probe a little slower than the one before: 0, 10, 20 ... ms.
  const speed = new Map(first.map((id, i) => [id, i * 10]));
  for (let i = 1; i <= 20; i += 1) {
    block(i * 10 * MIN, (id) => (id === own ? 50 : speed.get(id) ?? 500));
    auto.step(i * 10 * MIN + 1);
  }
  const tops = rows('top').map((t) => t.pool_id).sort((a, b) => a - b);
  assert.equal(tops.length, auto.TOP);
  // The ten all finished on the same block: the first five in the list took the places.
  assert.equal(rows('probe').length, auto.PROBES);
  const fresh = rows('probe')[0].pool_id;
  const slowestTop = Math.max(...tops.map((id) => speed.get(id)));
  // The new probe is 100 ms faster than the slowest of the five.
  for (let i = 21; i <= 41; i += 1) {
    block(i * 10 * MIN, (id) => (id === own ? 50 : id === fresh ? slowestTop - 100 : speed.get(id) ?? 400));
    auto.step(i * 10 * MIN + 1);
  }
  const now = rows('top').map((t) => t.pool_id);
  assert.ok(now.includes(fresh), 'promoted');
  const out = first.find((id) => speed.get(id) === slowestTop);
  assert.ok(!now.includes(out), 'the slowest of the five made room');
  assert.equal(db.instance.prepare('SELECT status FROM stratum_auto_pool WHERE pool_id = ?').get(out).status, 'done');
});

test('every pool is measured on its own 20 blocks only; a tie does not take a place', () => {
  reset();
  addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  let i = 0;
  const run = (n, ms) => {
    for (let k = 0; k < n; k += 1) {
      i += 1;
      block(i * 10 * MIN, ms);
      auto.step(i * 10 * MIN + 1);
    }
  };
  run(20, () => 100);
  const tops = rows('top');
  assert.equal(tops.length, 5);
  assert.ok(tops.every((t) => t.blocks === 20));
  const tied = rows('done').map((d) => d.pool_id);
  assert.equal(tied.length, 5, 'the other five tied with the five and went after 20');
  // The five race on; their numbers stay those of their 20 test blocks.
  run(25, () => 300);
  for (const t of rows('top')) {
    assert.equal(t.blocks, 20);
    assert.equal(Math.round(t.score_ms), 100);
  }
});

test('the run ends when every listed pool is tested: local pool and the five keep racing', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  let i = 0;
  // The five that fill the top first are fast; every later pool sends nothing
  // and goes after five blocks.
  const fast = new Set(rows('probe').slice(0, 5).map((p) => p.pool_id));
  while (auto.readState().state === 'running' && i < 2000) {
    i += 1;
    block(i * 10 * MIN, (id) => (id === own ? 100 : fast.has(id) ? 50 : i <= 20 ? 300 : undefined));
    auto.step(i * 10 * MIN + 1);
  }
  const s = auto.status(i * 10 * MIN + 2);
  assert.equal(s.state, 'done');
  assert.equal(s.queued, 0);
  assert.equal(s.tested, list.length);
  assert.deepEqual(racing().map((p) => p.id).sort((a, b) => a - b), [own, ...fast].sort((a, b) => a - b));
  assert.equal(s.fastest.length, 5);
  assert.ok(s.fastest.every((p) => p.vsOwnMs < 0));
  assert.equal(s.rank, 6, 'five faster than yours');
  assert.ok(s.silent > 100, 'pools that never sent work are counted');
  assert.equal(s.remainingMs, 0);
});

test('pools already tested before the run count as tested, and the best five start on top', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  const seven = list.slice(0, 7).map((p, i) => addPool(p.name, p.host, p.port, 1) && { id: null, i, p });
  const ids = racing().filter((r) => r.id !== own).map((r) => r.id);
  for (let k = 1; k <= 20; k += 1) block(-k * 10 * MIN, (id) => (id === own ? 100 : ids.indexOf(id) * 20));
  auto.start(0, () => 0.5);
  assert.equal(rows('top').length, 5);
  assert.deepEqual(rows('top').map((t) => t.pool_id).sort((a, b) => a - b), ids.slice(0, 5));
  assert.equal(rows('done').length, 2, 'the other two are tested already and out');
  assert.equal(rows('queued').length + rows('probe').length, list.length - seven.length);
  const s = auto.status(1);
  assert.ok(s.remainingMs < auto.preview().estimateMs + 1);
});

test('without a local pool the run still finds the fastest, by their average', () => {
  reset();
  auto.start(0, () => 0.5);
  const first = rows('probe').map((p) => p.pool_id);
  const speed = new Map(first.map((id, i) => [id, i * 30]));
  for (let i = 1; i <= 20; i += 1) {
    block(i * 10 * MIN, (id) => speed.get(id) ?? 500);
    auto.step(i * 10 * MIN + 1);
  }
  const s = auto.status(201 * MIN);
  assert.equal(s.own, null);
  assert.equal(s.rank, null);
  assert.deepEqual(s.fastest.map((p) => p.id), first.slice(0, 5), 'the five fastest, fastest first');
  assert.ok(s.fastest.every((p) => p.vsOwnMs == null && p.scoreMs != null));
});

test('review: one pool in two spellings, a paused local pool, and a missing row', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  db.instance.prepare('UPDATE stratum_pool SET enabled = 0 WHERE id = ?').run(own);
  const e = list[3];
  const a = addPool(e.name, e.host, e.port, 1);
  const b = addPool(e.name, e.host.toUpperCase(), e.port, 1);
  for (let k = 1; k <= 20; k += 1) block(-k * 10 * MIN, (id) => (id === a ? 10 : id === b ? 20 : undefined));
  assert.doesNotThrow(() => auto.start(0, () => 0.5));
  assert.equal(rows('top').length, 1, 'the better spelling is on top, once');
  assert.equal(db.instance.prepare('SELECT enabled FROM stratum_pool WHERE id = ?').get(own).enabled, 1, 'a local pool races through');
  // The own pool sends nothing in the run: no "#1 of ..." without a yardstick.
  const probe = rows('probe')[0].pool_id;
  for (let i = 1; i <= 5; i += 1) block(i * 10 * MIN, (id) => (id === own ? undefined : id === probe ? (i === 3 ? undefined : 100) : 200));
  const st = auto.status(60 * MIN);
  assert.equal(st.own, null);
  assert.equal(st.rank, null);
  const p = st.pools.find((x) => x.id === probe);
  assert.equal(p.misses, 1, 'the block with no row is a miss for the sieve');
  assert.equal(Math.round(p.scoreMs), 100, 'but not an 8 s time in the average');
});

test('the estimate: every listed pool for 20 blocks, ten at a time', () => {
  reset();
  const p = auto.preview();
  assert.equal(p.total, list.length);
  assert.equal(p.estimateMs, Math.round((list.length * auto.SCREEN_BLOCKS / auto.PROBES) * auto.BLOCK_MS));
});

test('a run of solo or shared pools tests only those', async () => {
  reset();
  const shared = list.find((p) => p.kind === 'shared');
  addPool(shared.name, shared.host, shared.port, 1);
  const solo = list.filter((p) => p.kind === 'solo').length;
  const pv = auto.preview();
  assert.equal(pv.kinds.solo.total, solo);
  assert.equal(pv.kinds.shared.total + pv.kinds.solo.total, list.length);
  assert.equal(pv.kinds.solo.estimateMs, Math.round(solo * auto.SCREEN_BLOCKS / auto.PROBES * auto.BLOCK_MS));
  auto.start(0, () => 0.5, 'solo');
  const all = db.instance.prepare('SELECT host, port FROM stratum_auto_pool').all();
  assert.equal(all.length, solo);
  const kindOf = (h, p) => list.find((x) => x.host === h && x.port === p).kind;
  assert.ok(all.every((r) => kindOf(r.host, r.port) === 'solo'));
  assert.ok(!racing().some((r) => r.host === shared.host), 'a shared pool is out of a solo run');
  const s = auto.status(1);
  assert.equal(s.kind, 'solo');
  assert.equal(s.total, solo);
  assert.throws(() => auto.start(0, Math.random, 'pps'));
  auto.stop();
  toggle.setEnabled(true);
  assert.equal((await api('/api/pools/auto', { on: true, kind: 'pps' })).status, 400);
  assert.equal((await api('/api/pools/auto', { on: true, kind: 'shared' })).body.state, 'running');
  assert.equal(auto.status().total, list.length - solo);
  auto.stop();
  toggle.setEnabled(false);
});

test('the queue goes round the world', () => {
  const order = auto.queueOrder(list.slice(), () => 0.3).slice(0, 6).map((p) => auto.continentOf(p.country));
  assert.equal(new Set(order).size, 6);
});

test('while it is on, the pools cannot be changed; off keeps the pools racing', async () => {
  reset();
  toggle.setEnabled(false);
  assert.equal((await api('/api/pools/auto', { on: true })).status, 409, 'the race has to be on');
  toggle.setEnabled(true);
  addPool('GoBrrr', 'gobrrr', 3333);
  assert.equal((await api('/api/pools/auto', { on: true })).body.state, 'running');
  assert.equal((await api('/api/pools/auto', { on: true })).status, 409);
  const p = list[100];
  assert.equal((await api('/api/pools/catalog', { host: p.host, port: p.port, enabled: true })).status, 409);
  assert.equal((await api('/api/pools', { label: 'x', host: 'pool.example.net', port: 3333 })).status, 409);
  const one = racing()[0].id;
  const del = await fetch(`${baseUrl}/api/pools/${one}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' } });
  assert.equal(del.status, 409);
  assert.equal((await api('/api/reset', { scope: 'pools' })).status, 409);
  const st = await api('/api/pools/auto');
  assert.equal(st.body.state, 'running');
  assert.equal(st.body.pools.filter((x) => x.status === 'probe').length, 10);
  const before = racing().length;
  assert.equal((await api('/api/pools/auto', { on: false })).body.state, 'off');
  assert.equal(racing().length, before);
  assert.equal((await api('/api/pools/catalog', { host: p.host, port: p.port, enabled: true })).status, 200);
  toggle.setEnabled(false);
});
