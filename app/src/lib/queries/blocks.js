'use strict';

const db = require('../db');
const prevhash = require('../prevhash');
const { umbrelPool } = require('../local-pools');
const { isLocalHost } = require('../stratum-auto');
const { whereOf } = require('./ranking-row');

// One block as the page reads it, from relay_race.
const RACE_COLUMNS = `id, block_hash AS blockHash, block_height AS blockHeight, detected_at AS detectedAt,
  pool_name AS poolName, pool_tag AS poolTag, pool_source AS poolSource,
  template_tx AS templateTx, first_ping_ms AS firstPingMs,
  recon, recon_missing_bytes AS reconMissingBytes, block_size AS blockSize, first_hb AS firstHb,
  first_count AS firstCount`;

// The peers credited with First for one block, with their trusted label.
function firstPeersOf(raceId) {
  return db.instance
    .prepare(
      `SELECT p.address AS address, tp.label AS trustedLabel
       FROM relay_observation ro
       JOIN peer p ON p.id = ro.peer_id
       LEFT JOIN trusted_peer tp ON tp.address = p.address
       WHERE ro.race_id = ? AND ro.first = 1`,
    )
    .all(raceId);
}

// Latest relay race (newest block Bitcoin Core told us about via ZMQ) plus
// the peer(s) whose getpeerinfo.last_block matched the detection instant -
// i.e. whichever peer(s) actually delivered this block to us first. Used
// purely to drive the "new block" UI flash - never on the timing-critical
// write path itself (relay-profiler.js writes these rows independently).
function latestBlock() {
  const race = db.instance
    .prepare(`SELECT ${RACE_COLUMNS} FROM relay_race ORDER BY detected_at DESC, id DESC LIMIT 1`)
    .get();
  if (!race) return null;

  const firstPeers = firstPeersOf(race.id);

  // Two different things, and the page has to be able to tell them apart:
  // `pool` is a pool we recognise, `poolTag` on its own is the text the miner
  // wrote about himself. A block with neither carries nothing at all.
  // The full name, as on mempool.space: "Foundry USA", not "Foundry".
  const pool = race.poolName || null;
  return { ...race, pool, firstPeers };
}

/**
 * Everything this app knows about one block, in the three roles that must not
 * be confused: who MINED it (the coinbase), who DELIVERED it here first (the
 * peers credited with First), and who turned it into fresh work first (the
 * Stratum race for the same block).
 *
 * Any of the three can be missing - an unlisted miner, a block nobody was
 * credited for, a race that was not recorded because Stratum Race was off -
 * and each is missing on its own. Nothing here fills a gap with a guess.
 */
function blockDetail(raceId = null) {
  const race = raceId == null
    ? latestBlock()
    : (() => {
      const row = db.instance.prepare(`SELECT ${RACE_COLUMNS} FROM relay_race WHERE id = ?`).get(raceId);
      if (!row) return null;
      return { ...row, pool: row.poolName || null, firstPeers: firstPeersOf(row.id) };
    })();
  if (!race) return null;

  // Kept with the block (peers_n) since its per-peer rows go after the relay
  // retention; counted for a block recorded before that.
  const kept = db.instance.prepare(`SELECT peers_n AS n FROM relay_race WHERE id = ?`).get(race.id);
  const eligible = kept && kept.n != null ? kept.n : db.instance
    .prepare(`SELECT COUNT(*) AS n FROM relay_observation WHERE race_id = ?`)
    .get(race.id).n;

  return { ...race, eligible, stratum: stratumForBlock(race.blockHash) };
}

/**
 * The blocks since a moment, newest first, one short line each for the block
 * card's "Earlier blocks": who mined it, which group of peer brought it and
 * from where, and what Core had to ask for. Everything else about one of them
 * is blockDetail(id).
 *
 * The group is the one the peer was in when it brought the block: the session
 * under way then, not a later one of the same address. An inbound Tor or I2P
 * peer carries this Umbrel's own proxy address, so the network Core named
 * goes before the address. No address leaves here: the line has no use for it.
 */
