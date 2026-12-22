'use strict';

/**
 * Relay Profiler - the timing-critical core of Peer Lab.
 *
 * Block detection happens EXCLUSIVELY via Bitcoin Core ZMQ `pubhashblock`.
 * There is no RPC polling anywhere on this path. The high-resolution
 * timestamp is captured as the very first statement after the ZMQ message
 * arrives, before any parsing, RPC calls, or DB writes - so RPC/DB latency
 * can never pollute the measurement.
 *
 * Right after the timestamp, exactly one getpeerinfo snapshot is taken.
 * Bitcoin Core's getpeerinfo exposes `last_block`: the unix-second
 * timestamp of the last block received FROM that peer. A peer whose
 * last_block falls within a short window of the ZMQ detection instant is
 * the peer that actually delivered this block to us - that is the "First"
 * signal. Every peer present in the same snapshot is "Eligible" (it was
 * connected and could in principle have delivered the block).
 */

const config = require('./lib/config');
const db = require('./lib/db');
const rpc = require('./lib/rpc');
const health = require('./lib/health');
const processGuard = require('./lib/process-guard');
const hashblock = require('./lib/hashblock-subscriber');
const poolId = require('./lib/pool-id');
const stratumRace = require('./lib/stratum-race-toggle');
const { umbrelPool } = require('./lib/local-pools');
const { isLocalHost } = require('./lib/stratum-auto');
const reconstruction = require('./lib/reconstruction');
const templateFees = require('./lib/template-fees');
const stratumLive = require('./lib/stratum-live');
const { encodings } = require('./lib/prevhash');
const logger = require('./lib/logger').make('relay-profiler');

// A peer counts as "first" if Core recorded a block from it within this
// many ms of our ZMQ-detection instant. last_block has 1s resolution, so
// this must comfortably straddle a second boundary in either direction.
const FIRST_WINDOW_MS = 2500;

/**
 * Did this peer deliver the block we just detected?
 *
 * The window has to tolerate a second boundary landing anywhere inside our
 * millisecond-precision detection instant, since `last_block` only has
 * one-second resolution. The upper bound is tighter than the lower one on
 * purpose: a peer that delivered the block did so *before* we heard about it,
 * so more than a second into the future is a clock artifact, not a delivery.
 *
 * One function because this used to be written out twice - once for the row
 * that goes into the database, once for the log line - and the two drifted:
 * the log's copy had lost the upper bound and could report a higher "first"
 * count than was actually stored.
 *
 * More than one peer can match, but only ever by mistake. Core sets
 * last_block only when the block was new to it (ProcessBlock, `new_block`), so
 * each block is credited to exactly one connection. Two matches mean another
 * block arrived within the window - on the node this was written for, all
 * three cases were the previous block 1.2 to 2.3 s earlier; on one restarted
 * daily it is hundreds, because the first blocks after Core and this app start
 * together slip past isCatchingUp - and one of the two last_blocks belongs to
 * that other block. Which one cannot be told from here, so neither
 * peer is credited: recordRace keeps the block, stores how many matched in
 * first_count, kept for diagnosis.
 *
 * It also barely happens. Measured on a listening node with ~200 peers, over
 * 1,487 recorded races: 1,486 had exactly one peer inside the window, one had
 * two, and none had zero. Re-measured 458 blocks after the first count, the
 * number of multi-first races had not moved at all - still that one - so the
 * rate is falling as the sample grows rather than holding at some fraction.
 *
 * The zero is the number worth keeping in mind: the window does not merely
 * tolerate the one-second resolution of last_block, it identifies exactly one
 * peer in 99.93% of blocks and misses in none, which is the evidence that the
 * whole method works.
 */
// The peer and last_block credited for the block before: the same stamp
// cannot bring the next block too. Two blocks 1.3 s apart, the second not
// from that peer, credited it twice (outside review, 26.11.2026).
let lastCredit = null;
let lastFirstCount = 0; // what recordRace counted, for its log line

const creditedBefore = (peer) => Boolean(lastCredit && peer.addr === lastCredit.addr && peer.last_block === lastCredit.lastBlock);

function isFirstPeer(peer, detectedAtMs) {
  if (typeof peer.last_block !== 'number') return false;
  const lastBlockMs = peer.last_block * 1000;
  if (lastBlockMs <= 0) return false;
  return Math.abs(lastBlockMs - detectedAtMs) <= FIRST_WINDOW_MS && lastBlockMs <= detectedAtMs + 1000;
}

