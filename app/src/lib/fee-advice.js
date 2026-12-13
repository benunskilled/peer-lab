'use strict';

const { canonical } = require('./prevhash');
const { RATES } = require('./template-fees');

// Which blockmintxfee suits the pool app on this node, from this node's own
// blocks.
//
// A bigger template earns more fees, and costs time: the own pool sends its
// miner new work only after Core built the template and the pool went through
// every transaction in it. Until then the miner works on the old block, and
// that work is lost. Each millisecond costs about ms / 600 000 of a block's
// reward. So for every recent block: the fees the template would carry at a
// higher rate (lib/template-fees.js), against how much sooner the own pool
// would then have sent its job.
//
// How much sooner is learned from this node alone: per block, how long after
// Core announced it the own pool's job came, beside how many transactions the
// template had. A fast machine gets a flat curve and little reason to cut; a
// small one a steep curve. Nothing is taken from anyone else's numbers.

const WINDOW = 200;      // the latest blocks looked at
const MIN_BLOCKS = 50;   // fewer, and there is no advice
const MIN_SPREAD = 1.5;  // the larger templates at least this much the smaller
const MIN_SAVED_MS = 20; // a gain smaller than this is not worth a restart
const NEAR = 0.9;        // rates that get this much of the best gain count too
const BLOCK_MS = 600000;
const EMPTY_MIN = 10;    // blocks with an empty first job before it says so

const NULL_RUNS = 200;   // shuffles the measured saving is held against
const NULL_BEAT = 0.05;  // more of them saving as much, and it is chance