const PEER_GROUPS = { manual: 'manual', inbound: 'inbound' };
const HIDDEN_NETWORKS = new Set(['onion', 'i2p', 'cjdns']);
function earlierBlocks(since) {
  return db.instance
    .prepare(
      `SELECT r.id AS id, r.block_height AS height, r.detected_at AS at,
              r.pool_name AS pool, r.pool_tag AS poolTag, r.pool_source AS poolSource,
              r.recon AS recon, r.recon_missing_bytes AS missingBytes, r.first_count AS firstCount,
              p.address AS address, ps.connection_type AS type, ps.network AS network
         FROM relay_race r
         LEFT JOIN relay_observation ro ON ro.race_id = r.id AND ro.first = 1
         LEFT JOIN peer p ON p.id = ro.peer_id
         LEFT JOIN peer_session ps ON ps.id = (
           SELECT s.id FROM peer_session s
            WHERE s.peer_id = p.id AND s.started_at <= r.detected_at
            ORDER BY s.started_at DESC LIMIT 1)
        WHERE r.detected_at >= ?
        GROUP BY r.id
        ORDER BY r.detected_at DESC, r.id DESC`,
    )
    .all(since)
    .map(({ address, type, network, ...row }) => {
      const hidden = HIDDEN_NETWORKS.has(network) ? network : null;
      const where = address && !hidden ? whereOf(address) : null;
      return {
        ...row,
        group: address ? PEER_GROUPS[type] || (type ? 'outbound' : null) : null,
        credited: Boolean(address),
        network: hidden,
        country: (where && where.country) || null,
      };
    });
}

/**
 * The Stratum race for one block, found through the encodings the same hash
 * can arrive in (see lib/prevhash.js). Returns null when no race was recorded
 * for it, which is the normal answer on a node with Stratum Race switched off.
 */
function stratumForBlock(blockHash) {
  const byPrevhash = db.instance.prepare(
    `SELECT id, created_at AS createdAt, prevhash FROM stratum_race WHERE prevhash = ?`,
  );
  let found = null;
  for (const candidate of prevhash.encodings(blockHash)) {
    const hit = byPrevhash.get(candidate);
    if (hit) { found = hit; break; }
  }
  if (!found) return null;

  const entries = db.instance
    .prepare(
      `SELECT sp.label AS label, sp.host AS host, sp.port AS port,
              sp.is_default AS isDefault, sp.chosen AS chosen,
              so.latency_ms AS latencyMs, so.rank AS rank, so.with_txs AS withTxs
         FROM stratum_observation so
         JOIN stratum_pool sp ON sp.id = so.pool_id
        WHERE so.race_id = ?
        ORDER BY so.rank IS NULL, so.rank ASC, sp.label ASC`,
    )
    .all(found.id)
    .map((e) => ({
      label: e.label,
      host: e.host,
      port: e.port,
      // A pool the owner added himself rather than one of the public ones
      // this app ships with - the answer to "and how did mine do".
      own: !e.isDefault,
      // A pool app on this Umbrel (lib/local-pools): its job is built from
      // this node's template, so it belongs on this node's route. A pool
      // added by hand on another machine builds from another node.
      local: Boolean(umbrelPool(e, isLocalHost)),
      // Still in the race, not unticked or removed since.
      chosen: e.chosen === 1,
      latencyMs: e.latencyMs,
      rank: e.rank,
      // No job inside the race window. Kept as a row rather than dropped: a
      // pool that said nothing is a result too.
      miss: e.latencyMs === null,
      // Whether its first job carried transactions; null when not recorded.
      withTxs: e.withTxs == null ? null : e.withTxs === 1,
    }));

  return { raceId: found.id, createdAt: found.createdAt, prevhash: found.prevhash, entries };
}

/**
 * The route of the typical block: the median of every stop over the last
 * `limit` blocks, each counted from its own race's first job, the way Peer
 * Map draws a single block. One block's route scatters - a slow peer, a busy
 * Core, a pool that happened to be first - and the median is what shows
 * whether a change made anything shorter.
 *
 * Each stop takes its median over the blocks that have it, and says how many
 * that was: a block from before template timing existed still has a Core stop
 * and a pool stop, just no template one.
 *
 * Cheap enough to compute on request - a hundred indexed lookups - and cached
 * against the newest block, so it is worked out once per block at most.
 */
const ROUTE_MEDIAN_BLOCKS = 100;
let routeCache = { key: null, value: null };

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * How many pings the hop from the delivering peer into Core takes, from
 * BIP152's intended protocol flow: a high-bandwidth peer sends the block
 * unasked (half a ping), any other announces it and is asked for it (a ping
 * and a half); asking for missing transactions adds one more ping. These
 * are minimums - waiting at the peer and the transfer itself come on top.
 * Not known whether the peer was high-bandwidth: one ping, the middle.
 * The block card counts a single block the same way (hopPings in
 * peers/web/js/2-block.js).
 */
