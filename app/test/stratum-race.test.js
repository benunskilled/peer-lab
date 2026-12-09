'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-race-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

const db = require('../src/lib/db');
const { seedPools } = require('./helpers/pools');
const race = require('../src/stratum-race');
const toggle = require('../src/lib/stratum-race-toggle');

const hr = () => process.hrtime.bigint();
const prevhash = (n) => String(n).padStart(64, '0');

function fakePool(id, label) {
  return { id, label, host: 'pool.example', port: 3333 };
}

function watchPools(...pools) {
  race.active.clear();
  for (const pool of pools) race.active.set(pool.id, { conn: { stop() {} }, pool });
}

function observationsFor(hash) {
  return db.instance
    .prepare(
      `SELECT o.pool_id AS poolId, o.latency_ms AS latencyMs, o.rank
       FROM stratum_observation o JOIN stratum_race r ON r.id = o.race_id
       WHERE r.prevhash = ? ORDER BY o.pool_id`,
    )
    .all(hash);
}

test.before(() => {
  db.open();
  seedPools(db);
});

test.beforeEach(async () => {
  // The race is a switch now and an absent flag means off, so every test that
  // exercises the worker has to turn it on first - exactly like a real install
  // does once, from the dashboard.
  toggle.setEnabled(true);
  race.setVerifier(async () => true);
  await race.finalizeAllRaces();
  race.openRaces.clear();
  db.instance.prepare('DELETE FROM stratum_observation').run();
  db.instance.prepare('DELETE FROM stratum_race').run();
});

test('the first pool to report a prevhash defines 0ms and rank 1', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);

  const t0 = hr();
  race.handleNotify(a, prevhash(1), t0);
  race.handleNotify(b, prevhash(1), t0 + 2_000_000n); // +2ms
  await race.finalizeRace(prevhash(1));

  const rows = observationsFor(prevhash(1));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].latencyMs, 0);
  assert.equal(rows[0].rank, 1);
  assert.equal(rows[1].latencyMs, 2);
  assert.equal(rows[1].rank, 2);
});

// The race's zero is laid next to the moment Core announced the block, so it
// has to be the moment the first job ARRIVED. It used to be stamped once the
// line had been parsed and handed over - a step later - which made the stretch
// from Core to the owner's pool look longer than it was.
test('the race starts at the arrival of the first job, not when it was processed', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);

  const arrivedAt = Date.now() - 5_000; // well before this line runs
  race.handleNotify(a, prevhash(9), hr(), arrivedAt);
  race.handleNotify(b, prevhash(9), hr(), arrivedAt + 40);
  await race.finalizeRace(prevhash(9));

  const row = db.instance.prepare('SELECT created_at AS createdAt FROM stratum_race WHERE prevhash = ?').get(prevhash(9));
  assert.equal(row.createdAt, arrivedAt);
});

test('a pool that never reports is scored as a miss when the race is finalized', async () => {
  const [a, b, c] = [fakePool(1, 'A'), fakePool(2, 'B'), fakePool(3, 'C')];
  watchPools(a, b, c);

  race.handleNotify(a, prevhash(2), hr());
  await race.finalizeRace(prevhash(2));

  const rows = observationsFor(prevhash(2));
  assert.equal(rows.length, 3);
  assert.equal(rows[0].latencyMs, 0);
  assert.equal(rows[1].latencyMs, null, 'B never reported');
  assert.equal(rows[2].latencyMs, null, 'C never reported');
});

test('REGRESSION: a lagging pool re-sending the previous prevhash must not end the live race', async () => {
  // v1.11.1 called finalizeCurrentRace() before checking whether the incoming
  // prevhash was stale, so a pool that was one block behind closed the race
  // for the block everyone else was still reporting - and every pool that had
  // not yet reported was written down as a miss. That did not merely add
  // noise: it inflated Win % for the quickest pool and Miss for all others,
  // biasing the exact two figures the feature produces.
  const [a, b, c] = [fakePool(1, 'A'), fakePool(2, 'B'), fakePool(3, 'C')];
  watchPools(a, b, c);

  const OLD = prevhash(10);
  const NEW = prevhash(11);

  // A completed race for the previous block.
  race.handleNotify(a, OLD, hr());
  race.handleNotify(b, OLD, hr());
  race.handleNotify(c, OLD, hr());
  await race.finalizeRace(OLD);

  // New block: A is first.
  race.handleNotify(a, NEW, hr());
  assert.equal(race.openRaces.size, 1);

  // B is still broadcasting jobs for the OLD block.
  race.handleNotify(b, OLD, hr());
  assert.equal(race.openRaces.size, 1, 'the live race must still be open');

  // B and C then report the new block normally.
  race.handleNotify(b, NEW, hr());
  race.handleNotify(c, NEW, hr());
  await race.finalizeRace(NEW);

  const rows = observationsFor(NEW);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.notEqual(row.latencyMs, null, `pool ${row.poolId} must not be scored as a miss`);
  }
  assert.deepEqual(rows.map((r) => r.rank), [1, 2, 3]);

  // ...and the stale notify must not have altered the finished race either.
  assert.equal(observationsFor(OLD).filter((r) => r.latencyMs === null).length, 0);
});

