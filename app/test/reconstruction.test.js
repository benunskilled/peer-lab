'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-recon-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

const db = require('../src/lib/db');
const blocks = require('../src/lib/queries/blocks');
const relay = require('../src/relay-profiler');
const { snapshot, classify, HEADER_BYTES } = require('../src/lib/reconstruction');

test.before(() => db.open());

// A peer as getpeerinfo reports it, with only the counters that matter here.
const peer = (id, { sent = {}, recv = {}, conntime = 1000 } = {}) => ({
  id, addr: `10.0.0.${id}:8333`, conntime, bytessent_per_msg: sent, bytesrecv_per_msg: recv,
});

test('a compact block with nothing to ask for came from the mempool', () => {
  const before = snapshot([peer(1, { recv: { cmpctblock: 5000 } })], 2_000_000);
  const after = [peer(1, { recv: { cmpctblock: 9000 } })];
  assert.deepEqual(classify(before, after), { kind: 'mempool', missingBytes: 0, askedPeers: [] });
});

test('getblocktxn going out means Core asked; blocktxn coming back is what was missing', () => {
  const before = snapshot([peer(1, { recv: { cmpctblock: 5000 } }), peer(2)], 2_000_000);
  const after = [
    peer(1, { sent: { getblocktxn: 60 }, recv: { cmpctblock: 9000, blocktxn: 24 + 38000 } }),
    peer(2, { recv: { cmpctblock: 4000 } }), // a low-bandwidth copy, nothing asked of it
  ];
  const r = classify(before, after);
  assert.equal(r.kind, 'asked');
  assert.equal(r.missingBytes, 38000);
  assert.deepEqual(r.askedPeers, ['10.0.0.1:8333']);
});

test('two peers asked for the same transactions count once: the largest answer', () => {
  const before = snapshot([peer(1), peer(2)], 2_000_000);
  const after = [
    peer(1, { sent: { getblocktxn: 60 }, recv: { cmpctblock: 9000, blocktxn: HEADER_BYTES + 40000 } }),
    peer(2, { sent: { getblocktxn: 60 }, recv: { cmpctblock: 9000, blocktxn: HEADER_BYTES + 39000 } }),
  ];
  const r = classify(before, after);
  assert.equal(r.missingBytes, 40000);
  assert.deepEqual(r.askedPeers, ['10.0.0.1:8333', '10.0.0.2:8333']);
});

test('a block downloaded whole, with no compact block, is told apart', () => {
  const before = snapshot([peer(1)], 2_000_000);
  assert.equal(classify(before, [peer(1, { recv: { block: 1_500_000 } })]).kind, 'full');
});

// Crash test, 23.12.2026: conntime is in whole seconds, so a peer that came
// 700 ms after the snapshot reads as 300 ms older than it - and after a clock
// set back, by hours. It brought the block and was left out.
test('a peer newer than the snapshot counts, whatever its conntime says', () => {
  const at = 2_000_300;
  for (const conntime of [2000, 2000 - 7200]) {
    const after = [
      peer(1, { recv: { cmpctblock: 4000 } }),
      peer(2, { conntime, sent: { getblocktxn: 60 }, recv: { cmpctblock: 9000, blocktxn: HEADER_BYTES + 500 } }),
    ];
    assert.deepEqual(classify(snapshot([peer(1)], at), after), { kind: 'asked', missingBytes: 500, askedPeers: ['10.0.0.2:8333'] });
  }
  // An older one missing from the snapshot stays unknown.
  assert.equal(classify(snapshot([peer(3)], at), [peer(3), peer(2, { sent: { getblocktxn: 60 }, recv: { blocktxn: 900 } })]), null);
});

// Block 975049: Core's log said rebuilt from the mempool, nothing requested;
// a peer had pushed the whole block unasked, and the counters said "full".
// Block 975133 the same, with the whole block from a peer that had also sent
// a compact block - so beside any compact block, a whole block never counts.
test('a whole block beside a compact block does not count, whoever sent it', () => {
  const before = snapshot([peer(1), peer(2)], 2_000_000);
  const pushed = { subver: '/Satoshi:23.0.0/', connectionType: 'inbound', bytes: 1_500_000 };
  for (const after of [
    [peer(1, { recv: { cmpctblock: 9000 } }), peer(2, { recv: { block: 1_500_000 } })],
    [peer(1, { recv: { cmpctblock: 9000 } }), peer(2, { recv: { cmpctblock: 9000, block: 1_500_000 } })],
  ]) {
    after[1].subver = pushed.subver;
    after[1].connection_type = pushed.connectionType;
    assert.deepEqual(classify(before, after), { kind: 'mempool', missingBytes: 0, askedPeers: [], ignoredWholeBlocks: [pushed] });
  }
  const asked = [
    peer(1, { sent: { getblocktxn: 60 }, recv: { cmpctblock: 9000, blocktxn: HEADER_BYTES + 800, block: 1_500_000 } }),
    peer(2, { recv: { block: 1_500_000 } }),
  ];
  const r = classify(before, asked);
  assert.equal(r.kind, 'asked', 'not "unclear" any more: Core asked, and that is what the log showed');
  assert.equal(r.missingBytes, 800);
  assert.equal(r.ignoredWholeBlocks.length, 2);
});