function hopPings(firstHb, recon) {
  const base = firstHb === 1 ? 0.5 : firstHb === 0 ? 1.5 : 1;
  return base + (recon === 'asked' ? 1 : 0);
}

function routeMedian(limit = ROUTE_MEDIAN_BLOCKS) {
  // The newest block is written in steps - its template and the stratum race
  // land after the block itself - so the key follows those too, or the
  // newest block stayed out of the median until the next one came.
  const head = db.instance
    .prepare(`SELECT id, template_tx IS NOT NULL AS t, first_ping_ms IS NOT NULL AS p, recon AS r,
                     (SELECT MAX(rowid) FROM stratum_observation) AS obs,
                     -- Unticking, removing or renaming a pool changes the route's own pool
                     -- (a pool added again keeps its id, with the new name: review R-1212-04).
                     (SELECT group_concat(id || '=' || label, '|') FROM stratum_pool WHERE chosen = 1 AND is_default = 0) AS ownIds,
                     -- A block written late (older detected_at, higher id) changes this.
                     (SELECT MAX(id) FROM relay_race) AS maxId
                FROM relay_race ORDER BY detected_at DESC, id DESC LIMIT 1`)
    .get();
  if (!head) return null;
  const key = `${head.id}:${head.maxId}:${head.t}:${head.p}:${head.r}:${head.obs}:${head.ownIds}:${limit}`;
  if (routeCache.key === key) return routeCache.value;

  const races = db.instance
    .prepare(
      `SELECT block_hash AS blockHash, detected_at AS detectedAt,
              template_tx AS templateTx, first_ping_ms AS firstPingMs,
              first_hb AS firstHb, recon
         FROM relay_race ORDER BY detected_at DESC, id DESC LIMIT ?`,
    )
    .all(limit);

  const core = [], peer = [], tx = [];
  // The stretches as durations, block by block (review R-1212-05 #11): the
  // difference of two stops' medians is not the typical time between them -
  // three blocks with Core at 0/100/200 and the job at 500/110/210 took 10 ms
  // typically, not 110. Peer to Core, and Core to the own pool's job.
  const hop = [];
  const job = new Map(); // per own pool, as the stops
  // Per own pool, not the fastest own pool of each block: with two of them
  // that was a median of whichever won, shown under one pool's name - a
  // number neither pool ever had. The route shows the own pool measured in
  // the most of these blocks, and only its times.
  const ownPools = new Map();
  for (const r of races) {
    const race = stratumForBlock(r.blockHash);
    if (!race || !race.createdAt) continue;
    const c = r.detectedAt - race.createdAt;
    core.push(c);
    if (r.firstPingMs != null) {
      peer.push(c - r.firstPingMs * hopPings(r.firstHb, r.recon));
      hop.push(r.firstPingMs * hopPings(r.firstHb, r.recon));
    }
    // How many transactions the template carried. No "Template ready" stop
    // since 12.12.2026: Peer Lab no longer asks Core at the pool's moment
    // (relay-profiler readTemplate), so it has no such time.
    if (r.templateTx != null) tx.push(r.templateTx);
    for (const e of race.entries) {
      // Only this Umbrel's pool apps still in the race (review 12.12.2026):
      // one removed since stayed on the typical route, and one on another
      // machine was drawn with this node's template size.
      if (!e.own || !e.local || !e.chosen || e.latencyMs == null) continue;
      const k = `${e.host}:${e.port}`;
      if (!ownPools.has(k)) ownPools.set(k, { label: e.label, ms: [] });
      ownPools.get(k).ms.push(e.latencyMs);
      if (!job.has(k)) job.set(k, []);
      job.get(k).push(e.latencyMs - c);
    }
  }
  // Ties go to the pool met first, which is the one in the newest block.
  let ownPool = null;
  let ownKey = null;
  for (const [k, p] of ownPools) if (!ownPool || p.ms.length > ownPool.ms.length) { ownPool = p; ownKey = k; }
  const own = ownPool ? ownPool.ms : [];
  const ownLabel = ownPool ? ownPool.label : null;
  const stop = (xs) => (xs.length ? { ms: median(xs), n: xs.length } : null);
  // gaps.core: peer to Core; gaps.own: Core to the own pool's job.
  const gaps = { core: stop(hop), own: stop(ownKey ? job.get(ownKey) : []) };
  const value = core.length
    ? { blocks: core.length, core: stop(core), peer: stop(peer), own: stop(own), tx: stop(tx), ownLabel, gaps }
    : null;
  routeCache = { key, value };
  return value;
}

