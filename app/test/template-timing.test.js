'use strict';

// getblocktemplate builds a whole block in Core - real CPU on a Raspberry Pi,
// at the moment a new block has just arrived. Its timing only means something
// beside Stratum Race with a pool app of this Umbrel in it, so otherwise it is
// not asked for at all.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-template-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

const db = require('../src/lib/db');
const rpc = require('../src/lib/rpc');
const stratumRace = require('../src/lib/stratum-race-toggle');
const relay = require('../src/relay-profiler');

const now = Date.UTC(2026, 9, 3, 12);
let templateCalls = 0;
// Set to make Core answer with a template on another block.
let nextTip = null;

test.before(() => {
  db.open();
  rpc.getPeerInfo = async () => [{ addr: '198.51.100.1:8333', last_block: Math.floor(now / 1000) }];
  rpc.getBlockchainInfo = async () => ({ blocks: 1, headers: 1, initialblockdownload: false });
  rpc.getBlockHeader = async () => ({ confirmations: 1, height: 1 });
  rpc.getBlock = async () => { throw new Error('not in this test'); };
  // Core 30+ reports the node's setting in BTC/kvB: 0.15 sat/vB.
  rpc.getMiningInfo = async () => ({ blockmintxfee: 0.0000015 });
  relay.timing.jobWaitMs = 300;
  relay.timing.jobPollMs = 5;
  relay.timing.minFeeAfterMs = 10;
  // Three transactions, fed through as the reply would stream: 10, 5 and 0.5 sat/vB.
  rpc.timeCall = async (method, params, { onChunk } = {}) => {
    templateCalls += 1;
    const tx = (fee) => `{"data":"00","txid":"t","hash":"h","depends":[],"fee":${fee},"sigops":4,"weight":400}`;
    // Like Core: the template builds on the newest block, named before the
    // transactions (and stored only with that block).
    // (The race row is written while the template is being built.)
    const newest = () => (db.instance.prepare('SELECT block_hash AS h FROM relay_race ORDER BY id DESC LIMIT 1').get() || {}).h;
    const before = newest();
    for (let i = 0; i < 50 && newest() === before; i++) await new Promise((r) => setTimeout(r, 5));
    const tip = newest() || '';
    if (onChunk) onChunk(Buffer.from(`{"result":{"previousblockhash":"${nextTip || tip}","transactions":[${[1000, 500, 50].map(tx).join(',')}]}}`));
    return { count: 3 };
  };
});

// Ten minutes apart, like real blocks: blocks seconds apart are a backlog.
const block = (i) => ({ blockHash: String(i).padStart(64, 'd'), detectedAtMs: now + i * 600_000, t0: process.hrtime.bigint() });
// What the race worker leaves beside the database while a race is open
// (lib/stratum-live.js): which pools have sent their job on this block.
const live = require('../src/lib/stratum-live');
function job(blockHash, { umbrel = true, done = false } = {}) {
  fs.writeFileSync(live.FILE, JSON.stringify({
    prevhash: blockHash, createdAt: Date.now(), done,
    entries: [{ label: 'Pool', own: true, umbrel, latencyMs: 12, rank: 1 }],
  }));
}
// For "nothing happens" a short wait is all a test can do; for something that
// should happen, it waits until it has (up to two seconds), not a fixed time
// a slow runner might miss.
const settle = () => new Promise((r) => setTimeout(r, 20));
async function until(done, ms = 2000) {
  for (const end = Date.now() + ms; !done() && Date.now() < end;) await new Promise((r) => setTimeout(r, 5));
  return done();
}

test('with Stratum Race off, no block template is requested', async () => {
  stratumRace.setEnabled(false);
  templateCalls = 0;
  await relay.handleHashBlock(block(1));
  await settle();
  assert.equal(templateCalls, 0);
  const row = db.instance.prepare('SELECT template_ms AS ms FROM relay_race WHERE block_hash = ?').get(block(1).blockHash);
  assert.equal(row.ms, null, 'and the block is still recorded, just without a template time');
});

test('with Stratum Race on but only remote pools, no block template is requested', async () => {
  // A remote pool builds its work from its own node, not from this one.
  stratumRace.setEnabled(true);
  db.instance.prepare(`UPDATE stratum_pool SET enabled = 0 WHERE lower(host) LIKE '%\\_1' ESCAPE '\\'`).run();
  templateCalls = 0;
  await relay.handleHashBlock(block(5));
  await settle();
  assert.equal(templateCalls, 0);
});