// Found by an outside review: a late blocktxn for the block before and a
// whole block from another peer read as "asked", with the previous block's
// bytes on this one. The counters cannot tell that from a rebuild that failed
// after asking, so it is neither.
test('asked and a whole block with no compact block is unclear, with no bytes put on the block', () => {
  const before = snapshot([peer(1), peer(2)], 2_000_000);
  const after = [
    peer(1, { sent: { getblocktxn: 60 }, recv: { blocktxn: HEADER_BYTES + 10000 } }),
    peer(2, { recv: { block: 1_500_000 } }),
  ];
  const r = classify(before, after);
  assert.equal(r.kind, 'unclear');
  assert.equal(r.missingBytes, null);
});

test('without a snapshot of the block before, or with nothing new, it cannot be told', () => {
  assert.equal(classify(null, [peer(1, { recv: { cmpctblock: 1 } })]), null);
  const before = snapshot([peer(1, { recv: { cmpctblock: 5 } })], 2_000_000);
  assert.equal(classify(before, [peer(1, { recv: { cmpctblock: 5 } })]), null);
});

test('a connection opened since counts from zero; an older one missing from the snapshot is left out', () => {
  const before = snapshot([], 2_000_000);
  const fresh = peer(7, { conntime: 2_100, sent: { getblocktxn: 40 }, recv: { blocktxn: HEADER_BYTES + 100 } });
  assert.equal(classify(before, [fresh]).kind, 'asked');
  const old = peer(8, { conntime: 1_000, sent: { getblocktxn: 40 }, recv: { blocktxn: 900 } });
  assert.equal(classify(before, [old]), null);
});

test('the counters at the start tell the first block; a block that came first is not overwritten', async () => {
  const rpc = require('../src/lib/rpc');
  const saved = { getPeerInfo: rpc.getPeerInfo, getBlockchainInfo: rpc.getBlockchainInfo };
  rpc.getPeerInfo = async () => [peer(1, { recv: { cmpctblock: 100 } })];
  rpc.getBlockchainInfo = async () => ({ blocks: 49 });
  try {
    await relay.takeStartSnapshot(1_500_000);
    const p = [peer(1, { recv: { cmpctblock: 200 } })];
    assert.equal(relay.reconstructionOf(p, { height: 50 }, 1_600_000).kind, 'mempool');
    // The snapshot of block 50 is newer than anything the start could bring.
    await relay.takeStartSnapshot(1_700_000);
    const p51 = [peer(1, { recv: { cmpctblock: 300 } })];
    assert.equal(relay.reconstructionOf(p51, { height: 51 }, 1_800_000).kind, 'mempool');
  } finally {
    Object.assign(rpc, saved);
  }
});

test('only the snapshot of the block right before is compared with', () => {
  const p0 = [peer(1, { recv: { cmpctblock: 100 } })];
  relay.reconstructionOf(p0, { height: 100 }, 2_000_000);
  const p1 = [peer(1, { recv: { cmpctblock: 200 } })];
  assert.equal(relay.reconstructionOf(p1, { height: 101 }, 2_600_000).kind, 'mempool');
  // 102 never came: 103 is not compared with 101.
  const p3 = [peer(1, { recv: { cmpctblock: 400 } })];
  assert.equal(relay.reconstructionOf(p3, { height: 103 }, 3_800_000), null);
  // Without a header the height is unknown, and so is the next comparison.
  assert.equal(relay.reconstructionOf(p3, null, 4_000_000), null);
  assert.equal(relay.reconstructionOf(p3, { height: 104 }, 4_100_000), null);
});

test('the block size comes from the getblock the pool attribution reads anyway', async () => {
  const rpc = require('../src/lib/rpc');
  const saved = { getBlock: rpc.getBlock, getRawTransaction: rpc.getRawTransaction };
  rpc.getBlock = async () => ({ size: 1_163_355, tx: ['cb'] });
  rpc.getRawTransaction = async () => ({ vin: [{ coinbase: '' }], vout: [] });
  try {
    const { lastInsertRowid } = db.instance
      .prepare(`INSERT INTO relay_race (block_hash, detected_at) VALUES ('sized', 1)`).run();
    await relay.attributePool(lastInsertRowid, 'sized');
    assert.equal(db.instance.prepare(`SELECT block_size AS s FROM relay_race WHERE id = ?`).get(lastInsertRowid).s, 1_163_355);
  } finally {
    Object.assign(rpc, saved);
  }
});