/**
 * The connected peers that have ever been credited with delivering a block
 * first.
 *
 * For the peer list, which tints those rows: the question it answers is "is this
 * one of the connections that has actually brought me a block", not how
 * strong it is, so it is a list and not a ranking. An address, not a host:
 * an inbound peer comes back on a new source port and is a new row here,
 * which is exactly how the peer list sees it too.
 *
 * Connected now, not ever. The peer list only tints the peers it is showing,
 * so a deliverer that has gone has no row there - and the list of everyone
 * who ever delivered only grows, by a few new inbound ports a day, while the
 * peers service reads at most 64 KB of this reply. Unbounded, it would one
 * day have cost the whole block card. This way it is bounded by the node's own
 * connection count.
 *
 * Not cached: the answer changes with every connection, not only with every
 * block, and the open-session index makes it a small read.
 */
function deliveredEver() {
  return db.instance
    .prepare(
      // From the open sessions, not from every address ever seen (R-0912-09:
      // that scanned all 143,000 on a node, 210 ms; this reads ~400, 0.2 ms).
      `SELECT DISTINCT p.address AS address
         FROM peer_session ps INDEXED BY idx_peer_session_live
         JOIN peer_relay_stats s ON s.peer_id = ps.peer_id AND s.first > 0
         JOIN peer p ON p.id = ps.peer_id
        WHERE ps.ended_at IS NULL
        ORDER BY p.address`,
    )
    .all()
    .map((r) => r.address);
}

// How many blocks in a row with nobody credited before this says anything.
//
// Across 2,206 blocks recorded on a live node, the number where no peer was
// credited is zero. Not rare: none, and the longest run is zero. With nothing
// observed in that many tries the true rate sits under about 0.14% (the rule
// of three), which puts a run of three at odds of one in several thousand
// years per node.
//
// Two would also survive that arithmetic - one false alarm per ten years - and
// is still the wrong number, because the arithmetic assumes misses are
// independent and they are probably not. A slow getpeerinfo, an NTP step, a
// hiccup in Core: those hit adjacent blocks, which is exactly the case two
// cannot absorb and three can. A warning that cries wolf once gets dismissed
// forever after, and this one has to be believed the day it matters.
//
// Going the other way buys nothing either. This is not a condition that
// repairs itself, so learning about a wrong clock half an hour sooner changes
// nothing - it just has to arrive the same afternoon rather than the next
// week. Three blocks is about half an hour; twenty, where this started, was
// three and a half hours of a broken install looking perfectly fine.
//
// It doubles as the minimum sample: fewer than three recorded blocks is a
// fresh install, which has nothing to diagnose.
const ATTRIBUTION_SAMPLE = 3;

// The same window the relay profiler matches last_block against. Repeated here
// rather than imported, because requiring the profiler from a query module
// would drag in the RPC client and the ZMQ socket for one number. A test
// asserts the two stay equal, so this cannot drift unnoticed.
const ATTRIBUTION_WINDOW_MS = 2500;

/**
 * Is block attribution actually working, and if not, does the data say why?
 *
 * The failure this exists for is the quiet one. Point this app at a Core on
 * another machine whose clock is a few seconds out, and every block is
 * recorded with nobody credited: the peer tables fill up, the block counter
 * climbs, First % stays at 0 for every peer forever, and nothing anywhere
 * connects the two. The README has carried it as a known limitation for
 * exactly that reason - it was not detectable from inside.
 *
 * The symptom is first_count. One peer credited per block is the normal case,
 * and a run of zeroes is the fault. The cause is nearest_delta_ms: the closest
 * last_block any peer reported, relative to when the block was detected. Under
 * a second when the clocks agree, a steady several seconds when they do not,
 * with the sign saying which way round.
 *
 * Deliberately cautious about blaming the clock. A run of zeroes with a small
 * delta is a real fault too, just not this one, and telling somebody whose
 * clock is fine to go and check their clock costs them an afternoon.
 */
