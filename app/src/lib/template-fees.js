'use strict';

// What a higher blockmintxfee would have left in a block template.
//
// Every transaction in Core's getblocktemplate reply ends the same way
// (src/rpc/mining.cpp, Core 32.1): ..."depends":[...],"fee":N,"sigops":N,
// "weight":N}. rpc.timeCall hands over each chunk of the reply, and once it
// is complete that tail is read out of them; the rest, the transactions'
// hex, is dropped with the chunks.
//
// From those, per block, how many transactions and how many sats of fees the
// template would carry at each fee rate in RATES: what the blockmintxfee
// advice weighs against how long the own pool takes for each transaction
// (lib/fee-advice.js). Only upward from the node's own setting: what lies
// below it never reaches the template, so every rate under it reads the same
// as the whole template.

// sat/vB. Core's default is 0.001 (since v30); the rest is where a setting
// is worth comparing.
const RATES = [0.001, 0.01, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.5, 0.75, 1, 1.5, 2, 3, 5];

const TAIL = /"depends":\[([0-9,]*)\],"fee":(\d+),"sigops":\d+,"weight":(\d+)}/g;
// Longer than any tail above can be: a match that starts in the last KEEP
// bytes of a chunk is looked for again once the next chunk is there.
const KEEP = 4096;
// A full block's template is a few megabytes of hex; past this the reply is
// not one, and nothing more is kept (R-0312-02).
const MAX_BYTES = 32 * 1024 * 1024;
// Which block the template builds on: stored with a block only when it is
// that block (R-0312-02: a quick successor gave block A the fees of B).
const PREV = /"previousblockhash":"([0-9a-fA-F]{64})"/;

// The chunks are only kept while the reply streams in and read afterwards:
// read on the way, the work would land inside the template time the clock is
// measuring. A few megabytes for a moment, then gone.
function scanner() {
  const chunks = [];
  let bytes = 0;
  let over = false;
  let txs = null;
  let prev = null;
  const read = () => {
    const out = [];
    let tail = '';
    for (const chunk of chunks) {
      const s = tail + chunk.toString('latin1');
      if (!prev) { const p = PREV.exec(s); if (p) prev = p[1].toLowerCase(); }
      let end = 0;
      TAIL.lastIndex = 0;
      for (let m = TAIL.exec(s); m; m = TAIL.exec(s)) {
        out.push({
          deps: m[1] ? m[1].split(',').map(Number) : [],
          fee: Number(m[2]),
          vsize: Math.ceil(Number(m[3]) / 4),
        });
        end = TAIL.lastIndex;
      }
      tail = s.slice(Math.max(end, s.length - KEEP));
    }
    chunks.length = 0;
    return out;
  };
  return {
    feed: (chunk) => {
      if (over) return;
      bytes += chunk.length;
      if (bytes > MAX_BYTES) { over = true; chunks.length = 0; return; }
      chunks.push(chunk);
    },
    // Too big: no transactions, so the count check leaves the fees out.
    txs: () => { if (!txs) txs = over ? [] : read(); return txs; },
    prev: () => { if (!txs) txs = over ? [] : read(); return prev; },
  };
}

// For each rate: [rate, transactions, fees in sats] - what Core would put in
// the template with that blockmintxfee. Core picks the best package first (a
// transaction with what it still needs), then values every package again
// without what is already in, and stops at the first one below the rate
// (miner.cpp: "Everything else we might consider has a lower feerate"). The
// order does not depend on the rate, so it is worked out once and each rate
// takes its share of it. A parent paid for by one child is in already when
// its second child is weighed: that child then counts alone (R-0312-03: the
// parent was charged to each child, and with a real Core 32.1 a 2,000 and a
// 600 sat child of one parent came out 2 transactions and 2,100 sat instead
// of 3 and 2,700). Close to Core 32's cluster chunks, not the same in every
// case.
function summarize(txs, rates = RATES) {
  const n = txs.length;
  // depends counts from 1: the coinbase is 0 and not in the list.
  const anc = txs.map(() => null);
  const kids = txs.map(() => []);
  for (let i = 0; i < n; i += 1) {
    const set = new Set();
    for (const d of txs[i].deps) {
      const p = d - 1;
      if (p < 0 || p >= i) continue;
      set.add(p);
      for (const a of anc[p]) set.add(a);
    }
    anc[i] = set;
  }
  const desc = txs.map(() => []);
  for (let i = 0; i < n; i += 1) for (const a of anc[i]) desc[a].push(i);
  // Each one's package: itself and its ancestors not yet picked.
  const fee = new Array(n);
  const size = new Array(n);
  for (let i = 0; i < n; i += 1) {
    fee[i] = txs[i].fee;
    size[i] = txs[i].vsize;
    for (const a of anc[i]) { fee[i] += txs[a].fee; size[i] += txs[a].vsize; }
  }
  const rateOf = (i) => (size[i] > 0 ? fee[i] / size[i] : 0);
  // A max-heap of [rate, index, version]; stale entries are skipped.
  const version = new Array(n).fill(0);
  const heap = [];
  const up = (k) => { while (k > 0) { const p = (k - 1) >> 1; if (heap[p][0] >= heap[k][0]) break; [heap[p], heap[k]] = [heap[k], heap[p]]; k = p; } };
  const down = (k) => {
    for (;;) {
      const l = 2 * k + 1; const r = l + 1; let m = k;
      if (l < heap.length && heap[l][0] > heap[m][0]) m = l;
      if (r < heap.length && heap[r][0] > heap[m][0]) m = r;
      if (m === k) break;
      [heap[m], heap[k]] = [heap[k], heap[m]]; k = m;
    }
  };
  const push = (i) => { heap.push([rateOf(i), i, version[i]]); up(heap.length - 1); };
  const pop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; down(0); } return top; };
  for (let i = 0; i < n; i += 1) push(i);
  const picked = new Uint8Array(n);
  // The packages in the order picked: [rate when picked, transactions, sats].
  const order = [];
  while (heap.length) {
    const [rate, i, v] = pop();
    if (picked[i] || v !== version[i]) continue;
    const pkg = [...anc[i]].filter((a) => !picked[a]);
    pkg.push(i);
    let sats = 0;
    for (const t of pkg) { picked[t] = 1; sats += txs[t].fee; }
    order.push([rate, pkg.length, sats]);
    for (const t of pkg) {
      for (const d of desc[t]) {
        if (picked[d]) continue;
        fee[d] -= txs[t].fee;
        size[d] -= txs[t].vsize;
        version[d] += 1;
        push(d);
      }
    }
  }
  return rates.map((r) => {
    let count = 0;
    let fees = 0;
    for (const [rate, k, sats] of order) {
      if (rate < r) break;
      count += k;
      fees += sats;
    }
    return [r, count, fees];
  });
}

module.exports = { RATES, scanner, summarize };
