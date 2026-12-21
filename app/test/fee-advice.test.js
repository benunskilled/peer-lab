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

test('a parent paid for by one child is in when its second child is weighed, as in Core', () => {
  // R-0312-03, checked there against a real Core 32.1: a 100 sat parent and
  // children paying 2,000 and 600 sats. At 5 sat/vB Core took all three.
  const txs = [
    { fee: 100, vsize: 100 },               // 1: the parent
    { fee: 2000, vsize: 100, deps: [1] },   // 2: pays for both, 10.5 sat/vB
    { fee: 600, vsize: 100, deps: [1] },    // 3: 6 sat/vB once the parent is in
  ];
  const s = tf.scanner();
  s.feed(template(txs));
  const [[, nAll, all], [, n5, f5], [, n7, f7]] = tf.summarize(s.txs(), [0.1, 5, 7]);
  assert.deepEqual([nAll, all], [3, 2700]);
  assert.deepEqual([n5, f5], [3, 2700]);
  assert.deepEqual([n7, f7], [2, 2100], 'at 7 the second child stays out');
});

test('a full template is summed quickly', () => {
  // Eight thousand transactions, some in chains, fifteen rates.
  const txs = [];
  for (let i = 0; i < 8000; i++) txs.push({ fee: 10 + (i % 50) * 7, vsize: 100 + (i % 9), deps: i % 10 === 0 && i > 0 ? [i] : [] });
  const t0 = Date.now();
  const out = tf.summarize(txs.map((t) => ({ ...t, deps: t.deps })));
  assert.equal(out.length, tf.RATES.length);
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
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

test('every number behind the advice is there, and they add up', () => {
  const a = fa.advise(blocks({ perTx: 0.1, cheapFees: 20 }));
  // One row per rate that leaves something out: whole, 1,500 kept, 200 kept.
  assert.deepEqual(a.table.map((r) => [r.rate, r.tx]), [[0.001, 5000], [0.5, 1500], [2, 200]]);
  assert.equal(a.table[0].savedMs, 0);
  assert.equal(a.table[1].savedMs, a.savedMs);
  // The fees left out: on average (4,500 - 1,500) * 20 sats per block.
  assert.equal(a.lostSats, 60_000);
  assert.equal(a.worthSats - a.lostSats, a.table[1].net, 'worth less lost is the gain');
  assert.ok(a.table[2].net < a.table[1].net, 'cutting to 200 costs more than it saves');
  assert.deepEqual([a.smallest, a.largest], [2000, 7000]);
  // 3.125 BTC plus 3 million fees and on average 3,000 cheap ones at 20 sats, over 600 s.
  assert.equal(a.secondSats, Math.round((312_500_000 + 3_000_000 + 60_000) / 600));
  const keep = fa.advise(blocks({ perTx: 0.001, cheapFees: 20 }));
  assert.equal(keep.table.length, 3, 'the numbers come with "keep" too');
});

test('the advised rate always has its row, and its ms and sats agree', () => {
  // From 1 sat/vB one block in six loses a few more: the median stays, the
  // gain does not (review).
  const rows = [];
  for (let i = 0; i < 60; i++) {
    const tx = 2000 + (i % 6) * 1000;
    const few = i % 6 === 5;
    rows.push({ height: 930_000 + i, tx, lag: 100 + tx * 0.1,
      fees: tf.RATES.map((r) => (r < 0.5 ? [r, tx, 3_000_000 + (tx - 1500) * 20]
        : r < 1 ? [r, Math.min(tx, 4000), 3_000_000]
          : r < 3 ? [r, few ? 3000 : Math.min(tx, 4000), few ? 2_999_000 : 3_000_000]
            : [r, 200, 400_000])) });
  }
  const a = fa.advise(rows);
  assert.equal(a.state, 'ok');
  const row = a.table.find((r) => r.rate === a.best);
  assert.ok(row, `row for ${a.best}`);
  assert.equal(row.savedMs, a.savedMs);
  assert.equal(a.worthSats - a.lostSats, row.net);
  // ms / 600,000 of the reward (3.125 BTC plus about 3 million fees), within rounding.
  const byRule = (a.savedMs / 600_000) * (312_500_000 + 3_000_000);
  assert.ok(Math.abs(a.worthSats - byRule) / byRule < 0.02, `${a.worthSats} vs ${byRule}`);
});

test('"keep" says why: worse, or too little to restart for', () => {
  assert.equal(fa.advise(blocks({ perTx: 0.001, cheapFees: 20 })).why, 'worse');
  // Next to no cheap fees, a tiny time gain: a plus, but under 20 ms.
  const small = fa.advise(blocks({ perTx: 0.000002, cheapFees: 0 }));
  assert.equal(small.state, 'keep');
  assert.equal(small.why, 'small');
  assert.ok(small.table.some((r) => r.net > 0));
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

test('only blocks built with today\'s blockmintxfee count; unknown ones count along', () => {
  // Newest first: 20 at 2 sat/vB now, 20 unknown, then 30 at 0.1 and 20 more
  // unknown - built before the 0.1 ones, so not at 2 either (review).
  const rows = blocks({ perTx: 0.1, cheapFees: 20 });
  const all = [...rows.slice(0, 20).map((r) => ({ ...r, minfee: 2 })), ...rows.slice(0, 20), ...rows.slice(20, 50).map((r) => ({ ...r, minfee: 0.1 })), ...rows.slice(0, 20)];
  const a = fa.advise(all);
  assert.equal(a.state, 'few', 'the count stops at the 0.1 blocks');
  assert.equal(a.blocks, 40, '20 at 2 sat/vB and the 20 unknown after the change');
  assert.equal(a.minfee, 2);
  // Without any setting stored (Core before 30): as before, no minfee.
  const old = fa.advise(rows);
  assert.equal(old.state, 'ok');
  assert.equal('minfee' in old, false);
});

test('the scanner names the block the template builds on, and gives up past its size limit', () => {
  const s = tf.scanner();
  const prev = 'AB'.repeat(32);
  s.feed(Buffer.from(`{"result":{"previousblockhash":"${prev}","transactions":[`));
  s.feed(Buffer.from('{"data":"00","txid":"t","hash":"h","depends":[],"fee":100,"sigops":4,"weight":400}]}}'));
  assert.equal(s.prev(), prev.toLowerCase());
  assert.equal(s.txs().length, 1);
  const big = tf.scanner();
  for (let i = 0; i < 33; i++) big.feed(Buffer.alloc(1024 * 1024, 0x20));
  assert.deepEqual(big.txs(), [], 'too big: nothing, so the count check drops the fees');
});

test('today\'s setting comes from the node, not from the newest block the pool raced', () => {
  // The pool had no job for the newest blocks, built at 2 sat/vB after a
  // change: the rows at 0.001 are not today's (R-0312-03).
  const rows = blocks({ perTx: 0.1, cheapFees: 20 }).map((r) => ({ ...r, minfee: 0.001 }));
  const a = fa.advise(rows, { minfee: 2 });
  assert.equal(a.state, 'few');
  assert.equal(a.blocks, 0);
  assert.equal(a.minfee, 2);
});

test('R-0912-07: only a rate above today\'s setting is advised, and a too small saving is passed over first', () => {
  const rows = blocks({ perTx: 0.1, cheapFees: 20 });
  const at1 = fa.advise(rows, { minfee: 1 });
  assert.equal(at1.state, 'ok');
  assert.ok(at1.best > 1 && at1.lo > 1, `advised ${at1.lo}-${at1.best}, at a setting of 1`);
  // From 2 sat/vB only rates that cut deeper are left, and they lose more.
  assert.equal(fa.advise(rows, { minfee: 2 }).why, 'worse');
  // The best gain saves under 20 ms; a rate that saves more still pays: that one.
  const mixed = [];
  for (let i = 0; i < 60; i++) {
    const tx = 2000 + (i % 6) * 1000;
    mixed.push({ height: 930_000 + i, tx, lag: 100 + tx * 0.095,
      fees: tf.RATES.map((r) => (r < 0.5 ? [r, tx, 3_000_000] : r < 2 ? [r, tx - 200, 3_000_000] : [r, tx - 300, 2_993_000])) });
  }
  const m = fa.advise(mixed);
  const half = m.table.find((r) => r.rate === 0.5);
  assert.ok(half.savedMs < 20 && half.net > m.table.find((r) => r.rate === 2).net, 'the best gain is the small saving');
  assert.equal(m.state, 'ok');
  assert.ok(m.savedMs >= 20, `saved ${m.savedMs}`);
  assert.equal(m.best, 2);
});

test('review 13.12.2026: a dip is pooled with its neighbour, not lifted to the bump before it', () => {
  // 60 points in six groups: 100, 300, 100, 100, 100, 100 ms. A running
  // maximum made it 100, 300, 300, 300, 300, 300; pooled it is level.
  const pts = [];
  for (let g = 0; g < 6; g += 1) for (let i = 0; i < 10; i += 1) pts.push({ tx: 1000 * (g + 1) + i, lag: g === 1 ? 300 : 100 });
  const lag = fa.lagModel(pts);
  assert.ok(lag(6005) < 200, `after the bump ${lag(6005)}`);
  assert.ok(lag(6005) >= lag(1005), 'still never sooner with more');
});

test('review 13.12.2026: lags that have nothing to do with size give no advice', () => {
  // The same blocks as the slow pool, but the lag is noise around 600 ms.
  let s = 7;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  let asked = 0;
  for (let k = 0; k < 20; k += 1) {
    const rows = blocks({ perTx: 0.1, cheapFees: 1 }).map((r) => ({ ...r, lag: 400 + rnd() * 400 }));
    const a = fa.advise(rows);
    if (a.state === 'ok') asked += 1;
    else assert.equal(a.state, 'keep');
  }
  assert.ok(asked <= 3, `advised on noise ${asked} of 20 times`); // before: 14 of 20
  // Real size-bound lag with the same noise on top is still found.
  const real = blocks({ perTx: 0.1, cheapFees: 20 }).map((r) => ({ ...r, lag: r.lag + rnd() * 100 }));
  assert.equal(fa.advise(real).state, 'ok');
});

// The page shows "From the last N blocks." only under the full window: its
// number must be the one the advice looks at (21.12.2026).
test('the page knows the window the advice looks at', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/dashboard/public/app.js'), 'utf8');
  const m = /const FEE_WINDOW = (\d+);/.exec(src);
  assert.ok(m, 'FEE_WINDOW in app.js');
  assert.equal(Number(m[1]), require('../src/lib/fee-advice').WINDOW);
});
