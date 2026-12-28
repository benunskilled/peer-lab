'use strict';

// "Find your fastest pool" (lib/stratum-auto.js): every listed pool tested
// the same 10 blocks, timed after Core's announcement, and the dashboard
// locking the pools while it is on.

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

async function api(pathname, body, method = 'POST') {
  const res = await fetch(`${baseUrl}${pathname}`, body === undefined ? {} : {
    method, headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function reset() {
  for (const t of ['stratum_observation', 'stratum_race', 'relay_race', 'stratum_pool', 'stratum_auto_pool']) db.instance.prepare(`DELETE FROM ${t}`).run();
  auto.stop();
  db.instance.prepare(`DELETE FROM meta WHERE key = 'stratum_listening'`).run();
  // Core announced a block lately: a run can start.
  db.instance.prepare(`INSERT INTO relay_race (block_hash, detected_at) VALUES ('warm', ?)`).run(Date.now());
}

function addPool(label, host, port, isDefault = 0, enabled = 1) {
  return Number(db.instance
    .prepare('INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES (?, ?, ?, ?, ?, 0)')
    .run(label, host, port, enabled, isDefault).lastInsertRowid);
}

// Other public pools, not on the list, so that a race before the run is as
// full as one of its groups.
const company = (n) => Array.from({ length: n }, (_, i) => addPool(`Other ${i}`, `other${i}.example.org`, 3333));

let raceNo = 0;
// One block at `at`: `ms(poolId)` gives each racing pool's time behind the
// first, null for a miss, undefined for no row at all (not connected). Core
// announced it `coreLead` ms before the first job, or never (coreLead null).
function block(at, ms, coreLead = 100) {
  raceNo += 1;
  const hash = `h${raceNo}`;
  const id = Number(db.instance.prepare('INSERT INTO stratum_race (prevhash, created_at) VALUES (?, ?)').run(hash, at).lastInsertRowid);
  if (coreLead != null) db.instance.prepare('INSERT INTO relay_race (block_hash, detected_at) VALUES (?, ?)').run(hash, at - coreLead);
  for (const { id: poolId } of db.instance.prepare('SELECT id FROM stratum_pool WHERE chosen = 1 AND enabled = 1').all()) {
    const v = ms(poolId);
    if (v === undefined) continue;
    db.instance.prepare('INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank) VALUES (?, ?, ?, NULL)').run(id, poolId, v);
  }
}

const racing = () => db.instance.prepare('SELECT id, host, label FROM stratum_pool WHERE chosen = 1 AND enabled = 1 ORDER BY id').all();
const rows = (status) => db.instance.prepare('SELECT * FROM stratum_auto_pool WHERE status = ? ORDER BY pos').all(status);
const statusOf = (poolId) => db.instance.prepare('SELECT status FROM stratum_auto_pool WHERE pool_id = ?').get(poolId)?.status;

// Blocks every ten minutes from block `from`, stepping after each.
function blocks(from, n, ms, coreLead = 100) {
  for (let i = from; i < from + n; i += 1) {
    block(i * 10 * MIN, ms, coreLead);
    auto.step(i * 10 * MIN + 1);
  }
  return from + n;
}

test('start: the local pool stays (a paused one too), the rest of the choice goes, fifteen go on trial', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr-pool_ckpool_1', 3333, 0, 0);
  addPool('Mine', 'pool.example.org', 3333);
  addPool(list[0].name, list[0].host, list[0].port, 1);
  auto.start(0, () => 0.5);
  const r = racing();
  assert.equal(r.length, 1 + auto.PROBES);
  assert.ok(r.some((p) => p.id === own), 'the paused local pool races through');
  assert.ok(!r.some((p) => p.host === 'pool.example.org'), 'a hand-added public pool is out for the run');
  assert.equal(db.instance.prepare(`SELECT chosen FROM stratum_pool WHERE host = 'pool.example.org'`).get().chosen, 0, 'kept for its numbers');
  assert.equal(rows('probe').length, auto.PROBES);
  assert.equal(rows('queued').length, list.length - auto.PROBES);
  const s = auto.status();
  assert.equal(s.state, 'running');
  assert.equal(s.total, list.length);
  assert.equal(s.own, null, 'no yardstick before its first job in the run');
  assert.equal(s.rank, null);
});

test('every pool gets exactly its 10 blocks, a silent one too, and then the next takes its place', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  const first = rows('probe').map((p) => p.pool_id);
  const dead = first[0];
  let i = blocks(1, auto.SCREEN_BLOCKS - 1, (id) => (id === dead ? undefined : id === own ? 100 : 200));
  assert.ok(first.every((id) => statusOf(id) === 'probe'), 'no one goes early');
  i = blocks(i, 1, (id) => (id === dead ? undefined : id === own ? 100 : 200));
  for (const id of first) {
    const r = db.instance.prepare('SELECT * FROM stratum_auto_pool WHERE pool_id = ?').get(id);
    assert.equal(r.status, 'done');
    assert.equal(r.blocks, auto.SCREEN_BLOCKS, 'no one longer either');
  }
  const gone = db.instance.prepare('SELECT * FROM stratum_auto_pool WHERE pool_id = ?').get(dead);
  assert.equal(gone.misses, auto.SCREEN_BLOCKS);
  assert.equal(gone.reports, 0);
  assert.equal(rows('probe').length, auto.PROBES, 'the next fifteen');
  assert.ok(!racing().some((p) => first.includes(p.id)));
});

test('timed after Core: comparable across groups; a block Core never announced does not count', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  const a = rows('probe')[0].pool_id;
  // First group: the race's first job comes 100 ms after Core; pool a is
  // 30 ms behind the first, the own pool 80 ms.
  let i = blocks(1, 3, (id) => (id === own ? 80 : id === a ? 30 : 0), null);
  assert.equal(auto.status().pools.find((p) => p.id === a).blocks, 0, 'blocks Core did not announce are no chances');
  i = blocks(i, 5, (id) => (id === own ? 80 : id === a ? 30 : 0));
  // The card's head and bar: the pools on trial, and their blocks so far.
  const mid = auto.status();
  assert.equal(mid.onTrial, rows('probe').length);
  assert.equal(mid.tested, 0);
  assert.equal(mid.blocksTotal, mid.total * auto.SCREEN_BLOCKS + auto.FINAL_BLOCKS, 'and the final');
  assert.equal(mid.blocksDone, mid.pools.filter((p) => p.status === 'probe').reduce((n, p) => n + p.blocks, 0));
  assert.ok(mid.blocksDone > 0, 'the bar grows before a pool is done');
  assert.equal(mid.runBlocks, 5, 'the local pool: every block of the run Core announced (the first 3 were not)');
  // Wins in a run: on how many of its own test blocks a pool was first.
  const trialA = mid.pools.find((p) => p.id === a);
  const other = mid.pools.find((p) => p.status === 'probe' && p.id !== a);
  assert.equal(trialA.firsts, 0, '30 ms behind the first every time');
  assert.equal(other.firsts, other.blocks, 'first (with the others at 0 ms) on each of its blocks');
  assert.equal(mid.ownFirsts, 0);
  i = blocks(i, auto.SCREEN_BLOCKS - 5, (id) => (id === own ? 80 : id === a ? 30 : 0));
  const done = db.instance.prepare('SELECT * FROM stratum_auto_pool WHERE pool_id = ?').get(a);
  assert.equal(done.blocks, auto.SCREEN_BLOCKS);
  assert.equal(Math.round(done.score_ms), 130, '100 ms after Core plus 30');
  assert.equal(Math.round(done.vs_own_ms), -50);
  // A later group whose first job comes 400 ms after Core: a pool 0 ms behind
  // that first is still slower than a, as it is after Core.
  const b = rows('probe')[0].pool_id;
  blocks(i, auto.SCREEN_BLOCKS, (id) => (id === own ? 80 : 0), 400);
  const later = db.instance.prepare('SELECT * FROM stratum_auto_pool WHERE pool_id = ?').get(b);
  assert.equal(Math.round(later.score_ms), 400);
  assert.ok(later.score_ms > done.score_ms);
});