test('two genuinely different prevhashes can be in flight at once', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);

  race.handleNotify(a, prevhash(20), hr());
  race.handleNotify(b, prevhash(21), hr());
  assert.equal(race.openRaces.size, 2);

  await race.finalizeAllRaces();
  assert.equal(race.openRaces.size, 0);
  assert.equal(observationsFor(prevhash(20)).length, 2);
  assert.equal(observationsFor(prevhash(21)).length, 2);
});

test('only a pool first report counts, repeats are ignored', async () => {
  const a = fakePool(1, 'A');
  watchPools(a);

  const t0 = hr();
  race.handleNotify(a, prevhash(30), t0);
  race.handleNotify(a, prevhash(30), t0 + 5_000_000n); // job refresh, same prevhash
  await race.finalizeRace(prevhash(30));

  const rows = observationsFor(prevhash(30));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].latencyMs, 0, 'the later refresh must not overwrite the first timing');
});

test('a report for an already-closed race stays a miss', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);

  const t0 = hr();
  race.handleNotify(a, prevhash(40), t0);
  await race.finalizeRace(prevhash(40)); // B is recorded as a miss here

  // B's notify arrives after the race closed. rememberPrevhash() has already
  // marked this prevhash as seen, so handleNotify takes the stale-prevhash
  // early return (added for the lagging-pool regression below) and never
  // reaches the upsert at all. The miss therefore stands - which is right: a
  // report that arrives after the race is over cannot be timed against it.
  //
  // The test used to be named "a late report still corrects its own miss row"
  // while asserting the opposite, which left a reader believing corrections
  // happen. They do not, and the DO UPDATE branch in the upsert is
  // consequently unreachable from this path - see db.js's note on it.
  race.handleNotify(b, prevhash(40), t0 + 9_000_000n);

  const rows = observationsFor(prevhash(40));
  assert.equal(rows.length, 2);
  assert.equal(rows[1].latencyMs, null, 'a report for an already-closed race is not timeable and stays a miss');
});

test('REGRESSION: an invalid pool port disables that pool instead of crashing the service', async () => {
  // net.connect() throws ERR_SOCKET_BAD_PORT synchronously, and
  // syncConnections() runs on a timer - so before v1.12.0 one malformed row
  // killed this process on every tick, including immediately after every
  // restart, which no restart policy could recover from.
  db.instance.prepare('UPDATE stratum_pool SET enabled = 0').run();
  race.active.clear();
  db.instance
    .prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES (?, ?, ?, 1, 0, ?)`)
    .run('Typo Pool', 'pool.example', 333333, Date.now());

  assert.doesNotThrow(() => race.syncConnections());
  assert.equal(race.active.size, 0, 'no connection is attempted for an invalid pool');

  const row = db.instance.prepare(`SELECT enabled FROM stratum_pool WHERE label = 'Typo Pool'`).get();
  assert.equal(row.enabled, 0, 'the bad pool is disabled so it cannot be retried on every tick');

  db.instance.prepare(`DELETE FROM stratum_pool WHERE label = 'Typo Pool'`).run();
});

test('switched off, the worker drops every connection and starts none', async () => {
  // Fake connection objects, never real sockets: syncConnections() with the
  // switch ON would dial, and a unit test must not open a TCP connection to
  // anything.
  watchPools(fakePool(1, 'A'), fakePool(2, 'B'));
  toggle.setEnabled(false);

  race.syncConnections();
  assert.equal(race.active.size, 0, 'switched off it drops every connection');

  db.instance
    .prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES (?, ?, ?, 1, 0, ?)`)
    .run('Late Pool', 'pool.example', 3333, Date.now());
  race.syncConnections();
  assert.equal(race.active.size, 0, 'a pool added while it is off is not connected either');

  db.instance.prepare(`DELETE FROM stratum_pool WHERE label = 'Late Pool'`).run();
});