test('the last hundred blocks: of those, the ones that could be told', () => {
  db.instance.prepare(`DELETE FROM relay_observation`).run();
  db.instance.prepare(`DELETE FROM relay_race`).run();
  const add = (i, recon, bytes) => db.instance
    .prepare(`INSERT INTO relay_race (block_hash, detected_at, recon, recon_missing_bytes) VALUES (?, ?, ?, ?)`)
    .run(`l${i}`, 1_000 + i, recon, bytes);
  assert.equal(blocks.reconstructionLast(), null);
  add(0, 'asked', 999999); // falls out of the window below
  for (let i = 1; i <= 97; i++) add(i, 'mempool', 0);
  add(98, 'asked', 20000);
  add(99, null, null); // not told
  add(100, 'asked', 40000);
  assert.deepEqual(blocks.reconstructionLast(), { blocks: 99, mempool: 97, asked: 2, full: 0, askedAvgBytes: 30000, askedPingMs: null });
  assert.equal(blocks.reconstructionLast(3).blocks, 2);
});

test('an unclear block is left out of the shares, like one that was not told', () => {
  db.instance.prepare(`DELETE FROM relay_observation`).run();
  db.instance.prepare(`DELETE FROM relay_race`).run();
  const add = (i, recon, bytes) => db.instance
    .prepare(`INSERT INTO relay_race (block_hash, detected_at, recon, recon_missing_bytes) VALUES (?, ?, ?, ?)`)
    .run(`u${i}`, Date.now() - 1000 + i, recon, bytes);
  add(1, 'mempool', 0);
  add(2, 'asked', 20000);
  add(3, 'unclear', null);
  assert.deepEqual(blocks.reconstructionLast(), { blocks: 2, mempool: 1, asked: 1, full: 0, askedAvgBytes: 20000, askedPingMs: null });
});

// 03.12.2026: what asking cost is one round trip to the peer that sent the
// block - its ping, median over the asked blocks, only with enough of them.
test('asking costs the sending peer\'s ping, median over the asked blocks', () => {
  db.instance.prepare(`DELETE FROM relay_observation`).run();
  db.instance.prepare(`DELETE FROM relay_race`).run();
  const add = (i, recon, ping) => db.instance
    .prepare(`INSERT INTO relay_race (block_hash, detected_at, recon, recon_missing_bytes, first_ping_ms) VALUES (?, ?, ?, ?, ?)`)
    .run(`ap${String(i).padStart(3, '0')}`, 10_000_000 + i * 1000, recon, recon === 'asked' ? 5000 : 0, ping);
  for (let i = 0; i < 4; i++) add(i, 'asked', 10 + i);
  for (let i = 4; i < 30; i++) add(i, 'mempool', 90);
  // Four asked blocks are too few to say.
  assert.equal(blocks.reconstructionLast().askedPingMs, null);
  add(30, 'asked', 40);
  assert.equal(blocks.reconstructionLast().askedPingMs, 12, 'median of 10, 11, 12, 13, 40 - the mempool blocks\' pings do not count');
});

// Review G5 (15.11.2026): the first of two blocks moments apart can finish
// last; its older snapshot replaced the newer, and the block after was then
// compared with neither.
test('a late block does not replace the snapshot of a newer one', () => {
  relay.reconstructionOf([peer(1, { recv: { cmpctblock: 100 } })], { height: 300 }, 5_000_000);
  relay.reconstructionOf([peer(1, { recv: { cmpctblock: 300 } })], { height: 302 }, 5_100_000);
  // 301's questions come back after 302's.
  relay.reconstructionOf([peer(1, { recv: { cmpctblock: 200 } })], { height: 301 }, 5_050_000);
  assert.equal(relay.reconstructionOf([peer(1, { recv: { cmpctblock: 400 } })], { height: 303 }, 5_700_000).kind, 'mempool');
});

test('asked, and no answer came: unclear, not "asked 0 bytes" (R-0712-06)', () => {
  const { snapshot, classify } = require('../src/lib/reconstruction');
  const before = snapshot([{ id: 1, addr: '203.0.113.1:8333', conntime: 1, bytessent_per_msg: {}, bytesrecv_per_msg: {} }], 2000);
  const after = [{ id: 1, addr: '203.0.113.1:8333', conntime: 1, bytessent_per_msg: { getblocktxn: 60 }, bytesrecv_per_msg: { cmpctblock: 20000, block: 1500000 } }];
  const r = classify(before, after);
  assert.equal(r.kind, 'unclear');
  assert.equal(r.missingBytes, null);
});