test('the run ends when every listed pool had its 10: only the local pool races, "Use the top 5" adds the five fastest', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  const fast = new Set(rows('probe').slice(0, 5).map((p) => p.pool_id));
  let i = 1;
  while (auto.readState().state === 'running' && i < 1000) {
    block(i * 10 * MIN, (id) => (id === own ? 100 : fast.has(id) ? 10 : i <= 20 ? 300 : undefined));
    auto.step(i * 10 * MIN + 1);
    i += 1;
  }
  const s = auto.status();
  assert.equal(s.state, 'done');
  assert.equal(s.queued, 0);
  assert.equal(s.tested, list.length);
  assert.deepEqual(racing().map((p) => p.id), [own], 'only the local pool after the end');
  assert.equal(s.fastest.length, 5);
  const fastNames = db.instance.prepare(`SELECT label FROM stratum_pool WHERE id IN (${[...fast].join(',')})`).all().map((r) => r.label);
  assert.deepEqual(new Set(s.fastest.map((p) => p.name)), new Set(fastNames));
  assert.ok(s.fastest.every((p) => p.vsOwnMs < 0));
  assert.equal(s.rank, 6, 'five faster than yours');
  assert.ok(s.silent > 100, 'pools that never sent work are counted');
  assert.equal(s.remainingMs, 0);
  auto.stop({ use: true });
  assert.equal(auto.readState().state, 'off');
  assert.deepEqual(racing().map((p) => p.id).sort((x, y) => x - y), [own, ...fast].sort((x, y) => x - y));
});

test('"Without empty" (11.12.2026): the five fastest without an empty job first, and the button takes those', async () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  const fast = new Set(rows('probe').slice(0, 5).map((p) => p.pool_id));
  // Two of the fast five send a coinbase-only job first on every block - as
  // they go: the flag is saved with a pool's ten blocks (review R-1212-05 #8).
  const empty = [...fast].slice(0, 2);
  let i = 1;
  while (auto.readState().state === 'running' && i < 1000) {
    block(i * 10 * MIN, (id) => (id === own ? 100 : fast.has(id) ? 10 : i <= 20 ? 300 : undefined));
    db.instance.prepare(`UPDATE stratum_observation SET with_txs = CASE WHEN pool_id IN (${empty.join(',')}) THEN 0 ELSE 1 END WHERE with_txs IS NULL`).run();
    auto.step(i * 10 * MIN + 1);
    i += 1;
  }
  const s = auto.status();
  assert.equal(s.state, 'done');
  assert.equal(s.fastest.length, 5);
  assert.equal(s.fastest.filter((p) => p.emptyFirst).length, 2);
  assert.equal(s.fastestNoEmpty.length, 5, 'the next ones move up');
  assert.ok(s.fastestNoEmpty.every((p) => !p.emptyFirst));
  const key = (p) => `${p.host}:${p.port}`;
  const shown = s.fastestNoEmpty.map(key);
  assert.deepEqual(shown.slice(0, 3).sort(), s.fastest.filter((p) => !p.emptyFirst).map(key).sort(), 'the three fast ones stay on top');
  const r = await api('/api/pools/auto', { on: false, use: true, run: s.startedAt, noEmpty: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.added, 5);
  const now = db.instance.prepare('SELECT host, port FROM stratum_pool WHERE chosen = 1 AND enabled = 1 AND id != ?').all(own).map(key);
  assert.deepEqual(now.sort(), shown.slice().sort(), 'exactly the five shown race');
});

test('pools racing before the run with 10 blocks count as tested; a paused one and a second spelling do not', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  const a = addPool(list[1].name, list[1].host, list[1].port, 1);
  const twin = addPool(list[1].name, list[1].host.toUpperCase(), list[1].port, 1);
  const paused = addPool(list[2].name, list[2].host, list[2].port, 1, 0);
  const others = company(8);
  for (let k = 20; k >= 1; k -= 1) block(-k * 10 * MIN, (id) => (id === own ? 100 : id === a ? 10 : id === twin ? 20 : others.includes(id) ? 50 : undefined));
  db.instance.prepare('INSERT INTO stratum_observation (race_id, pool_id, latency_ms) SELECT id, ?, 5 FROM stratum_race').run(paused);
  assert.doesNotThrow(() => auto.start(0, () => 0.5));
  const done = rows('done');
  assert.equal(done.length, 1);
  assert.equal(done[0].pool_id, a);
  assert.equal(Math.round(done[0].vs_own_ms), -90);
  assert.ok(rows('queued').concat(rows('probe')).some((r) => r.host === list[2].host), 'the paused one is tested in the run');

  // A pool paused for some of its last 10 blocks is tested in the run, not
  // judged on the pause (review).
  reset();
  const own2 = addPool('GoBrrr', 'gobrrr', 3333);
  const b = addPool(list[1].name, list[1].host, list[1].port, 1);
  const others2 = company(10);
  for (let k = 20; k >= 1; k -= 1) block(-k * 10 * MIN, (id) => (id === own2 ? 100 : id === b && k > 5 ? 10 : others2.includes(id) ? 50 : undefined));
  auto.start(0, () => 0.5);
  assert.equal(rows('done').length, 0);
  assert.ok(rows('queued').concat(rows('probe')).some((r) => r.host === list[1].host));
});

test('a pool that raced alone or among a few before the run is tested in it (review 22.12.2026)', () => {
  for (const [others, taken] of [[0, 0], [3, 0], [9, 1]]) {
    reset();
    const own = addPool('GoBrrr', 'gobrrr', 3333);
    const a = addPool(list[1].name, list[1].host, list[1].port, 1);
    const more = company(others);
    for (let k = 12; k >= 1; k -= 1) block(-k * 10 * MIN, (id) => (id === own ? 900 : id === a ? 0 : more.includes(id) ? 50 : undefined));
    auto.start(0, () => 0.5);
    assert.equal(rows('done').length, taken, `${others} others`);
    assert.equal(rows('queued').concat(rows('probe')).some((r) => r.host === list[1].host), !taken);
  }
});