test('switching off abandons an open race instead of charging everyone a miss', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);

  const t0 = hr();
  race.handleNotify(a, prevhash(70), t0);
  assert.equal(race.openRaces.size, 1);

  race.shutDownRace();

  assert.equal(race.openRaces.size, 0, 'the open race is gone');
  // Not written: Core never vouched for its block (R-2711-10), and nobody is charged a miss.
  assert.equal(observationsFor(prevhash(70)).length, 0);
});

test('shutting the process down abandons an open race instead of charging everyone a miss', async () => {
  // The separate path from the one above: not the user switching the feature
  // off, but SIGTERM - a container restart or an app update. It used to run
  // finalizeAllRaces(), so a restart inside the race window charged a miss to
  // every pool that had not answered yet, which is a fact about the restart
  // and not about the pool.
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);

  race.handleNotify(a, prevhash(71), hr());
  assert.equal(race.openRaces.size, 1);

  race.handleProcessShutdown();

  assert.equal(race.openRaces.size, 0, 'the open race is gone');
  assert.equal(observationsFor(prevhash(71)).length, 0, 'no unverified win, and B is not charged a miss for a restart');
});

test('a race that really timed out still charges a miss', async () => {
  // The other half of the same rule, so the fix above cannot quietly become
  // "never record a miss again". A pool that had its eight seconds and said
  // nothing is a fact about the pool, and that one counts.
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);

  race.handleNotify(a, prevhash(72), hr());
  await race.finalizeRace(prevhash(72));

  const rows = observationsFor(prevhash(72));
  assert.equal(rows.length, 2, 'both pools have a row');
  assert.equal(rows.find((r) => r.poolId === 2).latencyMs, null, 'and the silent one is a miss');
});

test('applyToggle acts only when the switch has actually moved', async () => {
  // Every pool disabled, so switching on has nothing to dial.
  db.instance.prepare('UPDATE stratum_pool SET enabled = 0').run();

  toggle.setEnabled(false);
  race.applyToggle();
  assert.equal(race.active.size, 0);

  toggle.setEnabled(true);
  race.applyToggle();

  // Stand in for connections the worker is holding. If an unchanged switch
  // re-ran the sync, these would be dropped - which in production means every
  // pool's socket torn down and rebuilt every thirty seconds.
  watchPools(fakePool(1, 'A'));
  race.applyToggle();
  assert.equal(race.active.size, 1, 'an unchanged switch is left alone');
});

// --- the job a pool sends the moment you connect ----------------------------
//
// A pool broadcasts whatever job it is currently on as soon as a subscriber
// authorizes. That notify answers "what is current?", not "what just
// happened?", and its arrival is timed from our own TCP handshake. Racing it
// measured connect order and presented the result as which pool heard about a
// block first - and charged a miss to any pool whose handshake took longer
// than the race timeout.

test('the first job after connect opens no race - it is the job the pool was already on', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);

  // Cold start: both pools hand over the current job within milliseconds of
  // their handshakes, in whatever order those completed.
  race.handleNotify(a, prevhash(80), hr(), Date.now(), true);
  race.handleNotify(b, prevhash(80), hr(), Date.now(), true);

  assert.equal(race.openRaces.size, 0, 'nothing was announced, so nothing is raced');
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM stratum_race').get().n, 0, 'and no race row is opened');
  assert.equal(observationsFor(prevhash(80)).length, 0, 'nobody is timed and nobody is charged a miss');

  // A fresh job on the same block, from a pool that connected on it: still
  // the block it was on, not news.
  race.handleNotify(a, prevhash(80), hr());
  const c = fakePool(3, 'C');
  race.handleNotify(c, prevhash(80), hr(), Date.now(), true);
  race.handleNotify(c, prevhash(80), hr());
  assert.equal(race.openRaces.size, 0, 'a block a pool connected on is not raced');
});

test('a pool reconnecting just as a block comes does not cost the others the race (4B)', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  // Both on block 183, listening.
  race.handleNotify(a, prevhash(183), hr(), Date.now(), true);
  race.handleNotify(b, prevhash(183), hr(), Date.now(), true);
  // A reconnects, and its first job is already on the new block 184 ...
  race.handleNotify(a, prevhash(184), hr(), Date.now(), true);
  // ... B, listening all along, then sends 184: that is news, and it is raced.
  const t0 = hr();
  race.handleNotify(b, prevhash(184), t0);
  race.handleNotify(a, prevhash(184), t0 + 1_000_000n);
  assert.equal(race.openRaces.size, 1, 'the race is open');
  await race.finalizeRace(prevhash(184));
  const rows = observationsFor(prevhash(184));
  // B timed; A neither timed nor charged: its job came with its handshake.
  assert.equal(rows.length, 1);
  assert.equal(rows[0].latencyMs, 0);
});