/**
 * How far the closest last_block any peer reported sits from the instant we
 * detected the block, signed: negative means Core's clocks are behind ours.
 *
 * On a healthy node this is under a second, because the peer that delivered
 * the block has a last_block of right now and the only error is last_block's
 * one-second resolution. It is the diagnostic half of the attribution: when
 * nobody is credited, this says whether that is because the clocks disagree
 * (a steady several seconds, block after block) or for some other reason.
 *
 * Costs one pass over a list already in memory, after the timestamp and after
 * the RPC. Nothing here is on the timing path.
 */
function nearestLastBlockDeltaMs(peers, detectedAtMs) {
  let nearest = null;
  for (const peer of peers) {
    if (typeof peer.last_block !== 'number' || peer.last_block <= 0) continue;
    const delta = peer.last_block * 1000 - detectedAtMs;
    if (nearest === null || Math.abs(delta) < Math.abs(nearest)) nearest = delta;
  }
  return nearest;
}

/**
 * The ping of the peer that delivered the block, from the same snapshot that
 * credited it: the last round trip Core measured to it, as the line is now -
 * the lowest ever was the best case and made a round trip look cheaper than
 * it is (03.12.2026); the lowest only when Core has no last one yet. Of two
 * credited peers, the nearer. Null when none was credited, when the
 * block was unclear, or Core reported no ping.
 */
function firstPeerPingMs(peers, detectedAtMs) {
  let best = null;
  for (const p of peers) {
    if (!isFirstPeer(p, detectedAtMs)) continue;
    const s = typeof p.pingtime === 'number' ? p.pingtime : (typeof p.minping === 'number' ? p.minping : null);
    if (s == null) continue;
    const ms = s * 1000;
    if (best == null || ms < best) best = ms;
  }
  return best;
}

/**
 * Whether the delivering peer was one of Core's high-bandwidth peers before
 * this block: 1 or 0, null when not known. Not from the snapshot that
 * credited it - Core makes the deliverer high-bandwidth as soon as the block
 * is valid, before that snapshot - but from the peer-profiler's last poll,
 * at most a poll interval (15 s) old. Read before anything else here writes.
 */
function firstPeerWasHb(peers, detectedAtMs) {
  const first = peers.filter((p) => isFirstPeer(p, detectedAtMs));
  if (first.length !== 1) return null;
  const row = db.instance
    .prepare(
      `SELECT ps.hb_to AS hbTo FROM peer_session ps JOIN peer p ON p.id = ps.peer_id
        WHERE p.address = ? AND ps.ended_at IS NULL
        ORDER BY ps.started_at DESC LIMIT 1`,
    )
    .get(first[0].addr);
  return row && row.hbTo != null ? row.hbTo : null;
}

function recordRace({ blockHash, detectedAtMs, peers, height = null, hb }) {
  const database = db.instance;
  // The first peer's ping and high-bandwidth state from the same peers the
  // credit is decided among: not one whose stamp was the block before's.
  const fresh = peers.filter((p) => !creditedBefore(p));
  // `hb`: read by the caller before a first attempt that may be repeated - by
  // the next one a poll has stored Core's new choice (review 22.12.2026).
  const firstHb = hb !== undefined ? hb : firstPeerWasHb(fresh, detectedAtMs);

  const insertRace = database.prepare(
    `INSERT OR IGNORE INTO relay_race (block_hash, block_height, detected_at, first_count, nearest_delta_ms, first_ping_ms, first_hb, peers_n)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertObservation = database.prepare(
    `INSERT OR IGNORE INTO relay_observation (race_id, peer_id, eligible, first) VALUES (?, ?, 1, ?)`,
  );

  const isNewFirst = (p) => isFirstPeer(p, detectedAtMs) && !creditedBefore(p);
  const firstCount = peers.filter(isNewFirst).length;
  // More than one match is another block moments apart, not a shared
  // delivery (see isFirstPeer): nobody is credited.
  const unclear = firstCount > 1;
  const nearestDeltaMs = nearestLastBlockDeltaMs(peers, detectedAtMs);

  const tx = database.transaction(() => {
    const info = insertRace.run(
      blockHash,
      // From the header already asked for, when it came: asked again later
      // only if not (outside review, 26.11.2026).
      Number.isInteger(height) ? height : null,
      detectedAtMs,
      firstCount,
      nearestDeltaMs === null ? null : Math.round(nearestDeltaMs),
      unclear ? null : firstPeerPingMs(fresh, detectedAtMs),
      unclear ? null : firstHb,
      // Kept with the block: its per-peer rows go after the relay retention.
      peers.length,
    );
    if (info.changes === 0) {
      // Already recorded (duplicate ZMQ delivery / reconnect replay) - skip.
      return null;
    }
    const raceId = info.lastInsertRowid;
    for (const peer of peers) {
      const peerRow = db.getOrCreatePeer(peer.addr);
      const isFirst = !unclear && isNewFirst(peer);
      // peer_relay_stats (the rollup peerRanking reads instead of aggregating
      // this table on every request) is updated by a database trigger on this
      // insert, in this same transaction - see db.js. Nothing to do here.
      insertObservation.run(raceId, peerRow.id, isFirst ? 1 : 0);
    }
    return raceId;
  });
  const credited = unclear ? [] : peers.filter(isNewFirst);
  const raceId = tx();
  if (raceId != null && credited.length === 1) {
    lastCredit = { addr: credited[0].addr, lastBlock: credited[0].last_block };
    // Kept across a restart of this worker (review R-1212-05 #14): read back
    // at start, else the same stamp could bring the next block too.
    try {
      db.instance.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('last_credit', ?)`).run(JSON.stringify(lastCredit));
    } catch (err) {
      logger.debug('could not keep the last credit', { error: err.message });
    }
  }
  lastFirstCount = firstCount;
  return raceId;
}