test('a run of solo or shared pools tests only those; many local pools leave fewer places', async () => {
  reset();
  const shared = list.find((p) => p.kind === 'shared');
  addPool(shared.name, shared.host, shared.port, 1);
  const solo = list.filter((p) => p.kind === 'solo').length;
  const pv = auto.preview();
  assert.equal(pv.kinds.solo.total, solo);
  assert.equal(pv.kinds.shared.total + pv.kinds.solo.total, list.length);
  const final = auto.FINAL_BLOCKS * auto.BLOCK_MS + auto.GRACE_MS;
  assert.equal(pv.kinds.solo.estimateMs, Math.ceil(solo / auto.PROBES) * auto.SCREEN_BLOCKS * auto.BLOCK_MS + final);
  auto.start(0, () => 0.5, 'solo');
  const all = db.instance.prepare('SELECT host, port FROM stratum_auto_pool').all();
  assert.equal(all.length, solo);
  const kindOf = (h, p) => list.find((x) => x.host === h && x.port === p).kind;
  assert.ok(all.every((r) => kindOf(r.host, r.port) === 'solo'));
  assert.ok(!racing().some((r) => r.host === shared.host), 'a shared pool is out of a solo run');
  assert.equal(auto.status().kind, 'solo');
  assert.throws(() => auto.start(0, Math.random, 'pps'));
  auto.stop();
  // Review R-1212-05 #4: the shared pools in groups of even size - never one
  // left to race alone at the end, first on every block against nobody.
  const nShared = pv.kinds.shared.total;
  auto.start(0, () => 0.5, 'shared');
  const group = db.instance.prepare(`SELECT COUNT(*) AS n FROM stratum_auto_pool WHERE status = 'probe'`).get().n;
  assert.equal(group, Math.ceil(nShared / Math.ceil(nShared / auto.PROBES)));
  auto.step(1000);
  assert.equal(db.instance.prepare(`SELECT COUNT(*) AS n FROM stratum_auto_pool WHERE status = 'probe'`).get().n, group, 'not topped up while the group runs');
  assert.ok(nShared % group === 0 || nShared % group >= group - Math.ceil(nShared / auto.PROBES), 'the last group about as big as the rest');
  auto.stop();
  // Seven local pools: thirteen places, twenty connections in all.
  for (let k = 0; k < 7; k += 1) addPool(`L${k}`, `local${k}`, 3333);
  auto.start(0, () => 0.5);
  assert.equal(racing().length, 20);
  auto.stop();
  for (let k = 7; k < 20; k += 1) addPool(`L${k}`, `local${k}`, 3333);
  toggle.setEnabled(true);
  assert.equal((await api('/api/pools/auto', { on: true })).status, 409, 'no place left');
  assert.equal((await api('/api/pools/auto', { on: true, kind: 'pps' })).status, 400);
  toggle.setEnabled(false);
});

test('review: no Core announcements, ranking behind the first job, "Use the top 5" within twenty', async () => {
  reset();
  // Core's last announcement long ago (none at all may start, 11.12.2026).
  db.instance.prepare('DELETE FROM relay_race').run();
  db.instance.prepare(`INSERT INTO relay_race (block_hash, detected_at) VALUES ('old', ?)`).run(Date.now() - auto.CORE_RECENT_MS - 60_000);
  addPool('GoBrrr', 'gobrrr', 3333);
  assert.throws(() => auto.start(Date.now(), () => 0.5), /Core has not announced/);
  toggle.setEnabled(true);
  assert.equal((await api('/api/pools/auto', { on: true })).status, 409);
  toggle.setEnabled(false);

  // A finished run: own pool 100 ms behind the first job over the run; four
  // tested pools. Behind the first decides (02.12.2026), the most firsts on
  // a tie - not after Core, nor "vs yours" on a pool's own blocks.
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  for (let k = 1; k <= 17; k += 1) addPool(`L${k}`, `local${k}`, 3333);
  db.instance.prepare(`INSERT INTO meta (key, value) VALUES ('stratum_auto', ?)`).run(JSON.stringify({ state: 'done', startedAt: 0, finishedAt: 1, ownId: own, ownMs: 300, ownFirstMs: 100, kind: 'all', places: 2 }));
  const ins = db.instance.prepare(`INSERT INTO stratum_auto_pool (host, port, status, pos, blocks, misses, reports, score_ms, vs_own_ms, first_ms, firsts) VALUES (?, ?, ?, 0, 20, 0, 20, ?, ?, ?, ?)`);
  ins.run(list[0].host, list[0].port, 'done', 100, -900, 130, 0);
  ins.run(list[1].host, list[1].port, 'done', 50, 10, 40, 2);
  ins.run(list[2].host, list[2].port, 'done', 400, 10, 0, 6);
  ins.run(list[3].host, list[3].port, 'done', 500, 10, 0, 9);
  const s = auto.status();
  // "vs yours" on the blocks both raced, as saved (03.12.2026): one well
  // ahead, three about even - the order of the ranking stays behind the first.
  assert.equal(s.rank, 2, 'one ahead of yours on the blocks both raced');
  assert.equal(s.faster, 1);
  assert.equal(s.slower, 0);
  assert.equal(s.even, 3);
  assert.deepEqual(s.ranking.map((p) => p.name), [list[3].name, list[2].name, list[1].name, list[0].name]);
  // The page's top: just what the button takes - two beside eighteen local pools (R-1012-03).
  assert.deepEqual(s.fastest.map((p) => p.name), [list[3].name, list[2].name]);
  // The winner's server for the copy line in the card.
  assert.deepEqual([s.fastest[0].host, s.fastest[0].port], [list[3].host, list[3].port]);
  assert.equal(s.ranking.length, 4, 'the whole ranking');
  assert.equal(auto.stop({ use: true }), 2, 'two of the five fit beside eighteen local pools');
  assert.equal(racing().length, 20);
  assert.ok(racing().some((r) => r.host === list[3].host) && racing().some((r) => r.host === list[2].host));
});

test('R-2911-01: "vs yours" block by block; few answers are listed, not among the fastest', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  const [y, x] = rows('probe').map((p) => p.pool_id);
  // Blocks 1-5 the local pool is there, 6-10 it is reconnecting (no row).
  // y is 40 ms ahead of it whenever both are there; x answers only once,
  // on a block the local pool missed, and is silent on the rest.
  let n = 0;
  blocks(1, auto.SCREEN_BLOCKS, (id) => {
    if (id === own) { n += 1; return n <= 5 ? 100 : undefined; }
    if (id === y) return n <= 5 ? 60 : 50;
    if (id === x) return n === 8 ? 0 : null;
    return 500;
  });
  const ry = db.instance.prepare('SELECT * FROM stratum_auto_pool WHERE pool_id = ?').get(y);
  assert.equal(ry.paired, 5, 'only the blocks both had');
  assert.equal(Math.round(ry.vs_own_ms), -40);
  const s = auto.status();
  const px = s.ranking.find((p) => p.name === db.instance.prepare('SELECT label FROM stratum_pool WHERE id = ?').get(x).label);
  assert.ok(px.fewReports);
  assert.equal(px.vsOwnMs, null, 'no block where both sent a job: nothing to compare (R-0712-06)');
  assert.ok(!s.fastest.some((p) => p.name === px.name));
  assert.equal(s.ranking[s.ranking.length - 1].fewReports, true, 'listed last');
  auto.stop();
});

test('R-0712-06: silent while connected counts like a dropped connection - in the answers, not as 8 s in the time', () => {
  reset();
  auto.start(0, () => 0.5);
  const [silent, dropped, steady] = rows('probe').map((p) => p.pool_id);
  // On one block of ten, `silent` stays connected and sends nothing (a miss
  // row), `dropped` is reconnecting (no row); otherwise both are 100 ms
  // behind. `steady` is 300 ms behind on every block.
  let n = 0;
  blocks(1, auto.SCREEN_BLOCKS, (id) => {
    if (id === silent) { n += 1; return n === 4 ? null : 100; }
    if (id === dropped) return n === 4 ? undefined : 100;
    if (id === steady) return 300;
    return 500;
  });
  const row = (id) => db.instance.prepare('SELECT * FROM stratum_auto_pool WHERE pool_id = ?').get(id);
  for (const id of [silent, dropped]) {
    assert.equal(row(id).misses, 1);
    assert.equal(row(id).reports, 9);
    assert.equal(Math.round(row(id).first_ms), 100, 'the time is over the nine blocks it answered');
  }
  assert.equal(Math.round(row(steady).first_ms), 300);
  const names = auto.status().fastest.map((p) => p.name);
  const label = (id) => db.instance.prepare('SELECT label FROM stratum_pool WHERE id = ?').get(id).label;
  assert.ok(names.indexOf(label(silent)) < names.indexOf(label(steady)), 'one silent block does not put it behind a slower pool');
  auto.stop();
});