test('with Stratum Race on and a local pool app, the template is timed as before', async () => {
  stratumRace.setEnabled(true);
  db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, created_at) VALUES ('GoBrrr', 'gobrrr-pool_ckpool_1', 3333, 1, ?) ON CONFLICT(host, port) DO UPDATE SET enabled = 1`).run(now);
  templateCalls = 0;
  await relay.handleHashBlock(block(6));
  const tx = () => db.instance.prepare('SELECT template_tx AS tx FROM relay_race WHERE block_hash = ?').get(block(6).blockHash).tx;
  assert.ok(await until(() => tx() != null), 'the template is timed');
  assert.equal(templateCalls, 1);
  assert.equal(tx(), 3);
  // And what a higher blockmintxfee would have left of it.
  const fees = JSON.parse(db.instance.prepare('SELECT template_fees AS f FROM relay_race WHERE block_hash = ?').get(block(6).blockHash).f);
  assert.deepEqual(fees.find(([r]) => r === 1), [1, 2, 1500]);
  assert.deepEqual(fees[0], [0.001, 3, 1550]);
  // And the node's own blockmintxfee then, in sat/vB.
  const minfee = () => db.instance.prepare('SELECT template_minfee AS m FROM relay_race WHERE block_hash = ?').get(block(6).blockHash).m;
  assert.ok(await until(() => minfee() != null), 'read a while after the template');
  assert.equal(minfee(), 0.15);
});

test('with IPC on and Bassin in the race, the template is asked late, for the fees only', async () => {
  // Bassin then gets its own template from Core; asked at once, Core would
  // build two and Bassin would wait for this one.
  const config = require('../src/lib/config');
  stratumRace.setEnabled(true);
  db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, created_at) VALUES ('Bassin', 'bassin_ckpool_1', 3333, 1, ?) ON CONFLICT(host, port) DO UPDATE SET enabled = 1`).run(now);
  config.bitcoin.ipc = true;
  try {
    templateCalls = 0;
    // GoBrrr is in the race too and sends nothing: once the race has closed,
    // the one pool's job is enough.
    job(block(7).blockHash, { done: true });
    await relay.handleHashBlock(block(7));
    const row = () => db.instance.prepare('SELECT template_ms AS ms, template_tx AS tx, template_fees AS f FROM relay_race WHERE block_hash = ?').get(block(7).blockHash);
    assert.ok(await until(() => row().tx != null), 'the template is still read');
    assert.equal(row().ms, null, 'but its time is not the pool\'s, so none is stored');
    assert.ok(row().f, 'the fees are there for the advice');
  } finally {
    config.bitcoin.ipc = false;
    db.instance.prepare(`UPDATE stratum_pool SET enabled = 0 WHERE host = 'bassin_ckpool_1'`).run();
  }
});

test('a template built on another block is not stored with this one', async () => {
  // A block right after, or a reorg: Core's template already builds on B
  // while this is still A's race (R-0312-02).
  stratumRace.setEnabled(true);
  db.instance.prepare(`UPDATE stratum_pool SET enabled = 1 WHERE host = 'gobrrr-pool_ckpool_1'`).run();
  nextTip = 'e'.repeat(64);
  try {
    templateCalls = 0;
    job(block(9).blockHash);
    await relay.handleHashBlock(block(9));
    assert.ok(await until(() => templateCalls === 1), 'the template is asked for');
    await new Promise((r) => setTimeout(r, 1300));
    const row = db.instance.prepare('SELECT template_ms AS ms, template_tx AS tx, template_fees AS f FROM relay_race WHERE block_hash = ?').get(block(9).blockHash);
    assert.deepEqual([row.ms, row.tx, row.f], [null, null, null]);
  } finally {
    nextTip = null;
  }
});

test('a template whose transactions could not all be read gets no fee summary', () => {
  assert.equal(relay.feeSummary([{ fee: 1, vsize: 1, deps: [] }], 2), null);
  assert.equal(relay.feeSummary([], 0), null);
});

test('with a local pool app but Stratum Race off, no block template is requested', async () => {
  stratumRace.setEnabled(false);
  templateCalls = 0;
  await relay.handleHashBlock(block(8));
  await settle();
  assert.equal(templateCalls, 0);
});

test('while Core catches up, the blocks after the first get no template', async () => {
  // A full template for every old block is load on Core when it is busiest.
  stratumRace.setEnabled(true);
  rpc.getBlockchainInfo = async () => ({ blocks: 1, headers: 9, initialblockdownload: false });
  templateCalls = 0;
  const at = now + 7_200_000;
  for (let i = 0; i < 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    job(String(10 + i).padStart(64, 'd'));
    await relay.handleHashBlock({ blockHash: String(10 + i).padStart(64, 'd'), detectedAtMs: at + i * 500, t0: process.hrtime.bigint() });
  }
  assert.ok(await until(() => templateCalls >= 1), 'the first is timed');
  await settle();
  assert.equal(templateCalls, 1, 'only the first, before it is known to be a catch-up');
  rpc.getBlockchainInfo = async () => ({ blocks: 1, headers: 1, initialblockdownload: false });
});

