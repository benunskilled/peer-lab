'use strict';

// Which blocks the blockmintxfee advice takes from the database (review
// R-1212-05, 12.12.2026): not a coinbase-only first job (#6), and nothing
// cached past "Reset pool history" or a race written after its block (#10).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-fa-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

const db = require('../src/lib/db');
const fa = require('../src/lib/fee-advice');
const { canonical } = require('../src/lib/prevhash');
const { RATES } = require('../src/lib/template-fees');

let pool;
test.before(() => {
  db.open();
  pool = db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, chosen, created_at) VALUES ('GoBrrr', 'gobrrr-pool_ckpool_1', 3333, 1, 0, 1, 0)`).run().lastInsertRowid;
  for (let i = 0; i < 4; i += 1) {
    const hash = (i + 1).toString(16).padStart(64, '0');
    const at = 1_700_000_000_000 + i * 600_000;
    db.instance.prepare(`INSERT INTO relay_race (block_hash, block_height, detected_at, template_tx, template_fees) VALUES (?, ?, ?, ?, ?)`)
      .run(hash, 900000 + i, at, 3000, JSON.stringify(RATES.map((r) => [r, 3000, 1000000])));
    const race = db.instance.prepare('INSERT INTO stratum_race (prevhash, created_at) VALUES (?, ?)').run(canonical(hash), at - 50).lastInsertRowid;
    db.instance.prepare('INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank, with_txs) VALUES (?, ?, ?, 1, ?)').run(race, pool, 300, i < 2 ? 1 : 0);
  }
});

test('a coinbase-only first job is no sample; a race written later or a reset is seen at once', () => {
  assert.equal(fa.forPool(db.instance, pool).blocks, 2, 'two full first jobs, two empty ones left out');
  db.instance.prepare('UPDATE stratum_observation SET with_txs = NULL').run();
  db.instance.prepare('INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank) SELECT id, ?, NULL, NULL FROM stratum_race LIMIT 1').run(
    db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, chosen, created_at) VALUES ('X', 'x.example.com', 1, 1, 1, 1, 0)`).run().lastInsertRowid);
  assert.equal(fa.forPool(db.instance, pool).blocks, 4, 'a newer pool row: counted again, not the cached two');
  db.resetPoolHistory();
  assert.equal(fa.forPool(db.instance, pool).blocks, 0, 'after the reset nothing is left');
});

test('review 13.12.2026: a pool that mostly sends an empty job first gets no advice', () => {
  const p = db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, chosen, created_at) VALUES ('Empty', 'empty.local', 3333, 1, 0, 1, 0)`).run().lastInsertRowid;
  for (let i = 0; i < 12; i += 1) {
    const hash = (100 + i).toString(16).padStart(64, '0');
    const at = 1_800_000_000_000 + i * 600_000;
    db.instance.prepare(`INSERT INTO relay_race (block_hash, block_height, detected_at, template_tx, template_fees) VALUES (?, ?, ?, ?, ?)`)
      .run(hash, 910000 + i, at, 3000, JSON.stringify(RATES.map((r) => [r, 3000, 1000000])));
    const race = db.instance.prepare('INSERT INTO stratum_race (prevhash, created_at) VALUES (?, ?)').run(canonical(hash), at - 50).lastInsertRowid;
    db.instance.prepare('INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank, with_txs) VALUES (?, ?, ?, 1, ?)').run(race, p, 300, i < 2 ? 1 : 0);
  }
  assert.deepEqual(fa.forPool(db.instance, p), { state: 'empty', blocks: 12 });
});

test('review 13.12.2026: once enough blocks have them, the later fees are the ones counted', () => {
  const p = db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, chosen, created_at) VALUES ('Later', 'later.local', 3333, 1, 0, 1, 0)`).run().lastInsertRowid;
  const add = (i, mid) => {
    const hash = (500 + i).toString(16).padStart(64, '0');
    const at = 1_900_000_000_000 + i * 600_000;
    const tx = 2000 + (i % 6) * 1000;
    const fees = RATES.map((r) => (r < 0.5 ? [r, tx, 3_000_000 + (tx - 1500) * 20] : r < 2 ? [r, 1500, 3_000_000] : [r, 200, 400_000]));
    const later = fees.map(([r, n, s]) => [r, n, r < 0.5 ? s + 2_000_000 : s]);
    db.instance.prepare(`INSERT INTO relay_race (block_hash, block_height, detected_at, template_tx, template_fees, template_fees_mid) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(hash, 920000 + i, at, tx, JSON.stringify(fees), mid ? JSON.stringify(later) : null);
    const race = db.instance.prepare('INSERT INTO stratum_race (prevhash, created_at) VALUES (?, ?)').run(canonical(hash), at - 50).lastInsertRowid;
    db.instance.prepare('INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank, with_txs) VALUES (?, ?, ?, 1, 1)').run(race, p, 100 + tx * 0.1 + 50);
  };
  for (let i = 0; i < 60; i += 1) add(i, false);
  const first = fa.forPool(db.instance, p);
  assert.equal(first.blocks, 60);
  for (let i = 60; i < 115; i += 1) add(i, true);
  const after = fa.forPool(db.instance, p);
  assert.equal(after.blocks, 55, 'only the blocks with later fees');
  assert.ok(after.table[0].fees > first.table[0].fees + 1_000_000, 'and their sats');
});