test('review R-1212-05 #7: a block no pool raced is not overtaken by later ones', () => {
  reset();
  auto.start(0, () => 0.5);
  const probe = rows('probe')[0].pool_id;
  auto.markListening(0, true);
  const t0 = auto.GRACE_MS + 1000;
  // Eleven blocks five minutes apart; the probe misses blocks 1 and 2, and
  // nobody raced block 9 (Core announced it all the same).
  for (let i = 1; i <= 11; i += 1) {
    const at = t0 + i * 5 * MIN;
    if (i === 9) db.instance.prepare('INSERT INTO relay_race (block_hash, detected_at) VALUES (?, ?)').run(`gap${i}`, at);
    else block(at, (id) => (id === probe && i <= 2 ? null : 50));
  }
  auto.markListening(t0 + 11 * 5 * MIN + 1);
  // Block 9 is not 15 minutes old yet: taken now, blocks 10 and 11 would make
  // its ten - 8 answered. It waits.
  auto.step(t0 + 11 * 5 * MIN + 1000);
  assert.equal(statusOf(probe), 'probe', 'not scored while block 9 may still count');
  auto.step(t0 + 9 * 5 * MIN + auto.UNRACED_AFTER_MS + 1000);
  const r = db.instance.prepare('SELECT blocks, reports FROM stratum_auto_pool WHERE pool_id = ?').get(probe);
  assert.deepEqual([statusOf(probe), r.blocks, r.reports], ['done', 10, 7], 'its first ten blocks: 7 answered');
  auto.stop();
});

test('review R-1212-05 #8: "empty" is decided on the ten test blocks, not a warm-up job', () => {
  reset();
  auto.start(0, () => 0.5);
  const probe = rows('probe')[0].pool_id;
  const mark = (tx) => db.instance.prepare('UPDATE stratum_observation SET with_txs = ? WHERE pool_id = ? AND with_txs IS NULL').run(tx, probe);
  // A job in the warm-up, before its test blocks begin: coinbase-only.
  block(60_000, () => 10);
  mark(0);
  // Its ten test blocks: five empty, five full - a tie, so not "empty".
  for (let i = 1; i <= 10; i += 1) {
    block(auto.GRACE_MS + i * 10 * MIN, () => 10);
    mark(i <= 5 ? 0 : 1);
  }
  auto.step(auto.GRACE_MS + 10 * 10 * MIN + 1);
  assert.equal(statusOf(probe), 'done');
  assert.equal(db.instance.prepare('SELECT empty_first FROM stratum_auto_pool WHERE pool_id = ?').get(probe).empty_first, 0);
  auto.stop();
});

test('R-2911-01: a run whose pools all went quiet still moves on Core\'s blocks', () => {
  reset();
  auto.start(0, () => 0.5);
  const first = rows('probe').map((p) => p.pool_id);
  // Core announces a block every ten minutes, no pool sends anything: no race.
  for (let i = 1; i <= 11; i += 1) {
    db.instance.prepare('INSERT INTO relay_race (block_hash, detected_at) VALUES (?, ?)').run(`q${i}`, i * 10 * MIN);
  }
  auto.step(30 * 10 * MIN);
  assert.ok(first.every((id) => statusOf(id) === 'probe'), 'not while the worker was not listening');
  // The worker listens from just before block 1 to block 6, is down for
  // block 7, and listens again from just before 8 to the end: 10 count.
  auto.markListening(10 * MIN - 4 * MIN, true);
  auto.markListening(6 * 10 * MIN + 1);
  auto.markListening(8 * 10 * MIN - 4 * MIN, true);
  auto.markListening(11 * 10 * MIN + 1);
  // Block 10 is 15 minutes old, 11 not yet: 9 count without block 7 - were
  // the gap counted, this would make 10.
  auto.step(10 * 10 * MIN + auto.UNRACED_AFTER_MS);
  assert.ok(first.every((id) => statusOf(id) === 'probe'), 'block 7 was no one\'s, and 11 is not 15 minutes old yet');
  // 6 before the gap and 4 after it by block 11: without block 7, that is 10.
  auto.step(11 * 10 * MIN + auto.UNRACED_AFTER_MS);
  assert.ok(first.every((id) => statusOf(id) === 'done'), 'block 7 was no one\'s, 11 makes the 10th');
  assert.equal(db.instance.prepare('SELECT blocks FROM stratum_auto_pool WHERE pool_id = ?').get(first[0]).blocks, 10);
  for (const id of first) {
    const r = db.instance.prepare('SELECT * FROM stratum_auto_pool WHERE pool_id = ?').get(id);
    assert.equal(r.status, 'done');
    assert.equal(r.misses, 10);
  }
  auto.stop();
});

test('R-2911-01: in a run only the local pools and those on trial race; a stale "Use the top 5" ends nothing', async () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  const left = addPool(list[0].name, `${list[0].host}.old`, list[0].port, 1);
  assert.ok(racing().some((r) => r.id === left));
  auto.step(1);
  assert.ok(!racing().some((r) => r.id === left), 'what an earlier test build left ticked goes out');
  assert.ok(racing().some((r) => r.id === own));
  assert.equal(racing().length, 1 + auto.PROBES);
  toggle.setEnabled(true);
  assert.equal((await api('/api/pools/auto', { on: false, use: true })).status, 409);
  assert.equal(auto.readState().state, 'running');
  toggle.setEnabled(false);
  auto.stop();
});

test('R-2911-01: a run left by the test build with five on top ends when the database opens', () => {
  reset();
  addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  db.instance.prepare(`UPDATE stratum_auto_pool SET status = 'top' WHERE status = 'probe' AND pos <= 5`).run();
  const before = racing().length;
  db.endOldRun(); // what opening the database does
  assert.equal(auto.readState().state, 'off');
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM stratum_auto_pool').get().n, 0);
  assert.equal(racing().length, before, 'the pools it had racing stay, as the owner\'s choice');
  // And one whose "vs yours" came before it was block by block.
  auto.start(0, () => 0.5);
  db.instance.prepare(`UPDATE stratum_auto_pool SET status = 'done', blocks = 20, reports = 20, score_ms = 100, vs_own_ms = -5, paired = NULL WHERE pos = 1`).run();
  db.endOldRun();
  assert.equal(auto.readState().state, 'off');
});