async function backfillHeightAndPeerCounts(raceId, blockHash) {
  try {
    const header = await rpc.getBlockHeader(blockHash);
    db.instance.prepare(`UPDATE relay_race SET block_height = ? WHERE id = ?`).run(header.height, raceId);
  } catch (err) {
    // Non-critical - height is cosmetic, never blocks the race itself.
    logger.warn('getblockheader failed (non-critical)', { blockHash, error: err.message });
  }
}

const addressesOf = (tx) =>
  (tx.vout || [])
    .map((out) => {
      const spk = out.scriptPubKey || {};
      return spk.address || (Array.isArray(spk.addresses) ? spk.addresses[0] : null);
    })
    .filter(Boolean);

/**
 * Who mined this block, read off its coinbase.
 *
 * Deliberately late and deliberately slow: it runs after the race is already
 * written, it is two RPC calls, and nothing waits for the answer. A block
 * nobody could attribute is recorded as such (pool_source = 'none') so it is
 * never asked about twice; a block this failed on keeps pool_source NULL and
 * the catch-up below picks it up later.
 */
async function attributePool(raceId, blockHash) {
  let name = null;
  let tag = null;
  let source = 'none';
  let size = null;
  try {
    const block = await rpc.getBlock(blockHash, 1);
    if (Number.isInteger(block.size)) size = block.size;
    const coinbaseTxid = Array.isArray(block.tx) ? block.tx[0] : null;
    if (!coinbaseTxid) return;
    const tx = await rpc.getRawTransaction(coinbaseTxid, blockHash);
    const coinbaseHex = (tx.vin && tx.vin[0] && tx.vin[0].coinbase) || '';
    const hit = poolId.identify({ coinbaseHex, addresses: addressesOf(tx) });
    if (hit) {
      name = hit.name;
      tag = hit.tag;
      source = hit.source;
    } else {
      // Nobody we know of. What the miner wrote about himself is still worth
      // showing - as his own words, never as a pool name.
      tag = poolId.coinbaseLabel(coinbaseHex);
      source = tag ? 'coinbase' : 'none';
    }
  } catch (err) {
    // A pruned node no longer has the block: that will not change, so it is
    // recorded as unattributable rather than asked about at every start
    // (review 16.12.2026). Anything else - Core restarting - is tried again.
    if (!/prun/i.test(err.message || '')) {
      logger.warn('could not read the coinbase (non-critical)', { blockHash, error: err.message });
      return;
    }
    logger.debug('block pruned - recorded as unattributed', { blockHash });
  }
  try {
    db.instance
      .prepare(`UPDATE relay_race SET pool_name = ?, pool_tag = ?, pool_source = ?, block_size = COALESCE(?, block_size) WHERE id = ?`)
      .run(name, tag, source, size, raceId);
    logger.debug('block attributed', { blockHash, pool: name || tag, source });
  } catch (err) {
    logger.warn('could not record the pool (non-critical)', { blockHash, error: err.message });
  }
}

// Blocks recorded while this was not running, or while Core was unreachable,
// stay unattributed. Fill in the most recent ones once at startup - bounded,
// because the point is the block somebody is about to look at, not the
// history of the whole database.
const CATCHUP_LIMIT = 20;