test('the first real block after a cold start is raced normally', async () => {
  // The other half of the rule, so it cannot quietly become "never race
  // anything". Once the connections are up, a job is news and is timed.
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);

  race.handleNotify(a, prevhash(81), hr(), Date.now(), true);
  race.handleNotify(b, prevhash(81), hr(), Date.now(), true);

  const t0 = hr();
  race.handleNotify(a, prevhash(82), t0);
  race.handleNotify(b, prevhash(82), t0 + 3_000_000n); // +3ms
  await race.finalizeRace(prevhash(82));

  const rows = observationsFor(prevhash(82));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.latencyMs), [0, 3]);
  assert.deepEqual(rows.map((r) => r.rank), [1, 2]);
});

test('a pool that finishes connecting mid-race is neither timed nor charged a miss', async () => {
  // It plainly has the job - it just cannot be timed on it, because what its
  // arrival measures is our socket. A miss would blame the pool for that.
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);

  const t0 = hr();
  race.handleNotify(a, prevhash(83), t0);
  race.handleNotify(b, prevhash(83), t0 + 40_000_000n, Date.now(), true);
  await race.finalizeRace(prevhash(83));

  const rows = observationsFor(prevhash(83));
  assert.equal(rows.length, 1, 'only the pool that could be timed has a row');
  assert.equal(rows[0].poolId, 1);
  assert.equal(rows[0].latencyMs, 0);
});

test('a flood of made-up prevhashes cannot open unlimited races', async () => {
  // The client only lets a well-formed 64-hex prevhash through, so this is the
  // second guard, for hashes that are shaped right and still invented. Without
  // it each one is a stratum_race row, an open race and a timer.
  // One pool fills only its own two (R-2611-05: ten from one pool kept a real
  // block out); many pools together stop at ten.
  const pools = [1, 2, 3, 4, 5, 6].map((id) => fakePool(id, `P${id}`));
  watchPools(...pools);

  for (let i = 0; i < 40; i += 1) race.handleNotify(pools[0], prevhash(1000 + i), hr());
  assert.equal(race.openRaces.size, 2, 'one pool: two at once');
  for (const p of pools.slice(1)) for (let i = 0; i < 40; i += 1) race.handleNotify(p, prevhash(2000 + p.id * 100 + i), hr());
  assert.equal(race.openRaces.size, 10, 'the cap holds');
  await race.finalizeAllRaces();
  const opened = db.instance.prepare('SELECT COUNT(*) AS n FROM stratum_race').get().n;
  assert.equal(opened, 10, 'and nothing past it reached the database');
});

test('a real block still opens its race while one pool floods made-up ones', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  for (let i = 0; i < 40; i += 1) race.handleNotify(a, prevhash(3000 + i), hr());
  const t0 = hr();
  race.handleNotify(b, prevhash(3999), t0);
  race.handleNotify(a, prevhash(3999), t0 + 5_000_000n);
  assert.ok(race.openRaces.has(prevhash(3999)));
  await race.finalizeRace(prevhash(3999));
  assert.deepEqual(observationsFor(prevhash(3999)).map((r) => [r.poolId, r.rank]), [[1, 2], [2, 1]]);
});

test('a pool excused at reconnect is not timed on a later copy of the same job', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  const t0 = hr();
  race.handleNotify(a, prevhash(3100), t0);
  race.handleNotify(b, prevhash(3100), t0 + 1_000_000n, Date.now(), true); // B reconnected mid-race
  race.handleNotify(b, prevhash(3100), t0 + 900_000_000n); // a template refresh
  await race.finalizeRace(prevhash(3100));
  assert.deepEqual(observationsFor(prevhash(3100)).map((r) => [r.poolId, r.latencyMs]), [[1, 0]]);
});