test('R-2911-01: two pools added at once cannot both take the last place', async () => {
  reset();
  for (let k = 0; k < 19; k += 1) addPool(`L${k}`, `local${k}`, 3333);
  const [a, b] = await Promise.all([
    api('/api/pools', { label: 'a', host: 'a.example.net', port: 3333 }),
    api('/api/pools', { label: 'b', host: 'b.example.net', port: 3333 }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(racing().length, 20);
});

test('"Reset peer data" is refused while a run is on: it holds Core\'s block times', async () => {
  reset();
  addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(Date.now(), () => 0.5);
  assert.equal((await api('/api/reset', { scope: 'peers' })).status, 409);
  auto.stop();
});

test('the estimate: every listed pool for 10 blocks, fifteen at a time', () => {
  reset();
  const p = auto.preview();
  assert.equal(p.total, list.length);
  // In groups: the last one needs its full 10 (R-2911-01).
  assert.equal(p.estimateMs, Math.ceil(list.length / auto.PROBES) * auto.SCREEN_BLOCKS * auto.BLOCK_MS + auto.FINAL_BLOCKS * auto.BLOCK_MS + auto.GRACE_MS);
  assert.equal(auto.estimateMs(0, [5, 12], 15), 12 * auto.BLOCK_MS);
});

test('the queue goes round the world', () => {
  const order = auto.queueOrder(list.slice(), () => 0.3).slice(0, 6).map((p) => auto.continentOf(p.country));
  assert.equal(new Set(order).size, 6);
});

test('local: container names, .local, private and local IPv6 - not public IPv6 or names that start with 10.', () => {
  for (const h of ['gobrrr-pool_ckpool_1', 'umbrel.local', 'miner.local.', '10.21.0.5', '192.168.1.2', '172.20.0.3', '::1', '0:0:0:0:0:0:0:1', '::ffff:192.168.1.5', 'fd00::1', '[fe80::1]']) assert.ok(auto.isLocalHost(h), h);
  for (const h of ['2001:db8::1', 'fec0::1', '::', '10.example.org', 'solo.ckpool.org', '8.8.8.8', '172.32.0.1']) assert.ok(!auto.isLocalHost(h), h);
});

test('while it is on, the pools cannot be changed; switching the race off ends it', async () => {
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
  assert.equal((await api(`/api/pools/${one}`, {}, 'DELETE')).status, 409);
  assert.equal((await api(`/api/pools/${one}`, { enabled: false }, 'PATCH')).status, 409);
  assert.equal((await api('/api/reset', { scope: 'pools' })).status, 409);
  const st = await api('/api/pools/auto');
  assert.equal(st.body.pools.filter((x) => x.status === 'probe').length, auto.PROBES);
  assert.equal((await api('/api/stratum/toggle', { enabled: false })).status, 200);
  assert.equal(auto.readState().state, 'off', 'off ends the run');
  assert.equal((await api('/api/pools/catalog', { host: p.host, port: p.port, enabled: true })).status, 200);
  toggle.setEnabled(false);
});

test('a pool that alone answered a block was first against nobody (review 28.12.2026)', () => {
  reset();
  auto.start(0, () => 0.5);
  const [lone, other] = rows('probe').map((r) => r.pool_id);
  // Eight blocks only `lone` answers, then two where `other` is 300 ms faster.
  let i = blocks(1, 8, (id) => (id === lone ? 0 : null));
  i = blocks(i, 2, (id) => (id === lone ? 300 : id === other ? 0 : null));
  const row = db.instance.prepare('SELECT reports, first_ms, firsts FROM stratum_auto_pool WHERE pool_id = ?').get(lone);
  assert.deepEqual(row, { reports: 10, first_ms: 300, firsts: 0 });
});

// 02.12.2026: on a real run the top five were five pools tested on the same
// ten blocks while the local pool was slow (full templates), and a pool that
// sent the first job on all ten of its blocks came 60th, tested while it was
// fast. Behind the first job of the same block puts it first - and a run
// finished before that is ranked anew from the blocks it kept.
test('ranked behind the first job of each block: a slow local pool no longer flatters a group', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  const a = addPool(list[0].name, list[0].host, list[0].port);
  const b = addPool(list[1].name, list[1].host, list[1].port);
  const c = addPool(list[2].name, list[2].host, list[2].port);
  const start = 100 * MIN;
  // Pool a: 10 blocks with c first, the local pool 700 ms behind it, a 200.
  for (let i = 1; i <= 10; i += 1) block(start + i * 10 * MIN, (id) => (id === own ? 700 : id === a ? 200 : id === c ? 0 : undefined), 600);
  // Pool b: 10 blocks later, the local pool fast (50), b first on every one.
  for (let i = 11; i <= 20; i += 1) block(start + i * 10 * MIN, (id) => (id === own ? 50 : id === b ? 0 : undefined));
  const after = start + 21 * 10 * MIN;
  db.instance.prepare(`INSERT INTO meta (key, value) VALUES ('stratum_auto', ?)`)
    .run(JSON.stringify({ state: 'done', startedAt: start, finishedAt: after, ownId: own, ownMs: 300, kind: 'all', places: 15 }));
  // As the old yardstick saved them: a 500 ms ahead of yours, b 50 behind.
  const ins = db.instance.prepare(`INSERT INTO stratum_auto_pool (host, port, pool_id, status, pos, joined_at, ended_at, blocks, misses, reports, score_ms, vs_own_ms, paired)
    VALUES (?, ?, ?, 'done', 0, ?, ?, 10, 0, 10, ?, ?, 10)`);
  ins.run(list[0].host, list[0].port, a, start, start + 11 * 10 * MIN, -400, -500);
  ins.run(list[1].host, list[1].port, b, start + 10 * 10 * MIN, after, 100, -50);
  // One that never sent a job: worked out once too, not on every look (review).
  const d = addPool(list[3].name, list[3].host, list[3].port, 0, 0);
  db.instance.prepare(`INSERT INTO stratum_auto_pool (host, port, pool_id, status, pos, joined_at, ended_at, blocks, misses, reports)
    VALUES (?, ?, ?, 'done', 0, ?, ?, 10, 10, 0)`).run(list[3].host, list[3].port, d, start, after);
  const s = auto.status();
  assert.deepEqual(s.ranking.map((p) => p.name), [list[1].name, list[0].name, list[3].name]);
  assert.deepEqual(db.instance.prepare('SELECT first_ms, firsts FROM stratum_auto_pool WHERE pool_id = ?').get(d), { first_ms: null, firsts: 0 });
  const [pb, pa] = s.ranking;
  assert.equal(pb.firstMs, 0);
  assert.equal(pb.firsts, 10);
  assert.equal(pa.firstMs, 200);
  assert.equal(pa.firsts, 0);
  // Yours over the whole run: (10 x 700 + 10 x 50) / 20 = 375 behind the first.
  assert.equal(s.own.firstMs, 375);
  // "vs yours" on the blocks both raced, as saved: a really was 500 ms ahead
  // of yours on its blocks, b 50 (03.12.2026).
  assert.equal(pb.vsOwnMs, -50);
  assert.equal(pa.vsOwnMs, -500);
  assert.equal(s.rank, 3);
  // Worked out once and kept.
  assert.equal(db.instance.prepare('SELECT first_ms FROM stratum_auto_pool WHERE pool_id = ?').get(b).first_ms, 0);
  assert.equal(auto.readState().ownFirstMs, 375);
});

test('a look at the run does not wait for another process\'s write (R-0312-02)', () => {
  // Another process holds the database's one writer slot; reading the status
  // must not need it when there is nothing to fill in.
  const Database = require('better-sqlite3');
  const other = new Database(process.env.SQLITE_PATH);
  const was = db.instance.pragma('busy_timeout', { simple: true });
  db.instance.pragma('busy_timeout = 50');
  other.exec('BEGIN IMMEDIATE');
  try {
    assert.doesNotThrow(() => auto.status());
  } finally {
    other.exec('ROLLBACK');
    other.close();
    db.instance.pragma(`busy_timeout = ${was}`);
  }
});

test('the final: the fastest fifteen race again on the same blocks, and that decides their order', () => {
  // Every group's first is 0 ms behind - all tied after the groups, though
  // they never raced each other (03.12.2026).
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  let i = 1;
  while (auto.readState().state === 'running' && !auto.readState().finalAt && i < 1000) {
    block(i * 10 * MIN, (id) => (id === own ? 100 : 0));
    auto.step(i * 10 * MIN + 1);
    i += 1;
  }
  const s0 = auto.status();
  assert.equal(s0.state, 'running', 'the groups are done, the final runs');
  assert.equal(s0.final.pools, auto.FINAL_POOLS);
  const finalists = racing().filter((p) => p.id !== own).map((p) => p.id);
  assert.equal(finalists.length, auto.FINAL_POOLS, 'only the finalists and the local pool race');
  // In the final the last of them is first every time, the rest 25 ms behind.
  const star = finalists[finalists.length - 1];
  // And one that answers the final's first block first, then drops away:
  // too few answers, never among the fastest (review).
  const ghost = finalists[0];
  // And one silent while connected on the final's first block only: not sent
  // to the end and back while the final runs (R-0712-06, review).
  const blip = finalists[1];
  const label = (id) => db.instance.prepare('SELECT label FROM stratum_pool WHERE id = ?').get(id).label;
  const few = (id) => auto.status().ranking.find((p) => p.name === label(id)).fewReports;
  const at0 = i;
  let finalBlock = 0;
  while (auto.readState().state === 'running' && i < at0 + 50) {
    const at = i * 10 * MIN;
    if (at > auto.readState().finalAt + auto.GRACE_MS) finalBlock += 1;
    block(at, (id) => (id === own ? 100 : id === star ? 0 : id === ghost ? (finalBlock <= 1 ? 0 : undefined)
      : id === blip ? (finalBlock === 1 ? null : 25) : 25));
    auto.step(i * 10 * MIN + 1);
    if (finalBlock >= 1 && finalBlock < auto.FINAL_BLOCKS) {
      assert.equal(few(blip), false, `one silent block of ${finalBlock}: still in the running`);
      assert.equal(few(ghost), finalBlock - 1 > auto.FINAL_BLOCKS - auto.MIN_REPORTS, `ghost after final block ${finalBlock}`);
    }
    i += 1;
  }
  const s = auto.status();
  assert.equal(s.state, 'done');
  const starName = db.instance.prepare('SELECT label FROM stratum_pool WHERE id = ?').get(star).label;
  assert.equal(s.fastest[0].name, starName);
  assert.equal(s.fastest[0].finalBlocks, auto.FINAL_BLOCKS);
  assert.equal(s.fastest[0].finalFirsts, auto.FINAL_BLOCKS);
  assert.equal(Math.round(s.fastest[1].finalMs), 25);
  const ghostName = db.instance.prepare('SELECT label FROM stratum_pool WHERE id = ?').get(ghost).label;
  assert.ok(!s.fastest.some((p) => p.name === ghostName), 'gone for nine of ten blocks: not among the five');
  assert.deepEqual(racing().map((p) => p.id), [own], 'only the local pool after the final');
  // "Use the top 5" takes the final's five.
  auto.stop({ use: true });
  assert.ok(racing().some((p) => p.id === star));
});

test('the final holds five without an empty job first, so "Without empty" is measured on its blocks too (11.12.2026)', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  // Nine pools in ten send an empty job first and are fastest; the rest come 50+ ms later.
  const isEmpty = (id) => id !== own && id % 10 !== 0;
  const mark = () => db.instance.prepare(`UPDATE stratum_observation SET with_txs = CASE WHEN pool_id = ? OR pool_id % 10 = 0 THEN 1 ELSE 0 END WHERE with_txs IS NULL`).run(own);
  let i = 1;
  while (auto.readState().state === 'running' && i < 1000) {
    block(i * 10 * MIN, (id) => (id === own ? 100 : isEmpty(id) ? 0 : 50 + (id % 40)));
    mark();
    auto.step(i * 10 * MIN + 1);
    if (auto.readState().finalAt && i < 1000) {
      const finalists = racing().filter((p) => p.id !== own);
      if (finalists.length === auto.FINAL_POOLS) {
        assert.equal(finalists.filter((p) => !isEmpty(p.id)).length, auto.FINAL_CLEAN, 'five without empty in the final');
      }
    }
    i += 1;
  }
  const s = auto.status();
  assert.equal(s.state, 'done');
  assert.equal(s.fastest.filter((p) => p.emptyFirst).length, 5, 'the fastest five are all empty');
  assert.equal(s.fastestNoEmpty.length, 5);
  assert.ok(s.fastestNoEmpty.every((p) => !p.emptyFirst && p.finalMs != null), 'all five without empty were in the final');
});

test('pools tested before the run count as empty by their own blocks, and empty only in the final does not count (review 11.12.2026)', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  // Five racing before, fastest of all and always empty first.
  const pre = [1, 2, 3, 4, 5].map((k) => addPool(list[k].name, list[k].host, list[k].port, 1));
  const others = company(5);
  for (let k = 12; k >= 1; k -= 1) block(-k * 10 * MIN, (id) => (id === own ? 100 : pre.includes(id) ? 0 : others.includes(id) ? 50 : undefined));
  db.instance.prepare('UPDATE stratum_observation SET with_txs = CASE WHEN pool_id = ? THEN 1 ELSE 0 END').run(own);
  auto.start(0, () => 0.5);
  assert.equal(rows('done').length, 5, 'the five count as tested');
  // In the run, nine in ten are empty too; in the final every pool sends an empty job first.
  const isEmpty = (id) => pre.includes(id) || (id !== own && id % 10 !== 0);
  let i = 1;
  let checked = 0;
  while (auto.readState().state === 'running' && i < 1000) {
    const inFinal = Boolean(auto.readState().finalAt);
    block(i * 10 * MIN, (id) => (id === own ? 100 : isEmpty(id) ? 0 : 50 + (id % 40)));
    // The ones without: empty on one block in five of the test, so the final's ten tip them over without the freeze.
    db.instance.prepare(`UPDATE stratum_observation SET with_txs = CASE WHEN pool_id = ? THEN 1 WHEN ? THEN 0 WHEN pool_id % 10 = 0 THEN ? ELSE 0 END WHERE with_txs IS NULL`).run(own, inFinal ? 1 : 0, i % 5 === 0 ? 0 : 1);
    auto.step(i * 10 * MIN + 1);
    const finalists = racing().filter((p) => p.id !== own);
    if (auto.readState().finalAt && finalists.length === auto.FINAL_POOLS) {
      assert.equal(finalists.filter((p) => !isEmpty(p.id)).length, auto.FINAL_CLEAN, 'five without empty in the final');
      checked += 1;
    }
    i += 1;
  }
  assert.ok(checked > 0);
  const s = auto.status();
  assert.equal(s.state, 'done');
  assert.ok(s.fastest.every((p) => p.emptyFirst));
  assert.equal(s.fastestNoEmpty.length, 5);
  assert.ok(s.fastestNoEmpty.every((p) => p.finalMs != null), 'all five without empty were in the final');
});