async function catchUpAttribution() {
  let rows;
  try {
    rows = db.instance
      .prepare(
        `SELECT id, block_hash AS blockHash FROM relay_race
         WHERE pool_source IS NULL ORDER BY id DESC LIMIT ?`,
      )
      .all(CATCHUP_LIMIT);
  } catch (err) {
    logger.warn('could not look for unattributed blocks', { error: err.message });
    return;
  }
  if (!rows.length) return;
  logger.info('filling in the pool for recent blocks', { blocks: rows.length });
  for (const row of rows) {
    await attributePool(row.id, row.blockHash);
  }
}

/**
 * What this block's template held: how many transactions, and what a higher
 * blockmintxfee would have left of it (lib/template-fees.js).
 *
 * Asked only once this Umbrel's pool has its job on the block
 * (poolsHaveJob), never at the same moment: Core holds its lock while it
 * writes out the reply, and a pool asking just after would wait for Peer Lab
 * (R-0312-02). Until 12.12.2026 one block in four was asked at once and
 * timed, for a "Template ready" stop on the block's route; it was the one
 * block in four the race could not trust, and the pool's own job says when
 * the work was ready anyway. Older rows still carry that time (template_ms).
 */
function readTemplate(blockHash = null, counted = Promise.resolve(true)) {
  // Each transaction's fee and weight, read as the reply goes past: what a
  // higher blockmintxfee would have left in it (lib/template-fees.js).
  const scan = templateFees.scanner();
  // No job from this Umbrel's pools on this block: nothing asked, nothing stored.
  // And only for a block that is counted: one dropped as part of a catch-up
  // or because getpeerinfo failed would have cost Core a whole template when
  // it is busiest, for nothing (review 16.12.2026).
  return Promise.all([poolsHaveJob(blockHash), counted]).then(([ok, go]) => (!ok || !go ? null : rpc
    // Signet's own rule too: Core refuses a signet template without it.
    .timeCall('getblocktemplate', [{ rules: config.bitcoin.network === 'signet' ? ['segwit', 'signet'] : ['segwit'] }], { timeoutMs: 30000, count: '"txid"', onChunk: scan.feed })
    // How many transactions went into it: a pool spends time on every one, so
    // this is what makes one block's job slower than the next.
    // The fees a moment later (review): read right away, the scan would
    // compete for the CPU with Core while it is still busy with the block.
    .then(({ count }) =>
      // Only a template on this very block is kept with it (R-0312-02).
      new Promise((resolve) => setTimeout(() => resolve(sameTip(scan.prev(), blockHash) ? { tx: count, fees: feeSummary(scan.txs(), count) } : null), FEES_AFTER_MS)))
    .catch((err) => {
      logger.warn('block template read failed (non-critical)', { error: err.message });
      return null;
    })));
}

/**
 * Resolves true once every pool app of this Umbrel in the race has sent its
 * job on this block, as the race worker's live file says (lib/stratum-live.js),
 * false if none had by the time the race closed or after jobWaitMs.
 *
 * The template asked for then is the one the pool built its job from: Core
 * hands out the same template on the same tip for five seconds after building
 * it (rpc/mining.cpp, Core 32.1), and asked any earlier Peer Lab would hold
 * Core's lock while the pool is still waiting for it (R-0312-03 D). A fixed
 * five seconds was both: too early for a slow pool, too late to be its
 * template. A pool on IPC builds its own; asked right after, the mempool is
 * nearly the one it saw.
 *
 * One small file read every jobPollMs, for a few seconds a block.
 */
function poolsHaveJob(blockHash) {
  const want = umbrelPoolsRacing();
  const end = Date.now() + timing.jobWaitMs;
  const hash = String(blockHash || '').toLowerCase();
  return new Promise((resolve) => {
    const look = () => {
      const s = stratumLive.read();
      if (s && (!hash || encodings(s.prevhash).includes(hash))) {
        const got = s.entries.filter((e) => e && e.umbrel && Number.isFinite(e.latencyMs)).length;
        if (got > 0 && (got >= want || s.done)) return resolve(true);
        if (s.done) return resolve(false);
      }
      if (Date.now() >= end) return resolve(false);
      return setTimeout(look, timing.jobPollMs);
    };
    look();
  }).then((ok) => {
    if (!ok) logger.info('no job from this Umbrel\'s pool on this block - its template is not sampled', { blockHash });
    return ok;
  });
}