function attributionHealth() {
  const rows = db.instance
    .prepare(
      `SELECT first_count AS firstCount, nearest_delta_ms AS deltaMs
         FROM relay_race
        WHERE first_count IS NOT NULL
        ORDER BY detected_at DESC, id DESC LIMIT ?`,
    )
    .all(ATTRIBUTION_SAMPLE);

  const healthy = { ok: true, blocks: rows.length, reason: null, skewMs: null };
  if (rows.length < ATTRIBUTION_SAMPLE) return healthy;
  // Credited means exactly one match: with two or more nobody is credited
  // (relay-profiler.js, isFirstPeer), so three such blocks are no sign of
  // health (review G7, 15.11.2026).
  if (rows.some((r) => r.firstCount === 1)) return healthy;

  // Nobody credited across the whole sample. Is the clock the explanation?
  const deltas = rows
    .map((r) => r.deltaMs)
    .filter((d) => typeof d === 'number')
    .sort((a, b) => a - b);
  const median = deltas.length ? deltas[Math.floor(deltas.length / 2)] : null;
  const clockIsTheCause = median !== null && Math.abs(median) > ATTRIBUTION_WINDOW_MS;

  return {
    ok: false,
    blocks: rows.length,
    reason: clockIsTheCause ? 'clock' : 'unknown',
    skewMs: clockIsTheCause ? median : null,
  };
}

// What asking cost (03.12.2026): one more round trip to the peer that sent
// the block - its ping, median over the asked blocks of the window. The time
// such blocks came later than the others was mostly not that: asking happens
// when the mempool is full, and those blocks are slower anyway (194 ms "later"
// against a 12 ms ping on the node this was checked on). null with fewer than
// ASKED_PING_MIN asked blocks with a ping.
const ASKED_PING_MIN = 5;
function askedPing(n) {
  const pings = db.instance
    .prepare(`SELECT first_ping_ms AS p FROM (SELECT recon, first_ping_ms FROM relay_race ORDER BY detected_at DESC, id DESC LIMIT ?)
               WHERE recon = 'asked' AND first_ping_ms IS NOT NULL`)
    .all(n).map((r) => r.p).sort((x, y) => x - y);
  if (pings.length < ASKED_PING_MIN) return null;
  const m = pings.length >> 1;
  return Math.round(pings.length % 2 ? pings[m] : (pings[m - 1] + pings[m]) / 2);
}

// How the last hundred blocks were rebuilt (see lib/reconstruction.js), the
// window the block card calls "typical" for the route too
// (ROUTE_MEDIAN_BLOCKS): of those it could be told for, how many came together
// from the mempool alone, how many needed missing transactions asked for and
// what came back on average, how many were downloaded whole. null before the
// first such block. Changes only with a new block.
let reconLastCache = null;
function reconstructionLast(n = ROUTE_MEDIAN_BLOCKS) {
  // Each from the newest block back, not over every block ever: this runs on
  // every request (review 22.12.2026).
  const newest = (where) => db.instance.prepare(`SELECT id FROM relay_race ${where} ORDER BY id DESC LIMIT 1`).get()?.id ?? null;
  const head = { id: newest(''), told: newest('WHERE recon IS NOT NULL') };
  if (head.told == null) return null;
  const key = `${head.id}:${head.told}:${n}`;
  if (reconLastCache && reconLastCache.key === key) return reconLastCache.value;
  const r = db.instance
    .prepare(
      `SELECT COUNT(*) AS blocks,
              SUM(recon = 'mempool') AS mempool,
              SUM(recon = 'asked') AS asked,
              SUM(recon = 'full') AS full,
              AVG(CASE WHEN recon = 'asked' THEN recon_missing_bytes END) AS askedAvgBytes
         FROM (SELECT recon, recon_missing_bytes FROM relay_race ORDER BY detected_at DESC, id DESC LIMIT ?)
        -- An unclear block is left out like an unmeasured one: it is in
        -- neither share, so the shares still add up to the blocks counted.
        WHERE recon IN ('mempool', 'asked', 'full')`,
    )
    .get(n);
  const value = r.blocks
    ? { blocks: r.blocks, mempool: r.mempool, asked: r.asked, full: r.full,
        askedAvgBytes: r.askedAvgBytes == null ? null : Math.round(r.askedAvgBytes),
        askedPingMs: askedPing(n) }
    : null;
  reconLastCache = { key, value };
  return value;
}

module.exports = {
  reconstructionLast,
  latestBlock, blockDetail, earlierBlocks, routeMedian, stratumForBlock, hopPings, deliveredEver, attributionHealth, ATTRIBUTION_WINDOW_MS,
};