test('a pool removed while its race is open: the others move up, timed from the first still there', async () => {
  const [a, b, c] = [fakePool(1, 'A'), fakePool(2, 'B'), fakePool(3, 'C')];
  watchPools(a, b, c);
  const t0 = hr();
  const t0Ms = Date.now();
  race.handleNotify(a, prevhash(3200), t0, t0Ms);
  race.handleNotify(b, prevhash(3200), t0 + 20_000_000n, t0Ms + 20);
  race.handleNotify(c, prevhash(3200), t0 + 50_000_000n, t0Ms + 50);
  const saved = db.instance.prepare('SELECT * FROM stratum_pool WHERE id = 1').get();
  db.instance.prepare('DELETE FROM stratum_observation WHERE pool_id = 1').run();
  db.instance.prepare('DELETE FROM stratum_pool WHERE id = 1').run();
  try {
    await race.finalizeRace(prevhash(3200));
    assert.deepEqual(observationsFor(prevhash(3200)).map((r) => [r.poolId, Math.round(r.latencyMs), r.rank]), [[2, 0, 1], [3, 30, 2]]);
    const startedAt = db.instance.prepare('SELECT created_at AS t FROM stratum_race WHERE prevhash = ?').get(prevhash(3200)).t;
    assert.equal(startedAt, t0Ms + 20, 'the race starts at the first still there');
  } finally {
    const cols = Object.keys(saved);
    db.instance.prepare(`INSERT INTO stratum_pool (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((k) => saved[k]));
  }
});

test('a pool unticked (kept) while its race is open: out of the race, no miss, the others move up', async () => {
  const [a, b, c] = [fakePool(1, 'A'), fakePool(2, 'B'), fakePool(3, 'C')];
  watchPools(a, b, c);
  const t0 = hr();
  const t0Ms = Date.now();
  race.handleNotify(a, prevhash(3250), t0, t0Ms);
  race.handleNotify(b, prevhash(3250), t0 + 20_000_000n, t0Ms + 20);
  db.instance.prepare('UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE id = 1').run();
  try {
    await race.finalizeRace(prevhash(3250));
    const rows = observationsFor(prevhash(3250)).map((r) => [r.poolId, r.latencyMs == null ? null : Math.round(r.latencyMs), r.rank]);
    assert.ok(!rows.some((r) => r[0] === 1), 'nothing for the unticked pool, not even a miss');
    assert.deepEqual(rows.find((r) => r[0] === 2), [2, 0, 1]);
  } finally {
    db.instance.prepare('UPDATE stratum_pool SET chosen = 1, enabled = 1 WHERE id = 1').run();
  }
});

// An outside review held another connection's write lock for one second while
// two pools sent their jobs 21 ms apart, and the race stored 1,033 ms: the
// write inside the first pool's handler stood the event loop still, and the
// second pool's data event was stamped when it came back. Nothing may touch
// the database while a race is open.
test('an open race writes nothing, so a locked database cannot delay a timestamp', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  const Database = require('better-sqlite3');
  const other = new Database(process.env.SQLITE_PATH);
  other.prepare('BEGIN IMMEDIATE').run();
  const before = db.instance.pragma('busy_timeout', { simple: true });
  db.instance.pragma('busy_timeout = 1000');
  try {
    const t0 = hr();
    const start = Date.now();
    race.handleNotify(a, prevhash(77), t0);
    race.handleNotify(b, prevhash(77), t0 + 21_000_000n);
    assert.ok(Date.now() - start < 200, 'neither notify waited for the lock');
  } finally {
    other.prepare('COMMIT').run();
    other.close();
    db.instance.pragma(`busy_timeout = ${before}`);
  }
  await race.finalizeRace(prevhash(77));
  const rows = observationsFor(prevhash(77));
  assert.deepEqual(rows.map((r) => r.latencyMs), [0, 21]);
});

// Switching the race off mid-race charges nobody a miss, but what really did
// report is kept - it was measured on a connection that was listening.
test('an abandoned race is not written: no unverified win, no misses', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  race.handleNotify(a, prevhash(78), hr());
  race.abandonOpenRaces();
  const rows = observationsFor(prevhash(78));
  assert.deepEqual(rows, []);
});

test('the same prevhash in another spelling joins the race instead of opening a second one', async () => {
  const [a, b, c] = [fakePool(1, 'A'), fakePool(2, 'B'), fakePool(3, 'C')];
  watchPools(a, b, c);
  const hash = 'ab'.repeat(4) + '12345678' + '0'.repeat(48);
  const { encodings } = require('../src/lib/prevhash');
  const otherOrder = encodings(hash).find((e) => e !== hash);

  const t0 = hr();
  race.handleNotify(a, hash, t0);
  race.handleNotify(b, hash.toUpperCase(), t0 + 1_000_000n);
  race.handleNotify(c, otherOrder, t0 + 3_000_000n);
  await race.finalizeAllRaces();

  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM stratum_race').get().n, 1, 'one block, one race');
  const rows = db.instance
    .prepare('SELECT pool_id AS poolId, latency_ms AS latencyMs, rank FROM stratum_observation ORDER BY pool_id')
    .all();
  assert.deepEqual(rows.map((r) => r.rank), [1, 2, 3]);
  assert.deepEqual(rows.map((r) => r.latencyMs), [0, 1, 3]);
});

// Found by an outside review: one pool sending a made-up hash that is shaped
// right came first in its own race, and every other pool was charged a miss.
test('a race for a block Core does not know is not recorded, and nobody is charged', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  let asked = 0;
  race.setVerifier(async () => { asked += 1; return false; });

  race.handleNotify(a, prevhash(91), hr());
  await race.finalizeRace(prevhash(91));
  for (const ms of race.VERIFY_RETRY_MS) {
    t.mock.timers.tick(ms);
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(asked, 1 + race.VERIFY_RETRY_MS.length, 'asked again before giving up');
  assert.deepEqual(observationsFor(prevhash(91)), []);
});

test('a block Core learns of a little later is recorded on the next try', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  let known = false;
  race.setVerifier(async () => known);

  race.handleNotify(a, prevhash(92), hr());
  await race.finalizeRace(prevhash(92));
  assert.deepEqual(observationsFor(prevhash(92)), [], 'not yet');
  known = true;
  t.mock.timers.tick(race.VERIFY_RETRY_MS[0]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(observationsFor(prevhash(92)).map((r) => [r.poolId, r.latencyMs]), [[1, 0], [2, null]]);
});

// From a release review: a race checked again is written minutes later, and
// the misses went to whoever was enabled by then.
test('a pool added while a race waits for Core is not charged for it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const [a, b, c] = [fakePool(1, 'A'), fakePool(2, 'B'), fakePool(3, 'C')];
  watchPools(a, b);
  let known = false;
  race.setVerifier(async () => known);

  race.handleNotify(a, prevhash(95), hr());
  await race.finalizeRace(prevhash(95));
  race.active.set(c.id, { conn: { stop() {} }, pool: c });
  known = true;
  t.mock.timers.tick(race.VERIFY_RETRY_MS[0]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(observationsFor(prevhash(95)).map((r) => [r.poolId, r.latencyMs]), [[1, 0], [2, null]]);
});

test('a race still waiting for Core is dropped when the worker stops', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  race.setVerifier(async () => null); // Core could not be asked

  race.handleNotify(a, prevhash(96), hr());
  await race.finalizeRace(prevhash(96));
  assert.equal(race.pendingRaces.size, 1);
  race.abandonOpenRaces();
  assert.equal(race.pendingRaces.size, 0);
  assert.deepEqual(observationsFor(prevhash(96)), []);
});

test('a race Core said it does not know is not written when the worker stops', async (t) => {
  // R-2611-05: a made-up hash, pending its second check, won a race on stop.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  race.setVerifier(async () => false);

  race.handleNotify(a, prevhash(97), hr());
  await race.finalizeRace(prevhash(97));
  assert.equal(race.pendingRaces.size, 1);
  race.abandonOpenRaces();
  assert.deepEqual(observationsFor(prevhash(97)), []);
});

test('races waiting for Core stop at a limit, so made-up prevhashes cannot pile up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const [a] = [fakePool(1, 'A')];
  watchPools(a);
  let asked = 0;
  race.setVerifier(async () => { asked += 1; return false; });
  for (let i = 0; i < race.MAX_PENDING_RACES + 5; i++) {
    const hash = (0xa000 + i).toString(16).padStart(64, '0');
    race.handleNotify(a, hash, hr());
    await race.finalizeRace(hash);
  }
  assert.equal(race.pendingRaces.size, race.MAX_PENDING_RACES);
  asked = 0;
  t.mock.timers.tick(race.VERIFY_RETRY_MS[0]);
  await new Promise((r) => setImmediate(r));
  assert.equal(asked, race.MAX_PENDING_RACES, 'only the races kept are asked about again');
  race.abandonOpenRaces();
});

test('when Core cannot be asked at all, the race is recorded unchecked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = fakePool(1, 'A');
  watchPools(a);
  race.setVerifier(async () => null);

  race.handleNotify(a, prevhash(93), hr());
  await race.finalizeRace(prevhash(93));
  for (const ms of race.VERIFY_RETRY_MS) {
    t.mock.timers.tick(ms);
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(observationsFor(prevhash(93)).length, 1);
});

test('blockKnown tries every spelling and tells "no such block" from "Core did not answer"', async (t) => {
  const rpc = require('../src/lib/rpc');
  const real = '00000000000000000001a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7';
  t.mock.method(rpc, 'getBlockHeader', async (h) => {
    if (h === real) return { hash: real, confirmations: 1, height: 900000 };
    throw new Error('RPC getblockheader failed: Block not found (code -5)');
  });
  const { encodings } = require('../src/lib/prevhash');
  assert.equal(await race.blockKnown(encodings(real)[3]), true);
  assert.equal(await race.blockKnown(prevhash(94)), false);
  rpc.getBlockHeader.mock.mockImplementation(async () => { throw new Error('RPC getblockheader: timed out after 10000ms'); });
  assert.equal(await race.blockKnown(prevhash(94)), null);
});

// Review G4 (15.11.2026): a job on the genesis block won a race alone, and
// every other pool was charged a miss. Only one of the last few blocks counts.
test('blockKnown takes only a recent block, a fresh orphan too, never an old one', async (t) => {
  const rpc = require('../src/lib/rpc');
  const headers = { a: { confirmations: 1, height: 900000 }, b: { confirmations: 900000, height: 0 }, c: { confirmations: -1, height: 899999 }, d: { confirmations: -1, height: 800000 } };
  t.mock.method(rpc, 'getBlockHeader', async (h) => {
    const k = Object.keys(headers).find((x) => h === x.repeat(64));
    if (k) return headers[k];
    throw new Error('RPC getblockheader failed: Block not found (code -5)');
  });
  t.mock.method(rpc, 'getBlockCount', async () => 900000);
  assert.equal(await race.blockKnown('a'.repeat(64)), true);
  assert.equal(await race.blockKnown('b'.repeat(64)), 'old', 'genesis');
  assert.equal(await race.blockKnown('c'.repeat(64)), true, 'an orphan from a moment ago');
  assert.equal(await race.blockKnown('d'.repeat(64)), 'old');
});

// Review G4: switched off while Core was being asked about the block, the
// race came back and charged every silent pool a miss.
test('a race being checked with Core when the switch goes off is written without misses', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  let answer;
  race.setVerifier(() => new Promise((r) => { answer = r; }));
  race.handleNotify(a, prevhash(196), hr());
  const settling = race.finalizeRace(prevhash(196));
  race.shutDownRace();
  answer(true);
  await settling;
  assert.deepEqual(observationsFor(prevhash(196)).map((r) => [r.poolId, r.latencyMs]), [[1, 0]], 'B is not charged');
});

// Review G4: a reset while a race waited for Core put that race back into
// the history just emptied.
test('a race from before a reset is not written into the emptied history', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  let answer;
  race.setVerifier(() => new Promise((r) => { answer = r; }));
  race.handleNotify(a, prevhash(197), hr(), Date.now() - 5);
  const settling = race.finalizeRace(prevhash(197));
  db.resetPoolHistory();
  answer(true);
  await settling;
  assert.deepEqual(observationsFor(prevhash(197)), []);
  db.instance.prepare("DELETE FROM meta WHERE key = 'stratum_reset_at'").run();
});

// Review G4: Miss is "connected and silent". A pool with no connection
// during the race, or one that came up only mid-race, is not charged.
test('a pool with no connection during the race is not charged a miss', async () => {
  const at = Date.now();
  const pools = [fakePool(1, 'A'), fakePool(2, 'B'), fakePool(3, 'C'), fakePool(4, 'D')];
  race.active.clear();
  const since = { 1: at - 60_000, 2: at - 60_000, 3: null, 4: at + 1000 };
  for (const p of pools) race.active.set(p.id, { conn: { stop() {}, connectedSince: since[p.id] }, pool: p });
  race.handleNotify(pools[0], prevhash(198), hr(), at);
  await race.finalizeRace(prevhash(198));
  assert.deepEqual(observationsFor(prevhash(198)).map((r) => [r.poolId, r.latencyMs]), [[1, 0], [2, null]], 'B connected and silent; C down, D came up late');
});

// The case behind two false misses of an owner's ckpool (25.11.2026): the
// socket stood before the block, but the pool had not authorised us yet and
// sent its first job only afterwards. Connected is not enough - it has to
// have been working.
test('a pool still authorising us when the block came is not charged a miss', async () => {
  const at = Date.now();
  const pools = [fakePool(1, 'A'), fakePool(2, 'B'), fakePool(3, 'C')];
  race.active.clear();
  const ready = { 1: at - 60_000, 2: at - 30_000, 3: null };
  for (const p of pools) race.active.set(p.id, { conn: { stop() {}, connectedSince: at - 60_000, readySince: ready[p.id] }, pool: p });
  race.handleNotify(pools[0], prevhash(199), hr(), at);
  await race.finalizeRace(prevhash(199));
  assert.deepEqual(observationsFor(prevhash(199)).map((r) => [r.poolId, r.latencyMs]), [[1, 0], [2, null]], 'B worked and stayed silent; C had no job yet');
});

test('each pool\'s first job on the block is stored with whether it carried transactions', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  const t0 = hr();
  race.handleNotify(a, prevhash(77), t0, Date.now(), false, false);
  race.handleNotify(b, prevhash(77), t0 + 1_000_000n, Date.now(), false, true);
  // A later job of the same pool on the block does not change its first.
  race.handleNotify(a, prevhash(77), t0 + 5_000_000n, Date.now(), false, true);
  await race.finalizeRace(prevhash(77));
  const rows = db.instance.prepare(`SELECT o.with_txs AS w FROM stratum_observation o JOIN stratum_race r ON r.id = o.race_id
    WHERE r.prevhash = ? ORDER BY o.rank`).all(require('../src/lib/prevhash').canonical(prevhash(77)));
  assert.deepEqual(rows.map((r) => r.w), [0, 1]);
});

test('a lagging pool\'s late job on the block everyone left opens no race (review)', async () => {
  const [a, b] = [fakePool(1, 'A'), fakePool(2, 'B')];
  watchPools(a, b);
  race.handleNotify(a, prevhash(190), hr(), Date.now(), true);
  race.handleNotify(b, prevhash(190), hr(), Date.now(), true);
  const t0 = hr();
  race.handleNotify(a, prevhash(191), t0);
  race.handleNotify(b, prevhash(191), t0 + 1_000_000n);
  await race.finalizeRace(prevhash(191));
  // B's backend sends one more job on the old block.
  race.handleNotify(b, prevhash(190), hr());
  assert.equal(race.openRaces.size, 0);
  assert.equal(observationsFor(prevhash(190)).length, 0);
});

test('a pool whose first jobs are coinbase-only is marked in the pool table (04.12.2026)', async () => {
  const queries = require('../src/lib/queries');
  db.instance.prepare('DELETE FROM stratum_observation').run();
  db.instance.prepare('DELETE FROM stratum_race').run();
  db.instance.prepare('DELETE FROM stratum_pool').run();
  const add = db.instance.prepare('INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES (?, ?, 3333, 1, 1, 0)');
  const a = Number(add.run('Empty', 'a.example.net').lastInsertRowid);
  const b = Number(add.run('Full', 'b.example.net').lastInsertRowid);
  for (let i = 0; i < 3; i += 1) {
    const r = db.instance.prepare('INSERT INTO stratum_race (prevhash, created_at) VALUES (?, ?)').run(`e${i}`, Date.now() + i).lastInsertRowid;
    db.instance.prepare('INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank, with_txs) VALUES (?, ?, 0, 1, 0)').run(r, a);
    db.instance.prepare('INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank, with_txs) VALUES (?, ?, 5, 2, 1)').run(r, b);
  }
  const rows = queries.stratumRanking('all');
  assert.equal(rows.find((p) => p.id === a).emptyFirst, true);
  assert.equal(rows.find((p) => p.id === b).emptyFirst, false);
});

test('a pool sending nonsense fast gets one warning a minute, saying how many were left out (R-0512-04)', () => {
  const { poolWarn } = require('../src/stratum-race');
  const t0 = 1_800_000_000_000;
  assert.equal(poolWarn('test warning', {}, 'Pool A', t0), true);
  for (let i = 1; i <= 50; i += 1) assert.equal(poolWarn('test warning', {}, 'Pool A', t0 + i * 100), false);
  assert.equal(poolWarn('test warning', {}, 'Pool B', t0 + 200), true, 'another pool has its own minute');
  assert.equal(poolWarn('test warning', {}, 'Pool A', t0 + 60_000), true, 'a minute on');
});

test('a race closed while the database is locked is recorded once the lock is gone (R-0712-06)', async (t) => {
  const ids = db.instance.prepare('SELECT id FROM stratum_pool ORDER BY id LIMIT 2').all().map((r) => r.id);
  const [a, b] = [fakePool(ids[0], 'A'), fakePool(ids[1], 'B')];
  watchPools(a, b);
  const Database = require('better-sqlite3');
  const other = new Database(process.env.SQLITE_PATH);
  const was = db.instance.pragma('busy_timeout', { simple: true });
  db.instance.pragma('busy_timeout = 20');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    other.prepare('BEGIN IMMEDIATE').run();
    const t0 = hr();
    race.handleNotify(a, prevhash(41), t0);
    race.handleNotify(b, prevhash(41), t0 + 1_000_000n);
    await race.finalizeRace(prevhash(41));
    assert.equal(observationsFor(prevhash(41)).length, 0, 'locked: nothing yet');
    other.prepare('COMMIT').run();
    t.mock.timers.tick(5000);
    assert.equal(observationsFor(prevhash(41)).length, 2, 'written after the lock');
  } finally {
    t.mock.timers.reset();
    db.instance.pragma(`busy_timeout = ${was}`);
    other.close();
  }
});