/**
 * Is Core catching up rather than following the tip?
 *
 * A node that was offline, or whose chain fell behind, fetches the missing
 * blocks in parallel from many peers, several a second. Every one of them
 * still fires a hashblock, and every one would be scored as a race - but none
 * of them was a race. Which peer Core happened to ask for block N says nothing
 * about who relays a new block quickly, and with whole seconds in last_block
 * many peers end up "first" together. Noticed on a friend's node after a
 * resync: a burst of shared Firsts, and a ranking skewed towards whoever had
 * served the backlog.
 *
 * Core knows, three ways. The block itself: by the time this asks, a
 * catch-up block already has more blocks on top of it (confirmations > 1) -
 * Core connects a backlog faster than these calls return, which is why the
 * chain-wide numbers alone were not enough (tried against a real node: 29 of
 * 30 catch-up blocks still counted). The chain: headers run ahead of blocks
 * while Core downloads, and initialblockdownload is set while the tip is old.
 * A block at the tip has one confirmation and headers equal to blocks.
 */
function isCatchingUp(info, header) {
  if (header && Number.isFinite(header.confirmations) && header.confirmations > 1) return true;
  if (!info) return false;
  if (info.initialblockdownload === true) return true;
  return Number.isFinite(info.headers) && Number.isFinite(info.blocks) && info.headers > info.blocks;
}

const FEES_AFTER_MS = 1000;

/**
 * The fees a while into the block (review 13.12.2026): read right after a
 * block, the mempool has just been swept, and what a higher blockmintxfee
 * leaves out looks smaller than in a block found minutes later - the one a
 * miner would win. So the template is read a second time about five minutes
 * on, only its fees kept; the transaction count of the first read stays what
 * the pool's job was built from. Not when a newer block has come meanwhile:
 * its own race has started, and this template would be on that block.
 */
function readMidFees(blockHash) {
  const scan = templateFees.scanner();
  return rpc
    .timeCall('getblocktemplate', [{ rules: config.bitcoin.network === 'signet' ? ['segwit', 'signet'] : ['segwit'] }], { timeoutMs: 30000, count: '"txid"', onChunk: scan.feed })
    .then(({ count }) => (sameTip(scan.prev(), blockHash) ? feeSummary(scan.txs(), count) : null))
    .catch((err) => {
      logger.warn('second template read failed (non-critical)', { error: err.message });
      return null;
    });
}

// The template builds on the block it is stored with: a block that came
// right after, or a reorg, would give this one the next one's template. No
// hash to compare with (a test): kept.
function sameTip(prev, blockHash) {
  if (!blockHash) return true;
  if (prev !== String(blockHash).toLowerCase()) {
    logger.info('template built on another block, not kept with this one', { blockHash, prev });
    return false;
  }
  return true;
}

// The node's own blockmintxfee in sat/vB, as Core 30 and later report it in
// getmininginfo (BTC/kvB): the template holds nothing cheaper, so the advice
// counts only blocks built with today's setting (03.12.2026). Older Core, or a
// failed call: null, and the block counts as before. Asked five seconds after
// the block, not with the template: the setting only changes when Core
// restarts, and by then even a slow node's pool has sent its job.
// Tests shorten it.
const timing = { minFeeAfterMs: 5_000, jobWaitMs: 20_000, jobPollMs: 200, midAfterMs: 300_000 };
function minFee() {
  return rpc.getMiningInfo()
    .then((info) => {
      const btcPerKvb = info && Number(info.blockmintxfee);
      return Number.isFinite(btcPerKvb) && btcPerKvb >= 0 ? Math.round(btcPerKvb * 1e5 * 1e6) / 1e6 : null;
    })
    .catch(() => null);
}

// The summary only when every transaction was read: one tail missed (a
// reply shaped differently from Core 32's) would make the template look
// cheaper than it is. Then nothing, rather than a wrong number.
function feeSummary(txs, count) {
  if (!count || txs.length !== count) return null;
  return templateFees.summarize(txs);
}

/**
 * Whether to read the template at all: only beside Stratum Race, the one place
 * it is used, and only with a pool app of this Umbrel in the race
 * (lib/local-pools umbrelPool). getblocktemplate builds a whole block in Core:
 * on a node that runs no pool it was CPU spent on every block for nothing, and
 * a remote pool builds its work from its own node, not from this one.
 *
 * Read from the database like every other process reads the switch, after the
 * timestamp has already been taken. A failed read counts as off.
 */
function racingPools() {
  return db.instance.prepare('SELECT host, port FROM stratum_pool WHERE enabled = 1').all();
}
function umbrelPoolsRacing() {
  try {
    return racingPools().filter((p) => umbrelPool(p, isLocalHost)).length;
  } catch (err) {
    logger.debug('could not read the pools', { error: err.message });
    return 0;
  }
}
function templateWanted() {
  try {
    if (!stratumRace.isEnabled()) return false;
  } catch (err) {
    logger.debug('could not read the Stratum Race switch', { error: err.message });
    return false;
  }
  return umbrelPoolsRacing() > 0;
}

