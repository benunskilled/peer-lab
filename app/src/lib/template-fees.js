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

// For each rate: [rate, transactions, fees in sats]. Core builds a block by
// packages (a transaction with what it spends), so a cheap parent stays in
// when its child pays for both, and a child goes with its parent. Here a
// transaction stays when the package of it and its ancestors pays the rate,
// and with it everything it spends - close to Core, not exact (Core 32 sorts
// by cluster chunks), and good enough to say which rate is worth it.
function summarize(txs, rates = RATES) {
  // depends counts from 1: the coinbase is 0 and not in the list.
  const anc = txs.map(() => null);
  const rate = new Array(txs.length);
  for (let i = 0; i < txs.length; i += 1) {
    const set = new Set();
    for (const d of txs[i].deps) {
      const p = d - 1;
      if (p < 0 || p >= i) continue;
      set.add(p);
      for (const a of anc[p]) set.add(a);
    }
    anc[i] = set;
    let fee = txs[i].fee;
    let vsize = txs[i].vsize;
    for (const a of set) { fee += txs[a].fee; vsize += txs[a].vsize; }
    rate[i] = vsize > 0 ? fee / vsize : 0;
  }
  return rates.map((r) => {
    const keep = new Uint8Array(txs.length);
    let n = 0;
    let fees = 0;
    for (let i = txs.length - 1; i >= 0; i -= 1) {
      if (!keep[i] && rate[i] < r) continue;
      if (!keep[i]) keep[i] = 1;
      for (const a of anc[i]) keep[a] = 1;
    }
    for (let i = 0; i < txs.length; i += 1) if (keep[i]) { n += 1; fees += txs[i].fee; }
    return [r, n, fees];
  });
}

module.exports = { RATES, scanner, summarize };