// Medians of tx and lag in groups of similar size, made non-decreasing (more
// transactions never make a job sooner): interpolated between, and flat past
// either end - below the smallest templates seen no gain is assumed.
// Non-decreasing by pooling neighbours that go the wrong way into their
// weighted mean, not by a running maximum (review 13.12.2026): that kept every
// chance bump up and flattened every dip, so even shuffled data rose.
function lagModel(points) {
  const pts = points.slice().sort((a, b) => a.tx - b.tx);
  const groups = Math.max(2, Math.min(6, Math.floor(pts.length / 10)));
  const med = (xs) => { const s = xs.slice().sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const knots = [];
  for (let g = 0; g < groups; g += 1) {
    const part = pts.slice(Math.floor((g * pts.length) / groups), Math.floor(((g + 1) * pts.length) / groups));
    if (!part.length) continue;
    knots.push({ tx: med(part.map((p) => p.tx)), lag: med(part.map((p) => p.lag)), w: part.length });
  }
  const pooled = [];
  for (const k of knots) {
    pooled.push({ lag: k.lag, w: k.w, members: [k] });
    while (pooled.length > 1 && pooled[pooled.length - 2].lag > pooled[pooled.length - 1].lag) {
      const b = pooled.pop();
      const a = pooled.pop();
      pooled.push({ lag: (a.lag * a.w + b.lag * b.w) / (a.w + b.w), w: a.w + b.w, members: a.members.concat(b.members) });
    }
  }
  for (const p of pooled) for (const k of p.members) k.lag = p.lag;
  return (n) => {
    if (n <= knots[0].tx) return knots[0].lag;
    for (let i = 1; i < knots.length; i += 1) {
      const a = knots[i - 1];
      const b = knots[i];
      if (n <= b.tx) return b.tx === a.tx ? b.lag : a.lag + ((b.lag - a.lag) * (n - a.tx)) / (b.tx - a.tx);
    }
    return knots[knots.length - 1].lag;
  };
}

const subsidy = (height) => Math.floor(5e9 / 2 ** Math.floor(height / 210000));
// The template builds on the block it follows: its reward is the next height's
// (R-0912-07: on a halving block it was the old one).
const nextSubsidy = (height) => subsidy(height + 1);

// rows: [{ height, tx, lag, fees: [[rate, n, sats], ...], minfee }], newest
// first (the newest setting is today's). The first entry of fees is the whole
// template.
function advise(rows, { minfee: current } = {}) {
  // Only rows with today's rates, in today's order: a block stored with
  // another list (were RATES ever changed) would be compared rate for rate
  // with the wrong ones.
  const same = (fees) => Array.isArray(fees) && fees.length === RATES.length && fees.every((f, i) => Array.isArray(f) && f[0] === RATES[i]);
  // And only blocks built with the node's blockmintxfee of today (newest
  // first): one built with another setting held other transactions, and would
  // skew the answer after a change (03.12.2026). So the count stops at the
  // newest block built with another one; blocks before the setting was stored
  // (null) count along until then - there is no telling (review).
  // Today's setting from the node's newest block, given by forPool: the
  // newest of these rows can be older, when the pool had no job for the newest
  // blocks (R-0312-03: a lowered setting then still read as the old one).
  const minfee = current !== undefined ? current : rows.map((r) => r.minfee).find((m) => m != null) ?? null;
  const other = minfee == null ? -1 : rows.findIndex((r) => r.minfee != null && Math.abs(r.minfee - minfee) >= 1e-9);
  const since = other < 0 ? rows : rows.slice(0, other);
  const use = since.filter((r) => same(r.fees) && Number.isFinite(r.lag) && r.tx > 0);
  const setting = { need: MIN_BLOCKS, ...(minfee == null ? {} : { minfee }) };
  if (use.length < MIN_BLOCKS) return { state: 'few', blocks: use.length, ...setting };
  const sizes = use.map((r) => r.tx).sort((a, b) => a - b);
  const p10 = sizes[Math.floor(sizes.length * 0.1)];
  const p90 = sizes[Math.floor(sizes.length * 0.9)];
  if (!(p90 >= p10 * MIN_SPREAD)) return { state: 'sizes', blocks: use.length, ...setting };
  const lag = lagModel(use.map((r) => ({ tx: r.tx, lag: r.lag })));
  const rates = use[0].fees.map((f) => f[0]);
  const gain = rates.map(() => 0);
  for (const r of use) {
    // A job seemingly before the block is no time gained (R-0312-01): never
    // more than the whole interval at work.
    const value = (n, sats) => (nextSubsidy(r.height) + sats) * (1 - Math.max(0, lag(n)) / BLOCK_MS);
    const base = value(r.fees[0][1], r.fees[0][2]);
    r.fees.forEach(([, n, sats], i) => { gain[i] += value(n, sats) - base; });
  }
  const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
  // Averaged block by block, like the gain (review): the ms shown and the
  // sats they are worth come from the same blocks.
  const savedRaw = (i) => mean(use.map((r) => Math.max(0, lag(r.fees[0][1])) - Math.max(0, lag(r.fees[i][1]))));
  // Only a rate above today's setting can be advised (R-0912-07: at 1 sat/vB
  // it once said 0.75), and only one that saves the 20 ms worth a restart -
  // checked before the best is picked, unrounded.
  const above = (i) => i > 0 && (minfee == null || rates[i] > minfee + 1e-9);
  const can = (i) => above(i) && savedRaw(i) >= MIN_SAVED_MS;
  let best = 0;
  gain.forEach((g, i) => { if (can(i) && g > gain[best]) best = i; });
  const median = (xs) => xs.slice().sort((a, b) => a - b)[xs.length >> 1];
  const txAt = (i) => median(use.map((r) => r.fees[i][1]));
  const savedAt = (i) => Math.round(savedRaw(i));
  const savedMs = savedAt(best);
  // All the numbers behind it, so the reader can follow it and decide
  // (03.12.2026), per block and on average: the fees a rate leaves out, and
  // what the sooner job is worth - the gain is the one less the other. One
  // row per rate that changes something, the first the whole template; the
  // advised rate always has its row (review).
  // As the table shows it: the difference of its two rounded means, so the
  // tile and the table never differ by a sat (R-0912-07).
  const feesAt = (i) => Math.round(mean(use.map((r) => r.fees[i][2])));
  const lost = (i) => feesAt(0) - feesAt(i);
  const table = [];
  rates.forEach((rate, i) => {
    const row = { rate, tx: txAt(i), fees: feesAt(i), savedMs: savedAt(i), net: Math.round(gain[i] / use.length) };
    const last = table[table.length - 1];
    if (last && i !== best && row.tx === last.tx && row.fees === last.fees) return;
    table.push(row);
  });
  // What one second of a miner on the old block costs on average: 1/600 of
  // the reward, the whole template's fees included - to check the rest by.
  const secondSats = Math.round(mean(use.map((r) => (nextSubsidy(r.height) + r.fees[0][2]) / (BLOCK_MS / 1000))));
  const seen = { smallest: sizes[0], largest: sizes[sizes.length - 1], secondSats, ...setting };
  // Why not: a higher rate loses more than it saves, or saves too little to
  // be worth restarting Core for (review: the text must not contradict a
  // plus in the table).
  if (best === 0 || gain[best] <= 0) {
    // A plus there is, but only from rates that save too little.
    const small = gain.some((g, i) => above(i) && g > 0);
    return { state: 'keep', why: small ? 'small' : 'worse', blocks: use.length, table, ...seen };
  }
  // Could chance alone show this saving (review 13.12.2026)? The same lags
  // shuffled among the same blocks, so size tells nothing: if more than 1 in
  // 20 of those save as much, the measured one is no proof. Seeded by the
  // blocks, so the same blocks always give the same answer.
  const real = savedRaw(best);
  let seed = (use.length * 7919 + use[0].height) >>> 0;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const lags = use.map((r) => r.lag);
  let beat = 0;
  for (let k = 0; k < NULL_RUNS; k += 1) {
    for (let i = lags.length - 1; i > 0; i -= 1) { const j = Math.floor(rnd() * (i + 1)); [lags[i], lags[j]] = [lags[j], lags[i]]; }
    const m = lagModel(use.map((r, i) => ({ tx: r.tx, lag: lags[i] })));
    if (mean(use.map((r) => Math.max(0, m(r.fees[0][1])) - Math.max(0, m(r.fees[best][1])))) >= real) beat += 1;
  }
  if (beat > NULL_BEAT * NULL_RUNS) return { state: 'keep', why: 'noise', blocks: use.length, table, ...seen };
  let lo = best;
  let hi = best;
  while (can(lo - 1) && gain[lo - 1] >= NEAR * gain[best]) lo -= 1;
  while (hi < rates.length - 1 && can(hi + 1) && gain[hi + 1] >= NEAR * gain[best]) hi += 1;
  const lostSats = lost(best);
  return {
    state: 'ok',
    blocks: use.length,
    best: rates[best],
    lo: rates[lo],
    hi: rates[hi],
    tx: txAt(0),
    bestTx: txAt(best),
    savedMs,
    lostSats,
    worthSats: Math.round(gain[best] / use.length) + lostSats,
    table,
    ...seen,
  };
}

// The rows for one pool from the database: its job behind Core's announcement
// on each of the latest blocks whose template was read. A race is found by
// its block the way stratum-auto does it (prevhash.canonical): a pool's
// prevhash is stored in whichever byte order is lowest, not always Core's.
// Cached per pool until the next block (review: it is asked on every poll),
// or until the newest block gets its fees or setting, written a few seconds
// after the row (review: a poll in between kept a stale answer for a block).
const cache = new Map();
function forPool(db, poolId) {
  const last = db.prepare('SELECT id, template_fees IS NOT NULL AS f, template_minfee IS NOT NULL AS m, template_fees_mid IS NOT NULL AS l FROM relay_race ORDER BY id DESC LIMIT 1').get();
  // And the pool's side (review R-1212-05 #10): a race written after the
  // block's template, or "Reset pool history", changes the samples too.
  const side = db.prepare(`SELECT (SELECT MAX(rowid) FROM stratum_observation) AS obs,
      (SELECT value FROM meta WHERE key = 'stratum_reset_at') AS reset`).get();
  // The later fees (template_fees_mid) come five minutes on, always to the
  // newest block: a newer one stops them (relay-profiler readMidFees).
  const head = last ? `${last.id}:${last.f}:${last.m}:${last.l}:${side.obs}:${side.reset}` : '';
  const hit = cache.get(poolId);
  if (hit && hit.head === head) return hit.value;
  const blocks = db.prepare(`
    SELECT block_hash AS hash, block_height AS height, template_tx AS tx, template_fees AS fees, template_fees_mid AS mid, template_minfee AS minfee, detected_at AS at
      FROM relay_race
     WHERE template_fees IS NOT NULL AND block_height IS NOT NULL
       -- Not the blocks from before 12.12.2026 whose template was asked for at
       -- the pool's moment: that can have held the pool up. They are the
       -- ones with a template time; every template since is read after the
       -- pool has its job (relay-profiler readTemplate).
       AND template_ms IS NULL
     ORDER BY id DESC LIMIT ?`).all(WINDOW);
  const job = db.prepare(`
    SELECT s.created_at + o.latency_ms AS at
      FROM stratum_race s JOIN stratum_observation o ON o.race_id = s.id AND o.pool_id = ?
     WHERE s.prevhash = ? AND o.latency_ms IS NOT NULL
       -- Not a coinbase-only first job (review R-1212-05 #6): its time says
       -- nothing about how long the full template took the pool.
       AND (o.with_txs IS NULL OR o.with_txs = 1)`);
  // A pool that sends a coinbase-only job first (review 13.12.2026): the
  // miner is on the new block at once, so a sooner full job only brings the
  // fees in sooner - about 3.5 sat a millisecond, not 520. No advice then.
  const empty = db.prepare(`
    SELECT 1 FROM stratum_race s JOIN stratum_observation o ON o.race_id = s.id AND o.pool_id = ?
     WHERE s.prevhash = ? AND o.with_txs = 0 LIMIT 1`);
  let empties = 0;
  const rows = [];
  for (const b of blocks) {
    if (empty.get(poolId, canonical(b.hash))) { empties += 1; continue; }
    const j = job.get(poolId, canonical(b.hash));
    if (!j) continue;
    let fees = null;
    try { fees = JSON.parse(b.fees); } catch { continue; }
    let mid = null;
    try { mid = b.mid ? JSON.parse(b.mid) : null; } catch { mid = null; }
    const lag = j.at - b.at;
    if (lag > -1000 && lag < 10000) rows.push({ height: b.height, tx: b.tx, lag, fees, mid, minfee: b.minfee });
  }
  // The fees about five minutes on, as a block found then would carry them
  // (review 13.12.2026), once there are enough blocks with them: then only
  // those, every rate's count from the first read (what the pool's job was
  // built from), its sats from the later one. Until then all blocks with the
  // first read's fees - not the two mixed.
  const later = rows.filter((r) => Array.isArray(r.mid) && r.mid.length === r.fees.length && r.mid.every((m, i) => Array.isArray(m) && m[0] === r.fees[i][0]));
  const useRows = later.length >= MIN_BLOCKS
    ? later.map((r) => ({ ...r, fees: r.fees.map(([rate, n], i) => [rate, n, r.mid[i][2]]), mid: undefined }))
    : rows;
  const now = db.prepare('SELECT template_minfee AS m FROM relay_race WHERE template_minfee IS NOT NULL ORDER BY id DESC LIMIT 1').get();
  const value = empties >= EMPTY_MIN && empties >= rows.length
    ? { state: 'empty', blocks: empties + rows.length }
    : advise(useRows, { minfee: now ? now.m : null });
  cache.set(poolId, { head, value });
  return value;
}

module.exports = { advise, forPool, lagModel, MIN_BLOCKS, WINDOW };