/**
 * The block's write, tried again while the database is locked. Everything it
 * stores was measured already and sits in memory, so a lock held past the
 * 10-second busy timeout - the weekly VACUUM after a large prune rewrites the
 * whole file under one (R-0312-02 3C) - no longer loses the block: it is
 * written once the lock is gone, up to RECORD_RETRY.tries x waitMs later.
 * Safe to repeat: a failed transaction left nothing, and the race row is
 * INSERT OR IGNORE.
 */
const RECORD_RETRY = { tries: 30, waitMs: 10_000 };
// A retry waits for the lock only briefly: each wait stands the event loop
// still, and a block arriving meanwhile would be stamped late (review).
const RETRY_BUSY_MS = 200;
async function recordWithRetry(write, blockHash) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // The short wait is set back right after the write, not after the
      // pause before the next try: the connection serves other writes in
      // between (R-0712-06).
      let before = null;
      try {
        if (attempt > 1 && db.instance) {
          before = db.instance.pragma('busy_timeout', { simple: true });
          db.instance.pragma(`busy_timeout = ${RETRY_BUSY_MS}`);
        }
        return write();
      } finally {
        if (before != null) db.instance.pragma(`busy_timeout = ${before}`);
      }
    } catch (err) {
      if (!/^SQLITE_BUSY|^SQLITE_LOCKED/.test(String(err && err.code)) || attempt >= RECORD_RETRY.tries) throw err;
      logger.warn('database locked - the block is written once it is free', { blockHash, attempt });
      await new Promise((resolve) => setTimeout(resolve, RECORD_RETRY.waitMs));
    }
  }
}

const CATCHUP_TAIL_MS = 30 * 1000;
let lastCatchUpAt = null;
let lastHashblockAt = null;
// The snapshot taken at the previous block, so the next one can tell whether
// Core had to ask for missing transactions (lib/reconstruction.js). Kept for
// every block, counted or not; height says which block it belongs to.
let lastSnapshot = null;

// Compared only with the snapshot of the block right before: across a gap the
// counters would mix several blocks.
function reconstructionOf(peers, header, detectedAtMs) {
  const height = header && Number.isInteger(header.height) ? header.height : null;
  const before = lastSnapshot && height != null && lastSnapshot.height === height - 1 ? lastSnapshot : null;
  // Of two blocks moments apart, the first one's questions can come back
  // last: its older snapshot must not replace the newer one, or the block
  // after is compared with neither (review G5, 15.11.2026). Same height - a
  // reorg's replacement - does replace it. Only within a minute: that case
  // spans seconds, and a chain Core really took back (invalidateblock) must
  // not leave the snapshot stuck above it.
  const older = lastSnapshot && height != null && lastSnapshot.height != null && height < lastSnapshot.height
    && detectedAtMs - lastSnapshot.atMs < 60_000;
  if (!older) lastSnapshot = { ...reconstruction.snapshot(peers, detectedAtMs), height };
  return reconstruction.classify(before, peers);
}

// The counters as they stand when the app starts, so the first block after a
// start or an update is told too. One getpeerinfo per start, never repeated.
// A block that arrives first wins: its snapshot is newer.
async function takeStartSnapshot(atMs = Date.now()) {
  try {
    // The height first, then the counters: a block connecting in between is then counted in the next
    // comparison, never in this snapshot under the height before it.
    const chain = await rpc.getBlockchainInfo();
    const peers = await rpc.getPeerInfo();
    if (lastSnapshot || !chain || !Number.isInteger(chain.blocks)) return;
    lastSnapshot = { ...reconstruction.snapshot(peers, atMs), height: chain.blocks };
  } catch (err) {
    logger.debug('no start snapshot - the first block is not told', { error: err.message });
  }
}