test('the next three blocks are asked late, without a time, so the pool is not held up', async () => {
  // Core holds its lock while it writes out Peer Lab's template; a pool asking
  // just after would wait for it (R-0312-02). Only every fourth is timed.
  stratumRace.setEnabled(true);
  relay.timing.count = 1; // the block after a timed one
  templateCalls = 0;
  job(block(20).blockHash);
  await relay.handleHashBlock(block(20));
  const row = () => db.instance.prepare('SELECT template_ms AS ms, template_tx AS tx, template_fees AS f FROM relay_race WHERE block_hash = ?').get(block(20).blockHash);
  assert.ok(await until(() => row().tx != null), 'the template is still read');
  assert.equal(row().ms, null, 'but not timed');
  assert.ok(row().f, 'and its fees are there for the advice');
});

test('asked late only once this Umbrel\'s pool has its job on this block', async () => {
  // Not a fixed wait: a slow pool would still be building, and later than five
  // seconds Core may hand out a newer template than the pool's (R-0312-03 D).
  stratumRace.setEnabled(true);
  const row = (b) => db.instance.prepare('SELECT template_tx AS tx FROM relay_race WHERE block_hash = ?').get(b.blockHash);

  // Only a public pool has sent its job: nothing asked yet.
  relay.timing.count = 1;
  templateCalls = 0;
  job(block(30).blockHash, { umbrel: false });
  await relay.handleHashBlock(block(30));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(templateCalls, 0, 'not before the pool of this Umbrel');
  // Then the pool's job comes: asked now.
  job(block(30).blockHash);
  assert.ok(await until(() => row(block(30)).tx != null), 'asked once it has');

  // The race closed and the pool sent nothing: not asked at all.
  relay.timing.count = 1;
  templateCalls = 0;
  job(block(31).blockHash, { umbrel: false, done: true });
  await relay.handleHashBlock(block(31));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(templateCalls, 0);

  // A job on another block, and none ever on this one: given up after the wait.
  relay.timing.count = 1;
  templateCalls = 0;
  job(block(30).blockHash);
  await relay.handleHashBlock(block(32));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(templateCalls, 0);
  assert.equal(row(block(32)).tx, null);
});

test('a block measured while the database is locked is written once it is free', async () => {
  relay.RECORD_RETRY.waitMs = 5;
  let calls = 0;
  const id = await relay.recordWithRetry(() => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    return 42;
  }, 'x');
  assert.deepEqual([id, calls], [42, 3]);
  // Any other error is not waited out.
  await assert.rejects(relay.recordWithRetry(() => { throw Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' }); }, 'x'), /disk full/);
});

test('a retry waits for the lock only briefly, and the old wait comes back', async () => {
  relay.RECORD_RETRY.waitMs = 5;
  const before = db.instance.pragma('busy_timeout', { simple: true });
  const seen = [];
  let calls = 0;
  await relay.recordWithRetry(() => {
    calls += 1;
    seen.push(db.instance.pragma('busy_timeout', { simple: true }));
    if (calls < 2) throw Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' });
    return 1;
  }, 'x');
  assert.deepEqual(seen, [before, 200]);
  assert.equal(db.instance.pragma('busy_timeout', { simple: true }), before);
});

test('between two tries the old wait is back, not only after the last (R-0712-06)', async () => {
  relay.RECORD_RETRY.waitMs = 30;
  const before = db.instance.pragma('busy_timeout', { simple: true });
  let calls = 0;
  let during = null;
  const done = relay.recordWithRetry(() => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' });
    return 1;
  }, 'x');
  await new Promise((resolve) => setTimeout(resolve, 45)); // inside the pause after the second try
  during = db.instance.pragma('busy_timeout', { simple: true });
  await done;
  assert.equal(during, before);
});

test('while a pools test runs, even the fourth block is asked late (04.12.2026)', async () => {
  stratumRace.setEnabled(true);
  relay.timing.count = 0; // a block that would be timed at once
  db.instance.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('stratum_auto', ?)`).run(JSON.stringify({ state: 'running' }));
  try {
    job(block(90).blockHash);
    await relay.handleHashBlock(block(90));
    const row = () => db.instance.prepare('SELECT template_ms AS ms, template_tx AS tx FROM relay_race WHERE block_hash = ?').get(block(90).blockHash);
    assert.ok(await until(() => row().tx != null), 'the template is still read');
    assert.equal(row().ms, null, 'but not timed');
  } finally {
    db.instance.prepare(`DELETE FROM meta WHERE key = 'stratum_auto'`).run();
  }
});