test('a fresh install may start before its first block; blocks that stopped coming stop it (11.12.2026)', () => {
  reset();
  addPool('GoBrrr', 'gobrrr', 3333);
  db.instance.prepare('DELETE FROM relay_race').run();
  assert.doesNotThrow(() => auto.start(10 * MIN, () => 0.5), 'no block seen yet: it starts');
  assert.equal(auto.readState().state, 'running');
  auto.stop();
  db.instance.prepare(`INSERT INTO relay_race (block_hash, detected_at) VALUES ('old', ?)`).run(0);
  assert.throws(() => auto.start(auto.CORE_RECENT_MS + 1, () => 0.5), (e) => e.code === 'NO_CORE', 'blocks stopped coming: refused');
});

test('stopped without "Use the top 5", the choice from before the run comes back', () => {
  // R-0312-03: a favourite added by hand stayed switched off, the pools
  // tested stayed in the race.
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  const fav = addPool('Mine', 'pool.example.org', 3333);
  const paused = addPool(list[0].name, list[0].host, list[0].port, 1, 0);
  auto.start(0, () => 0.5);
  assert.ok(!racing().some((p) => p.id === fav), 'out during the run');
  blocks(1, 3, () => 0);
  auto.stop();
  assert.deepEqual(racing().map((p) => p.id).sort((a, b) => a - b), [own, fav].sort((a, b) => a - b), 'the run\'s pools are out, the favourite is back');
  const p = db.instance.prepare('SELECT chosen, enabled FROM stratum_pool WHERE id = ?').get(paused);
  assert.deepEqual([p.chosen, p.enabled], [1, 0], 'a paused pick stays picked and paused');
});