const PEERINFO_RETRY_MS = 1000;
async function handleHashBlock({ blockHash, detectedAtMs, t0 }) {
  // Not while catching up: a full block template for every old block is load
  // on Core exactly when it is busiest, and measures nothing. The first block
  // of a burst is only known as one afterwards; the rest are skipped.
  // Blocks seconds apart are a backlog too, before Core has said so: the
  // first block's questions are still on their way when the next arrives.
  const inCatchUp = (lastCatchUpAt != null && detectedAtMs - lastCatchUpAt < CATCHUP_TAIL_MS)
    || (lastHashblockAt != null && detectedAtMs - lastHashblockAt < 5000);
  lastHashblockAt = detectedAtMs;
  let countIt;
  // Settled on every way out below; should something throw before, it gives
  // up on its own rather than hold the template's wait for good.
  const counted = new Promise((resolve) => {
    countIt = resolve;
    setTimeout(() => resolve(false), 60000).unref();
  });
  const template = !inCatchUp && templateWanted() ? readTemplate(blockHash, counted) : Promise.resolve(null);
  let peers;
  let chain;
  let header;
  try {
    // Side by side: the chain questions must not delay the snapshot, and the
    // snapshot is what First is read from. If they fail, they only cannot be
    // asked - the block is then counted as before.
    const quiet = (what) => (err) => {
      logger.warn(`${what} failed - counting the block as usual`, { error: err.message });
      return null;
    };
    [peers, chain, header] = await Promise.all([
      // Asked once more when Core was too busy to answer: the block would be
      // missing for good, and last_block still says who brought it a second
      // later (review 22.12.2026).
      rpc.getPeerInfo().catch(async (err) => {
        logger.warn('getpeerinfo failed right after ZMQ hashblock - asking once more', { error: err.message });
        await new Promise((r) => setTimeout(r, PEERINFO_RETRY_MS));
        const late = await rpc.getPeerInfo();
        // The next block came meanwhile: a backlog, and Core's stamps are
        // that block's by now.
        if (lastHashblockAt !== detectedAtMs) throw err;
        return late;
      }),
      rpc.getBlockchainInfo().catch(quiet('getblockchaininfo')),
      rpc.getBlockHeader(blockHash).catch(quiet('getblockheader')),
    ]);
  } catch (err) {
    logger.error('getpeerinfo failed right after ZMQ hashblock - race lost for this block', {
      blockHash,
      error: err.message,
    });
    countIt(false);
    return;
  }
  const recon = reconstructionOf(peers, header, detectedAtMs);
  if (recon && recon.ignoredWholeBlocks) {
    logger.info('whole block beside a compact block, not counted', { height: header && header.height, kind: recon.kind, from: recon.ignoredWholeBlocks });
  }

  // The block that ends a catch-up is at the tip by every test above - one
  // confirmation, headers equal to blocks - yet it came in the same burst as
  // the backlog, from whichever peer served it. A block that follows a
  // skipped one within CATCHUP_TAIL_MS is treated as part of that burst.
  // Real blocks are ten minutes apart; two found within half a minute right
  // after a catch-up is rare enough not to matter.
  const tailOfCatchUp = lastCatchUpAt != null && detectedAtMs - lastCatchUpAt < CATCHUP_TAIL_MS;
  if (isCatchingUp(chain, header) || tailOfCatchUp) {
    lastCatchUpAt = detectedAtMs;
    logger.info('block not counted - Core is catching up', {
      blockHash,
      confirmations: header && header.confirmations,
      blocks: chain && chain.blocks,
      headers: chain && chain.headers,
      initialBlockDownload: !!(chain && chain.initialblockdownload),
    });
    countIt(false);
    return;
  }
  countIt(true);

  let raceId;
  try {
    const hb = firstPeerWasHb(peers.filter((p) => !creditedBefore(p)), detectedAtMs);
    raceId = await recordWithRetry(
      () => recordRace({ blockHash, detectedAtMs, peers, hb, height: header && Number.isInteger(header.height) ? header.height : null }),
      blockHash,
    );
  } catch (err) {
    // A SQLite write failing here (a lock held past busy_timeout, a full
    // disk) must not become an unhandled rejection and end the process - the
    // one process whose data cannot be reconstructed afterwards. Losing a
    // single block's race is bad; losing every subsequent block until someone
    // notices is far worse.
    logger.error('failed to record block race', { blockHash, error: err.stack || err.message });
    return;
  }

  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;

  if (raceId == null) {
    logger.debug('duplicate hashblock ignored', { blockHash });
    return;
  }

  const firstCount = lastFirstCount; // as recordRace counted, so the log says what was stored
  logger.info('block race recorded', {
    blockHash,
    eligible: peers.length,
    first: firstCount > 1 ? 0 : firstCount,
    unclear: firstCount > 1,
    nearestLastBlockMs: nearestLastBlockDeltaMs(peers, detectedAtMs),
    processingMs: Number(elapsedMs.toFixed(2)),
  });

  if (recon) {
    try {
      db.instance.prepare(`UPDATE relay_race SET recon = ?, recon_missing_bytes = ? WHERE id = ?`)
        .run(recon.kind, recon.missingBytes, raceId);
    } catch (err) {
      logger.warn('could not store how the block was rebuilt', { error: err.message });
    }
  }

  if (!(header && Number.isInteger(header.height))) backfillHeightAndPeerCounts(raceId, blockHash);
  template.then((t) => {
    if (t == null) return;
    try {
      db.instance.prepare(`UPDATE relay_race SET template_tx = ?, template_fees = ? WHERE id = ?`)
        .run(t.tx, t.fees ? JSON.stringify(t.fees) : null, raceId);
    } catch (err) {
      logger.warn('could not store the template', { error: err.message });
    }
    if (!t.fees) return;
    setTimeout(() => {
      if (lastHashblockAt !== detectedAtMs) return;
      readMidFees(blockHash).then((fees) => {
        if (!fees) return;
        try {
          db.instance.prepare('UPDATE relay_race SET template_fees_mid = ? WHERE id = ?').run(JSON.stringify(fees), raceId);
        } catch (err) {
          logger.warn('could not store the later fees', { error: err.message });
        }
      });
    }, timing.midAfterMs).unref?.();
    setTimeout(() => minFee().then((minfee) => {
      if (minfee == null) return;
      try {
        db.instance.prepare('UPDATE relay_race SET template_minfee = ? WHERE id = ?').run(minfee, raceId);
      } catch (err) {
        logger.warn('could not store blockmintxfee', { error: err.message });
      }
    }), timing.minFeeAfterMs).unref?.();
  });
  attributePool(raceId, blockHash).catch((err) =>
    logger.warn('pool attribution failed (non-critical)', { blockHash, error: err.message }),
  );
}

