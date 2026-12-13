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