test('done: the choice from before the run races again at once; "Use the top 5" replaces it, the local pool stays (09.12.2026)', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  const fav = addPool('Mine', 'pool.example.org', 3333);
  const paused = addPool(list[0].name, list[0].host, list[0].port, 1, 0);
  auto.start(0, () => 0.5);
  let i = 1;
  while (auto.readState().state === 'running' && i < 1000) {
    block(i * 10 * MIN, (id) => (id === own ? 100 : 0));
    auto.step(i * 10 * MIN + 1);
    i += 1;
  }
  assert.equal(auto.readState().state, 'done');
  const ids = () => racing().map((p) => p.id).sort((a, b) => a - b);
  assert.deepEqual(ids(), [own, fav].sort((a, b) => a - b), 'not the local pool alone until someone looks');
  const p = db.instance.prepare('SELECT chosen, enabled FROM stratum_pool WHERE id = ?').get(paused);
  assert.deepEqual([p.chosen, p.enabled], [1, 0], 'a paused pick stays picked and paused');
  assert.equal(auto.status().fastest.length, 5, 'the result stays');
  assert.equal(auto.stop({ use: true }), 5);
  const now = ids();
  assert.ok(now.includes(own) && !now.includes(fav), 'the five replace the choice, the local pool stays');
  assert.equal(now.length, 6);
});

test('a finished run leaves the race to the owner: nothing locked, edits stay through closing and "Run again" (22.12.2026)', async () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  const fav = addPool('Mine', 'pool.example.org', 3333);
  auto.start(0, () => 0.5);
  assert.equal(auto.locked(), true);
  let i = 1;
  while (auto.readState().state === 'running' && i < 1000) {
    block(i * 10 * MIN, (id) => (id === own ? 100 : 0));
    auto.step(i * 10 * MIN + 1);
    i += 1;
  }
  assert.equal(auto.readState().state, 'done');
  assert.equal(auto.locked(), false);
  assert.equal(auto.readState().before, undefined);
  // The owner takes one out and puts another in; the result stays.
  db.instance.prepare('UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE id = ?').run(fav);
  const added = addPool('New', 'new.example.org', 3333);
  const ids = () => racing().map((p) => p.id).sort((a, b) => a - b);
  assert.equal(auto.status().fastest.length, 5);
  // Run again and stopped: back to the edited choice, not the one before the first run.
  auto.start(Date.now(), () => 0.5);
  auto.stop();
  assert.deepEqual(ids(), [own, added]);
});

test('a finished run of 1.5 or older: its choice is given back once, then it is the owner\'s (22.12.2026)', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  const fav = addPool('Mine', 'pool.example.org', 3333, 0, 0);
  db.instance.prepare("INSERT INTO meta (key, value) VALUES ('stratum_auto', ?)").run(JSON.stringify({ state: 'done', startedAt: 0, finishedAt: 1, ownId: own, kind: 'all', places: 2,
    before: [{ id: own, chosen: 1, enabled: 1 }, { id: fav, chosen: 1, enabled: 1 }] }));
  auto.settle();
  const ids = () => racing().map((p) => p.id).sort((a, b) => a - b);
  assert.deepEqual(ids(), [own, fav]);
  assert.equal(auto.readState().state, 'done');
  db.instance.prepare('UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE id = ?').run(fav);
  auto.settle();
  auto.stop();
  assert.deepEqual(ids(), [own], 'neither a second start nor closing undoes the edit');
});

test('"Stop test" after the run ended by itself keeps its result (review 22.12.2026)', async () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  db.instance.prepare("INSERT INTO meta (key, value) VALUES ('stratum_auto', ?)").run(JSON.stringify({ state: 'done', startedAt: 5, finishedAt: 6, ownId: own, kind: 'all', places: 2 }));
  const late = await api('/api/pools/auto', { on: false, use: false });
  assert.equal(late.status, 200);
  assert.equal(late.body.stopped, false);
  assert.equal(auto.readState().state, 'done');
  auto.start(Date.now(), () => 0.5);
  assert.equal((await api('/api/pools/auto', { on: false, use: false })).body.state, 'off', 'a running one is stopped');
});

test('"Stop test" asked for an earlier run leaves the new one running (review 28.12.2026)', async () => {
  reset();
  addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(5000, () => 0.5);
  assert.equal((await api('/api/pools/auto', { on: false, run: 4000 })).status, 409);
  assert.equal(auto.readState().state, 'running');
  assert.equal((await api('/api/pools/auto', { on: false, run: 5000 })).body.state, 'off');
});

test('"Remove result" drops a finished result only, and leaves every pool as it is', async () => {
  reset();
  addPool('GoBrrr', 'gobrrr', 3333);
  addPool('Mine', 'pool.example.org', 3333, 1);
  const paused = addPool('Paused', 'paused.example.org', 3333, 1);
  db.instance.prepare('UPDATE stratum_pool SET enabled = 0 WHERE id = ?').run(paused);
  const pools = () => db.instance.prepare('SELECT * FROM stratum_pool ORDER BY id').all();
  const before = pools();
  const meta = (state) => db.instance.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('stratum_auto', ?)").run(JSON.stringify({ state, startedAt: 5, finishedAt: 6, ownId: null, kind: 'all', places: 2, before: [] }));
  meta('running');
  assert.equal((await api('/api/pools/auto', { on: false, remove: true, run: 5 })).status, 409, 'a running test is not a result');
  assert.equal(auto.readState().state, 'running');
  meta('done');
  assert.equal((await api('/api/pools/auto', { on: false, remove: true, run: 4 })).status, 409, 'a page on an earlier run');
  assert.equal(auto.readState().state, 'done');
  const r = await api('/api/pools/auto', { on: false, remove: true, run: 5 });
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'off');
  assert.deepEqual(pools(), before);
});

test('settle(): a choice given back does not bring the retired EU CKPool back (review 22.12.2026)', () => {
  reset();
  const eu = addPool('CKPool Solo EU', 'eusolo.ckpool.org', 3333, 0, 0);
  db.instance.prepare("INSERT INTO meta (key, value) VALUES ('stratum_auto', ?)").run(JSON.stringify({ state: 'done', startedAt: 0, finishedAt: 1, ownId: null, kind: 'all', places: 2,
    before: [{ id: eu, chosen: 1, enabled: 1 }] }));
  auto.settle();
  assert.deepEqual(racing().map((p) => p.host), ['frsolo.ckpool.org']);
});

test('stop(): nor does stopping a run begun before the server was retired', () => {
  reset();
  const eu = addPool('CKPool Solo EU', 'eusolo.ckpool.org', 3333, 0, 0);
  db.instance.prepare("INSERT INTO meta (key, value) VALUES ('stratum_auto', ?)").run(JSON.stringify({ state: 'running', startedAt: 0, ownId: null, kind: 'all', places: 2,
    before: [{ id: eu, chosen: 1, enabled: 1 }] }));
  auto.stop();
  assert.deepEqual(racing().map((p) => p.host), ['frsolo.ckpool.org']);
});

test('R-0912-01: "Use the top 5" with none that qualifies keeps the choice', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  const fav = addPool('Mine', 'pool.example.org', 3333);
  db.instance.prepare(`INSERT INTO meta (key, value) VALUES ('stratum_auto', ?)`).run(JSON.stringify({ state: 'done', startedAt: 0, finishedAt: 1, ownId: own, kind: 'all', places: 2,
    before: [{ id: own, chosen: 1, enabled: 1 }, { id: fav, chosen: 1, enabled: 1 }] }));
  // Finalists that answered 7 of the final's 10: too few.
  const ins = db.instance.prepare(`INSERT INTO stratum_auto_pool (host, port, status, pos, blocks, misses, reports, score_ms, first_ms, firsts, final_ms, final_blocks, final_reports) VALUES (?, ?, 'done', 0, 10, 0, 10, 50, 10, 1, 10, 10, 7)`);
  for (let k = 0; k < 5; k += 1) ins.run(list[k].host, list[k].port);
  const s = auto.status();
  assert.equal(s.fastest.length, 0, 'no button: nothing the server would take');
  assert.equal(auto.stop({ use: true }), 0);
  assert.deepEqual(racing().map((p) => p.id).sort((a, b) => a - b), [own, fav].sort((a, b) => a - b), 'the favourite stays');
});