function main() {
  let subscription;
  processGuard.install(logger, { onShutdown: () => subscription && subscription.stop() });
  // A small page cache, as for stratum-race (R-0612-02): once a block it
  // writes a row per connected peer and reads their open sessions, nothing
  // it would find in a cache ten minutes later. 4 MB rebuilds
  // relay_observation as fast as the default 16 MB (measured on 1.5 million
  // rows), should this be the process that does it.
  db.open({ cacheKiB: 4096 });
  try {
    const row = db.instance.prepare(`SELECT value FROM meta WHERE key = 'last_credit'`).get();
    const c = row && JSON.parse(row.value);
    if (c && typeof c.addr === 'string' && Number.isFinite(c.lastBlock)) lastCredit = c;
  } catch (err) {
    logger.debug('could not read the last credit', { error: err.message });
  }
  const list = poolId.size();
  logger.info('starting', {
    zmq: config.bitcoin.zmqHashBlockUrl,
    poolList: `${list.tags} tags, ${list.addresses} addresses`,
  });
  // The Bitcoin Node app's IPC switch reaches only this service (the store's
  // compose file); the dashboard reads it from here for Bassin's tag in the
  // race table (queries/stratum.js, 12.12.2026).
  try {
    db.instance.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('bitcoin_ipc', ?)`).run(config.bitcoin.ipc ? '1' : '0');
  } catch (err) {
    logger.warn('could not note the IPC switch', { error: err.message });
  }

  // Blocks recorded while this was not running have no pool yet. Two seconds
  // in rather than straight away, so a block arriving in the first moments
  // after a restart is never queued behind the history.
  setTimeout(() => {
    catchUpAttribution().catch((err) => logger.warn('catch-up failed', { error: err.message }));
  }, 2000).unref?.();

  takeStartSnapshot();

  subscription = hashblock.start({
    url: config.bitcoin.zmqHashBlockUrl,
    logger,
    // Fire-and-forget so a slow getpeerinfo never delays the next ZMQ message
    // from being read off the socket. The .catch() is the backstop: every
    // error path inside handleHashBlock is already handled, and anything that
    // still escapes gets logged rather than killing the process.
    onBlock: (event) => {
      handleHashBlock(event).catch((err) => {
        logger.error('unexpected error handling hashblock', { error: err.stack || err.message });
      });
    },
  });

  // Block arrivals are ~10 minutes apart with no upper bound, so "nothing
  // happened recently" is a healthy state here. The heartbeat therefore runs
  // on its own clock and reports the ZMQ connection state rather than block
  // activity.
  health.start(db, 'relay-profiler', logger, () => ({
    zmqConnected: subscription.state.connected,
    lastBlockAtMs: subscription.state.lastBlockAtMs,
    // Without this, "no block since the process started" and "a block a
    // moment ago" are the same null to anyone reading the heartbeat.
    subscribedAtMs: subscription.state.startedAtMs,
  }));
}

if (require.main === module) main();

module.exports = {
  recordRace, handleHashBlock, poolsHaveJob, recordWithRetry, RECORD_RETRY, main, reconstructionOf, feeSummary, timing, takeStartSnapshot, attributePool, isCatchingUp, nearestLastBlockDeltaMs, firstPeerPingMs, firstPeerWasHb, FIRST_WINDOW_MS,
};
