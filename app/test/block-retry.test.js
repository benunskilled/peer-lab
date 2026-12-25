'use strict';

// A block whose first answer from Core or the database fails is still counted,
// and with what was true when it came (review 22.12.2026).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-blockretry-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

const db = require('../src/lib/db');
const rpc = require('../src/lib/rpc');
const reconstruction = require('../src/lib/reconstruction');
const relay = require('../src/relay-profiler');

const now = Date.UTC(2026, 11, 22, 12);
const ADDR = '198.51.100.1:8333';
const peerAt = (ms) => ({ id: 1, addr: ADDR, last_block: Math.floor(ms / 1000), pingtime: 0.01 });
const block = (i) => ({ blockHash: String(i).padStart(64, 'd'), detectedAtMs: now + i * 600_000, t0: process.hrtime.bigint() });
const race = (i) => db.instance.prepare('SELECT first_count AS n, first_hb AS hb FROM relay_race WHERE block_hash = ?').get(block(i).blockHash);

test.before(() => {
  db.open();
  rpc.getBlockchainInfo = async () => ({ blocks: 900, headers: 900, initialblockdownload: false });
  rpc.getBlockHeader = async () => ({ confirmations: 1, height: 900 });
  rpc.timeCall = async () => ({ count: 0 });
  rpc.getBlock = async () => { throw new Error('not in this test'); };
});

test('getpeerinfo refused once: the block is counted and its peer credited; refused twice: not', async () => {
  let calls = 0;
  let refuse = 1;
  rpc.getPeerInfo = async () => { calls += 1; if (calls <= refuse) throw new Error('Work queue depth exceeded'); return [peerAt(block(1).detectedAtMs)]; };
  await relay.handleHashBlock(block(1));
  assert.equal(calls, 2);
  assert.equal(race(1).n, 1);
  calls = 0;
  refuse = 2;
  await relay.handleHashBlock(block(2));
  assert.equal(calls, 2, 'once more, not again and again');
  assert.equal(race(2), undefined);
});

test('a block written on the second attempt keeps the high-bandwidth state from before it', async () => {
  const peerId = db.getOrCreatePeer(ADDR).id;
  db.instance.prepare(`INSERT INTO peer_session (peer_id, core_peer_id, direction, connection_type, started_at, hb_to) VALUES (?, 1, 'outbound', 'manual', ?, 0)`).run(peerId, now);
  rpc.getPeerInfo = async () => [peerAt(block(3).detectedAtMs)];
  const original = db.getOrCreatePeer;
  let failed = false;
  const wait = relay.RECORD_RETRY.waitMs;
  db.getOrCreatePeer = (addr) => {
    if (!failed) {
      failed = true;
      // The poll between the two attempts: Core has made the deliverer
      // high-bandwidth by now.
      setImmediate(() => db.instance.prepare('UPDATE peer_session SET hb_to = 1').run());
      const err = new Error('database is locked');
      err.code = 'SQLITE_BUSY';
      throw err;
    }
    return original(addr);
  };
  try {
    relay.RECORD_RETRY.waitMs = 50;
    await relay.handleHashBlock(block(3));
  } finally {
    db.getOrCreatePeer = original;
    relay.RECORD_RETRY.waitMs = wait;
  }
  assert.ok(failed);
  assert.equal(race(3).hb, 0);
});

test('after a Core restart the same peer id is another connection', () => {
  const peer = (conntime, asked, answered) => ({ id: 3, addr: ADDR, conntime, bytessent_per_msg: { getblocktxn: asked }, bytesrecv_per_msg: { cmpctblock: 20_000, blocktxn: answered } });
  const before = reconstruction.snapshot([peer(now / 1000 - 9000, 5000, 900_000)], now);
  const r = reconstruction.classify(before, [peer(now / 1000 + 60, 80, 200_000)]);
  assert.equal(r.kind, 'asked');
  assert.equal(r.missingBytes, 200_000 - reconstruction.HEADER_BYTES);
});

test('the next block came while the first was asked for again: a backlog, not counted', async () => {
  let calls = 0;
  rpc.getPeerInfo = async () => { calls += 1; if (calls === 1) throw new Error('Work queue depth exceeded'); return [peerAt(block(4).detectedAtMs)]; };
  const first = relay.handleHashBlock(block(4));
  await new Promise((r) => setTimeout(r, 200));
  await Promise.all([first, relay.handleHashBlock({ ...block(5), detectedAtMs: block(4).detectedAtMs + 200 })]);
  assert.equal(race(4), undefined);
});