test('"Run again" and then stopped: the choice from before the first run comes back (R-0712-06)', () => {
  reset();
  const own = addPool('GoBrrr', 'gobrrr', 3333);
  const fav = addPool('Mine', 'pool.example.org', 3333);
  auto.start(0, () => 0.5);
  blocks(1, 3, () => 0);
  auto.start(1, () => 0.5);
  auto.stop();
  assert.deepEqual(racing().map((p) => p.id).sort((a, b) => a - b), [own, fav].sort((a, b) => a - b), 'the favourite is back after the second run');
});

test('no block counted for over an hour: the status says for how long', () => {
  reset();
  addPool('GoBrrr', 'gobrrr', 3333);
  const t = Date.now();
  auto.start(t - 90 * MIN, () => 0.5);
  block(t - 70 * MIN, () => 0);
  assert.equal(auto.status().stalledMin, 70);
  block(t - 5 * MIN, () => 0);
  assert.equal(auto.status().stalledMin, null);
});

test('R-1012-03: a favourite added just before a test, and its own name, come back after it', () => {
  reset();
  addPool('GoBrrr', 'gobrrr', 3333);
  // A list pool under a name of the owner's, with no race of its own yet.
  const fav = addPool('My alias', list[0].host, list[0].port);
  auto.start(Date.now(), () => 0.5);
  assert.equal(db.instance.prepare('SELECT chosen FROM stratum_pool WHERE id = ?').get(fav).chosen === 0
    || db.instance.prepare('SELECT label FROM stratum_pool WHERE id = ?').get(fav).label !== 'My alias', true, 'the test took it over');
  // The daily clean-up runs during the test.
  require('../src/lib/queries').pruneOldData();
  assert.ok(db.instance.prepare('SELECT 1 FROM stratum_pool WHERE id = ?').get(fav), 'kept through the clean-up');
  auto.stop();
  const row = db.instance.prepare('SELECT chosen, enabled, label FROM stratum_pool WHERE id = ?').get(fav);
  assert.deepEqual([row.chosen, row.enabled, row.label], [1, 1, 'My alias']);
});

test('R-1012-03: "Use the top 5" from a page showing an earlier run takes nothing', async () => {
  reset();
  addPool('GoBrrr', 'gobrrr', 3333);
  db.instance.prepare(`INSERT INTO meta (key, value) VALUES ('stratum_auto', ?)`).run(JSON.stringify({ state: 'done', startedAt: 5000, finishedAt: 6000, kind: 'all', places: 2 }));
  const ins = db.instance.prepare(`INSERT INTO stratum_auto_pool (host, port, status, pos, blocks, misses, reports, score_ms, first_ms, firsts) VALUES (?, ?, 'done', 0, 10, 0, 10, 100, 0, 5)`);
  ins.run(list[0].host, list[0].port);
  const stale = await api('/api/pools/auto', { on: false, use: true, run: 1000 });
  assert.equal(stale.status, 409);
  assert.equal(auto.readState().state, 'done', 'the newer run is left as it is');
  const fresh = await api('/api/pools/auto', { on: false, use: true, run: 5000 });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.added, 1);
});

test('R-1012-03: the page\'s top five are the button\'s, not finalists with too few answers', () => {
  reset();
  addPool('GoBrrr', 'gobrrr', 3333);
  db.instance.prepare(`INSERT INTO meta (key, value) VALUES ('stratum_auto', ?)`).run(JSON.stringify({ state: 'done', startedAt: 0, finishedAt: 1, kind: 'all', places: 15 }));
  const ins = db.instance.prepare(`INSERT INTO stratum_auto_pool (host, port, status, pos, blocks, misses, reports, score_ms, first_ms, firsts, final_ms, final_firsts, final_blocks, final_reports)
    VALUES (?, ?, 'done', ?, 10, 0, 10, 100, ?, 1, ?, 1, ?, ?)`);
  // Three finalists that answered all ten, three that answered one; two not in the final.
  for (let i = 0; i < 3; i += 1) ins.run(list[i].host, list[i].port, i, 10, 10 + i, 10, 10);
  for (let i = 3; i < 6; i += 1) ins.run(list[i].host, list[i].port, i, 10, 0, 10, 1);
  for (let i = 6; i < 8; i += 1) ins.run(list[i].host, list[i].port, i, 20 + i, null, null, null);
  const s = auto.status();
  const shown = s.fastest.map((p) => p.host);
  assert.deepEqual(shown, [list[0].host, list[1].host, list[2].host, list[6].host, list[7].host]);
  auto.stop({ use: true });
  const racing = db.instance.prepare('SELECT host FROM stratum_pool WHERE chosen = 1 AND enabled = 1 AND host != ?').all('gobrrr').map((r) => r.host);
  assert.deepEqual(racing.sort(), [...shown].sort(), 'the button takes the pools the page shows');
});

// Two local pools (21.12.2026): the faster one is the yardstick, and the other
// gets its "vs yours" and Wins instead of dashes.
test('two local pools: the fastest over the last blocks is "yours", the other is held against it', () => {
  reset();
  const slow = addPool('GoBrrr', 'gobrrr-pool_ckpool_1', 3333);
  const fast = addPool('Bassin', 'bassin_ckpool_1', 3333);
  // Before the run: Bassin 250 ms sooner on every block.
  let i = blocks(1, auto.SCREEN_BLOCKS, (id) => (id === fast ? 0 : 250));
  auto.start(i * 10 * MIN, () => 0.5);
  assert.equal(auto.readState().ownId, fast, 'the faster local pool, though GoBrrr was switched on first');
  i = blocks(i + 1, 3, (id) => (id === fast ? 0 : id === slow ? 250 : 400));
  const s = auto.status();
  assert.equal(s.own.id, fast);
  assert.ok(s.locals[slow], 'the other local pool has its numbers');
  assert.equal(Math.round(s.locals[slow].vsOwnMs), 250);
  assert.equal(s.locals[slow].firsts, 0);
  assert.ok(!(fast in s.locals), 'the yardstick is not listed against itself');
});

test('two local pools, one with too few blocks: the first switched on stays the yardstick', () => {
  reset();
  const first = addPool('GoBrrr', 'gobrrr-pool_ckpool_1', 3333);
  addPool('Bassin', 'bassin_ckpool_1', 3333);
  // Bassin only just added: no blocks of its own yet.
  let i = blocks(1, auto.SCREEN_BLOCKS, (id) => (id === first ? 250 : undefined));
  auto.start(i * 10 * MIN, () => 0.5);
  assert.equal(auto.readState().ownId, first);
});

test('a pool gone from the list since the run: "Use the top 5" still takes five, the next one moves up (24.12.2026)', () => {
  reset();
  addPool('GoBrrr', 'gobrrr', 3333);
  auto.start(0, () => 0.5);
  let i = 1;
  while (auto.readState().state === 'running' && i < 1000) {
    block(i * 10 * MIN, () => 0);
    auto.step(i * 10 * MIN + 1);
    i += 1;
  }
  const before = auto.status().fastest.map((p) => p.host);
  assert.equal(before.length, 5);
  db.instance.prepare(`UPDATE stratum_auto_pool SET host = 'gone.example.org' WHERE host = ?`).run(before[0]);
  const after = auto.status().fastest.map((p) => p.host);
  assert.equal(after.length, 5);
  assert.deepEqual(after.slice(0, 4), before.slice(1), 'the others keep their order');
  assert.equal(auto.stop({ use: true }), 5);
  assert.deepEqual(racing().map((p) => p.host).filter((h) => h !== 'gobrrr').sort(), after.slice().sort(), 'the button takes the five the page showed');
});
