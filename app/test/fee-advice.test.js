'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const tf = require('../src/lib/template-fees');
const fa = require('../src/lib/fee-advice');

// A template as Core 32 writes it: per transaction data, txid, hash, depends,
// fee, sigops, weight - in that order, no spaces.
function template(txs) {
  const body = txs.map((t) => `{"data":"${'ab'.repeat(40)}","txid":"t","hash":"h","depends":[${(t.deps || []).join(',')}],"fee":${t.fee},"sigops":4,"weight":${t.vsize * 4}}`).join(',');
  return Buffer.from(`{"result":{"version":536870912,"transactions":[${body}],"coinbasevalue":312500000},"error":null,"id":1}`);
}

test('every transaction is read, however the reply is cut into chunks', () => {
  const txs = [];
  for (let i = 0; i < 300; i++) txs.push({ fee: 1000 + i, vsize: 141 + (i % 7) });
  const buf = template(txs);
  for (const size of [1, 7, 64, 1000, buf.length]) {
    const s = tf.scanner();
    for (let o = 0; o < buf.length; o += size) s.feed(buf.subarray(o, o + size));
    const got = s.txs();
    assert.equal(got.length, 300, `chunks of ${size}`);
    assert.deepEqual(got[299], { deps: [], fee: 1299, vsize: 146 });
  }
});

test('a child paying for its parent keeps both, and a dropped parent takes its child', () => {
  const txs = [
    { fee: 10, vsize: 100 },              // 1: 0.1 sat/vB alone
    { fee: 990, vsize: 100, deps: [1] },  // 2: pays for 1, package 5 sat/vB
    { fee: 10, vsize: 100 },              // 3: 0.1 alone
    { fee: 10, vsize: 100, deps: [3] },   // 4: package 0.1
    { fee: 300, vsize: 100 },             // 5: 3 sat/vB
  ];
  const s = tf.scanner();
  s.feed(template(txs));
  const [[, nAll, all], [, n1, f1], [, n4, f4]] = tf.summarize(s.txs(), [0.1, 1, 4]);
  assert.deepEqual([nAll, all], [5, 1320]);
  assert.deepEqual([n1, f1], [3, 1300]);  // 3 and 4 go, 1 stays for 2
  assert.deepEqual([n4, f4], [2, 1000]);  // 5 goes, the package of 1 and 2 stays
});

// Blocks whose own pool needs perTx ms per transaction: from 0.5 sat/vB up
// only 1,500 of them are left, from 2 sat/vB 200, and below 0.5 the whole
// template (the cheap ones pay cheapFees sats each).
function blocks({ perTx, cheapFees }) {
  const rows = [];
  for (let i = 0; i < 60; i++) {
    const tx = 2000 + (i % 6) * 1000;
    const kept = 1500;
    rows.push({
      height: 930_000 + i,
      tx,
      lag: 100 + tx * perTx,
      fees: tf.RATES.map((r) => (r < 0.5 ? [r, tx, 3_000_000 + (tx - kept) * cheapFees] : r < 2 ? [r, kept, 3_000_000] : [r, 200, 400_000])),
    });
  }
  return rows;
}

test('a slow pool and cheap transactions: a higher rate is advised', () => {
  const a = fa.advise(blocks({ perTx: 0.1, cheapFees: 20 }));
  assert.equal(a.state, 'ok');
  assert.equal(a.best, 0.5);
  assert.equal(a.lo, 0.5);
  assert.equal(a.hi, 1.5, 'up to 1.5 the same is left');
  assert.equal(a.bestTx, 1500);
  assert.ok(a.savedMs > 100, `saved ${a.savedMs}`);
});

test('a fast pool: the time saved is worth less than the fees, keep it', () => {
  assert.equal(fa.advise(blocks({ perTx: 0.001, cheapFees: 20 })).state, 'keep');
});

test('too few blocks, or all of one size: no advice', () => {
  assert.deepEqual(fa.advise(blocks({ perTx: 0.1, cheapFees: 20 }).slice(0, 49)), { state: 'few', blocks: 49, need: 50 });
  const same = blocks({ perTx: 0.1, cheapFees: 20 }).map((r) => ({ ...r, tx: 5000 }));
  assert.equal(fa.advise(same).state, 'sizes');
});

test('the time per transaction is learned from this node: never sooner with more', () => {
  const lag = fa.lagModel([
    ...Array.from({ length: 20 }, (_, i) => ({ tx: 1000 + i, lag: 130 })),
    ...Array.from({ length: 20 }, (_, i) => ({ tx: 5000 + i, lag: 120 })),
    ...Array.from({ length: 20 }, (_, i) => ({ tx: 8000 + i, lag: 750 })),
  ]);
  assert.ok(lag(5000) >= lag(1000));
  assert.equal(lag(100), lag(1000)); // flat below what was seen
  assert.ok(lag(8010) > 700);
});

test('a block stored with other rates is left out, not compared rate for rate', () => {
  const rows = blocks({ perTx: 0.1, cheapFees: 20 });
  rows[0].fees = rows[0].fees.slice(1);
  assert.equal(fa.advise(rows).blocks, 59);
});
