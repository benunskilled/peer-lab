'use strict';

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const config = require('./config');
const logger = require('./logger').make('db');

// relay_observation is defined apart from the rest of SCHEMA because
// rebuildRelayObservation() needs it in two halves: the table under a
// temporary name, filled before anything else exists, and then its indexes
// (built once over the copied rows, not row by row) and triggers (which must
// not fire for the copy, or every lifetime count would double).
//
// WITHOUT ROWID since 14.12.2026: the primary key IS the table. With a rowid,
// the rows and the primary key's own index stored (race_id, peer_id) twice -
// about a fifth of the whole file on a node with 1.4 million observations.
// Nothing reads a rowid of this table.
function relayObservationTable(name) {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  race_id INTEGER NOT NULL REFERENCES relay_race(id),
  peer_id INTEGER NOT NULL REFERENCES peer(id),
  -- Always 1, and read by nothing: the presence of the row IS the
  -- eligibility, which is why peer_relay_stats counts rows rather than
  -- summing this. Still written (as 1) by the relay profiler, the demo seed
  -- and the tests, so it stays: a 1 is stored in no payload bytes at all,
  -- only its type byte in the row header.
  eligible INTEGER NOT NULL DEFAULT 1,
  first INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (race_id, peer_id)
) WITHOUT ROWID;`;
}

const RELAY_OBSERVATION_DEPENDENTS = `
-- peer_id first, but never for a query: nothing reads relay_observation by
-- peer alone, and an index that only said (peer_id) was actively harmful -
-- SQLite preferred it for recentRelayStats()'s GROUP BY and walked the entire
-- history to answer a question about the last 500 blocks. Measured on two
-- million observations: 3.7s that way, 32ms as a race_id range search.
--
-- What does need it is the foreign key. relay_observation.peer_id REFERENCES
-- peer(id), so every row DELETE FROM peer removes has to prove no observation
-- points at it, and without an index whose leftmost column is peer_id that
-- proof is a full scan of this table - per deleted peer. The daily prune drops
-- the feeler peers Core churns through by the hundred, which at two million
-- rows took 25 seconds of exclusive write lock, well past the 10s busy_timeout
-- every other process is waiting on, and growing with the history.
--
-- race_id and first ride along so the index can answer the window aggregate on
-- its own if the planner ever reaches for it again; recentRelayStats() pins
-- itself to the primary key regardless (see queries/peer-ranking.js).
CREATE INDEX IF NOT EXISTS idx_relay_obs_peer_race ON relay_observation(peer_id, race_id, first);
-- Partial on purpose: one row per block rather than one per peer per block,
-- which is the difference between 2,208 rows and 415,490 on a node with a
-- fortnight of history. Counting the blocks that credited more than one peer
-- goes from 104 ms to 0.26 ms, which is what makes it affordable on a status
-- poll; the index itself cost 18 ms to build and 28 KB on that same node.
CREATE INDEX IF NOT EXISTS idx_relay_obs_first ON relay_observation(race_id) WHERE first = 1;

-- The rollup is maintained by the database itself rather than by the writer.
-- A summary table that some code path forgets to update is worse than no
-- summary at all - it is wrong data that looks authoritative - and
-- relay_observation is written from the relay profiler and from tests. With
-- these triggers the invariant
--   peer_relay_stats == SELECT peer_id, COUNT(*), SUM(first) FROM relay_observation
-- holds by construction, in the same transaction as the row itself.
CREATE TRIGGER IF NOT EXISTS trg_relay_observation_insert
AFTER INSERT ON relay_observation
BEGIN
  INSERT INTO peer_relay_stats (peer_id, eligible, first)
  VALUES (NEW.peer_id, 1, NEW.first)
  ON CONFLICT(peer_id) DO UPDATE SET
    eligible = peer_relay_stats.eligible + 1,
    first = peer_relay_stats.first + NEW.first;
END;

-- Not for a row of a block older than the relay retention (meta
-- relay_kept_from_race, queries/maintenance.js pruneOldRelayRows): those rows
-- go to save space while the lifetime counts they make up stay.
CREATE TRIGGER IF NOT EXISTS trg_relay_observation_delete
AFTER DELETE ON relay_observation
WHEN OLD.race_id >= COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'relay_kept_from_race'), 0)
BEGIN
  UPDATE peer_relay_stats
     SET eligible = eligible - 1, first = first - OLD.first
   WHERE peer_id = OLD.peer_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_relay_observation_update
AFTER UPDATE OF first ON relay_observation
BEGIN
  UPDATE peer_relay_stats
     SET first = first - OLD.first + NEW.first
   WHERE peer_id = NEW.peer_id;
END;
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS peer (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  address TEXT NOT NULL UNIQUE,   -- ip:port, as reported by Bitcoin Core
  first_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_session (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  peer_id INTEGER NOT NULL REFERENCES peer(id),
  core_peer_id INTEGER,           -- Bitcoin Core's own transient peer "id" for this session
  direction TEXT NOT NULL,        -- inbound | outbound
  connection_type TEXT NOT NULL,  -- manual | outbound-full-relay | block-relay-only | inbound | feeler | addr-fetch
  -- Core's own name for the network this connection runs over: ipv4 | ipv6 |
  -- onion | i2p | cjdns | not_publicly_routable. Taken from getpeerinfo rather
  -- than guessed from the address, because the address does not carry it: an
  -- inbound Tor peer arrives from the local Tor proxy and shows up under that
  -- proxy's plain IPv4 address. Guessing from the string classified those as
  -- ordinary local peers. NULL on rows written before this column existed.
  network TEXT,
  subver TEXT,
  -- What the peer said about itself in its version message, and what Core
  -- has learned about its chain since. Recorded, not yet acted on.
  --
  -- A peer that offers no services at all, refuses transactions, and whose
  -- chain Core never learns is not a node that can hand us a block - it is
  -- something else holding a connection open. Today such a peer counts as
  -- eligible for every race exactly like a full node, which quietly inflates
  -- the number every ranking is measured against. Whether that should change
  -- is a question for data, not for an argument, so this writes the three
  -- fields down and changes nothing else.
  --
  -- services: Core's servicesnames, comma-joined. '' means NODE_NONE - the
  -- peer advertises nothing. NULL means Core did not report the field.
  services TEXT,
  -- relay_txes: the version message's fRelay. 0 means "send me no
  -- transactions". NULL for rows written before this column existed.
  relay_txes INTEGER,
  -- synced_headers: overwritten on every poll, unlike the two above which are
  -- fixed for the life of a connection. -1 means Core has never seen a header
  -- from this peer and has no idea what chain it is on.
  synced_headers INTEGER,
  -- hb_to: Core's bip152_hb_to - whether Core has picked this peer as one of
  -- its (at most three) high-bandwidth compact-block peers, which send a new
  -- block straight away instead of announcing it first. Overwritten on every
  -- poll; it changes whenever another peer delivers a block first. NULL for
  -- rows written before this column existed, or when Core did not report it.
  hb_to INTEGER,
  -- hb_from: Core's bip152_hb_from - the other way round: this peer has picked
  -- this node as one of its own high-bandwidth peers, so Core sends it a new
  -- block straight away. Overwritten on every poll like hb_to; no history.
  hb_from INTEGER,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  min_ping_ms REAL,
  last_ping_ms REAL
);
-- No standalone index on peer_session(peer_id): idx_peer_session_peer_started
-- below starts with the same column, so SQLite uses it for a plain peer_id
-- lookup and for the foreign key check of DELETE FROM peer.
--
-- idx_peer_session_open (peer_id, ended_at) is gone since 14.12.2026: the
-- lookups of a peer's open session take the partial idx_peer_session_live or
-- walk that one peer's sessions newest first. Measured on 20,000 peers and
-- 100,000 sessions without it: the ranking 6.8 -> 6.3 ms, the offline manual
-- peers 0.16 -> 0.21 ms, the daily feeler prune 1.3 -> 1.6 ms - noise, against
-- one more index for every session write to keep up to date.
DROP INDEX IF EXISTS idx_peer_session_open;

CREATE INDEX IF NOT EXISTS idx_peer_session_peer_started ON peer_session(peer_id, started_at DESC);
-- Partial index over just the currently-open sessions. liveSummary() runs
-- a WHERE ended_at IS NULL filter on every /api/status poll and on every
-- widget refresh; without this it scanned the whole (permanently growing)
-- session table just to count a few dozen live rows.
CREATE INDEX IF NOT EXISTS idx_peer_session_live
  ON peer_session(peer_id, direction, connection_type) WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS trusted_peer (
  address TEXT PRIMARY KEY,
  label TEXT,
  -- Set by hand: this peer stays, whatever the measurement says. Slot Fill
  -- neither displaces it for a better candidate nor retires it when it goes
  -- offline - the two ways a manual peer can otherwise lose its slot. It is
  -- the default for anything added by hand, because typing an address in is
  -- already the decision; a promotion by Slot Fill itself is not, and
  -- arrives unset, or the loop would freeze itself out of every slot it filled.
  kept INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- Address-book candidates the slot fill has put to Core, and whether Core
-- connected to them. One that did not is left alone for a day if Core could
-- not reach it, a week otherwise; the rows are
-- dropped after a month. The candidate on trial right now is in meta
-- (slot_fill_trial), as one JSON value. Per address, the last trial: why it
-- ended (ok, no_connection, no_services, height_unknown, height_wrong,
-- disguised; removed for one taken out by hand; offline for one retired), when
-- it began, and the network (clearnet, tor, i2p) - what the app log said, kept
-- where a restart does not take it.
CREATE TABLE IF NOT EXISTS slot_fill_tried (
  address TEXT PRIMARY KEY,
  tried_at INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  reason TEXT,
  started_at INTEGER,
  network TEXT
);

CREATE TABLE IF NOT EXISTS relay_race (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  block_hash TEXT NOT NULL UNIQUE,
  block_height INTEGER,
  detected_at INTEGER NOT NULL,  -- ms since epoch, derived from the hrtime capture
  -- What block attribution saw: how many peers were credited, and the signed
  -- distance from the detection instant to the closest last_block any peer
  -- reported (about -5000 every time on a node whose Core clock is 5 s behind).
  first_count INTEGER,
  nearest_delta_ms INTEGER,
  -- The block's route: when Core had a new template ready after it, the
  -- delivering peer's ping, and how many transactions the template carried.
  template_ms REAL,
  first_ping_ms REAL,
  template_tx INTEGER,
  -- Who mined it, from the coinbase (lib/pool-id.js). pool_source NULL means
  -- not looked at yet, 'none' that the block says nothing.
  pool_name TEXT,
  pool_tag TEXT,
  pool_source TEXT,
  -- How Core rebuilt it from its compact form (reconstruction.js), the bytes
  -- it had to ask for, and its size.
  recon TEXT,
  recon_missing_bytes INTEGER,
  block_size INTEGER,
  -- Whether the delivering peer was high-bandwidth in the poll before it.
  first_hb INTEGER,
  -- What the template would carry at each blockmintxfee, as JSON
  -- [[sat/vB, transactions, fee sats], ...] (lib/template-fees.js).
  template_fees TEXT
);

${relayObservationTable('relay_observation')}

-- "The latest block" and "the last N races" go by when they came, not by the
-- order they were written in: a race checked with Core again is written ten
-- minutes late, and of two blocks moments apart the second can be written
-- first (review G5, 15.11.2026).
CREATE INDEX IF NOT EXISTS idx_relay_race_detected ON relay_race(detected_at DESC, id DESC);

-- Running per-peer totals over relay_observation, maintained incrementally by
-- the relay profiler as each race is recorded.
--
-- relay_observation is only pruned in part (rows of old blocks that were not
-- a First, after config.relayObservationRetentionDays; the counts here stay),
-- and before that it grew without bound: roughly one row per connected peer per block, so a node holding ~50
-- connections accumulates millions of rows a year. peerRanking() used to
-- GROUP BY across that entire table twice on every single poll, so the cost
-- of the main dashboard query grew linearly with the app's own lifetime.
-- Keeping the raw rows and reading one summary row per peer gives identical
-- numbers at constant cost.
CREATE TABLE IF NOT EXISTS peer_relay_stats (
  peer_id INTEGER PRIMARY KEY REFERENCES peer(id),
  eligible INTEGER NOT NULL DEFAULT 0,
  first INTEGER NOT NULL DEFAULT 0
);

${RELAY_OBSERVATION_DEPENDENTS}
CREATE TABLE IF NOT EXISTS stratum_pool (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  -- 0: unticked in the list, out of the race and the table, its races kept
  -- for a tick later (27.11.2026). enabled is then 0 as well.
  chosen INTEGER NOT NULL DEFAULT 1,
  UNIQUE(host, port)
);

CREATE TABLE IF NOT EXISTS stratum_race (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prevhash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stratum_race_created ON stratum_race(created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS stratum_observation (
  race_id INTEGER NOT NULL REFERENCES stratum_race(id),
  pool_id INTEGER NOT NULL REFERENCES stratum_pool(id),
  latency_ms REAL,               -- NULL = miss (no notify within the race timeout)
  rank INTEGER,
  PRIMARY KEY (race_id, pool_id)
);
-- (pool_id, latency_ms) also serves every plain pool_id lookup, so there is
-- no separate index on pool_id alone. It was built for the median/P90
-- lookups (gone since 04.11.2026) and is kept: the plain pool_id lookups
-- still need an index, and this one is already on every install.
CREATE INDEX IF NOT EXISTS idx_stratum_obs_pool_latency ON stratum_observation(pool_id, latency_ms);

-- "Find your fastest pool" (lib/stratum-auto.js): every listed pool in the
-- test run, its place in it and, once tested, what it did. The run itself
-- (running or done, since when, whose pool is "yours") is in meta.
CREATE TABLE IF NOT EXISTS stratum_auto_pool (
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  pool_id INTEGER,
  status TEXT NOT NULL,          -- queued | probe | final | done
  pos INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER,
  ended_at INTEGER,
  blocks INTEGER,
  misses INTEGER,
  reports INTEGER,
  score_ms REAL,
  vs_own_ms REAL,
  paired INTEGER,                -- blocks "vs yours" rests on: both had a row
  first_ms REAL,                 -- behind the first job of each block, the ranking's measure
  firsts INTEGER,                -- of its blocks, how many it was first on
  PRIMARY KEY (host, port)
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- Kept by test builds before 14.11.2026, written and never read.
DROP TABLE IF EXISTS promoted_peer;

-- Audit trail for the manual slots (src/lib/peer-rotation/log.js): a peer
-- the slot fill added or retired, and one added or disconnected by hand, so
-- the dashboard can show what changed without the user having to dig through
-- container logs. Trimmed to its last thirty rows on every write, never by
-- age. (The name is from the rotation it used to log.)
CREATE TABLE IF NOT EXISTS rotation_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,             -- promote | retire | bumped | manual | unmanual | disconnect | rejected
  address TEXT NOT NULL,
  replaced_address TEXT,            -- the peer a manual add pushed out
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_rotation_log_at ON rotation_log(at DESC);

-- The node's traffic per UTC day (see lib/traffic.js).
CREATE TABLE IF NOT EXISTS traffic_day (
  day  TEXT PRIMARY KEY,
  recv INTEGER NOT NULL DEFAULT 0,
  sent INTEGER NOT NULL DEFAULT 0
);

-- Connections that synced from this node and the bytes of blocks they took
-- (see lib/sync-help.js). No address: Core's connection id and start time,
-- "id|conntime", only tell connections apart. Never pruned; a row per sync.
CREATE TABLE IF NOT EXISTS sync_help (
  conn        TEXT PRIMARY KEY,
  network     TEXT,
  started_at  INTEGER NOT NULL,
  block_bytes INTEGER NOT NULL,
  seen_at     INTEGER NOT NULL
);
`;

// A fresh install starts with no pool at all (25.11.2026): the user picks
// from the list of public pools (data/stratum-pools.json) or adds their own.
// Installs from before keep the eight pools they were given then - they are
// rows like any other, and the list shows them ticked.

// A VACUUM is only worth its exclusive lock if this share of the file is
// actually free space waiting to be reclaimed.
const VACUUM_MIN_FREE_FRACTION = 0.1;

let db;

/**
 * SQLITE_BUSY in any of its forms - "database is locked", BUSY_SNAPSHOT,
 * BUSY_RECOVERY. better-sqlite3 puts the extended code on `code`.
 */
function isBusy(err) {
  return /^SQLITE_BUSY/.test(String(err && err.code)) || /database is locked/.test(String(err && err.message));
}

// A short synchronous pause: open() is synchronous and runs before anything
// else in the process, so there is nothing else to let run in the meantime.
function pauseMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// The guarded delete trigger, as in SCHEMA (guardDeleteTrigger, resetPeerData).
const DELETE_TRIGGER = `CREATE TRIGGER trg_relay_observation_delete
AFTER DELETE ON relay_observation
WHEN OLD.race_id >= COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'relay_kept_from_race'), 0)
BEGIN
  UPDATE peer_relay_stats
     SET eligible = eligible - 1, first = first - OLD.first
   WHERE peer_id = OLD.peer_id;
END;`;

/**
 * Open the shared database, and on a fresh install keep trying while the
 * other three processes set it up.
 *
 * All four open the same new file in the same second. busy_timeout covers
 * most of what follows, but not all of it: the very first switch to WAL, and
 * a read transaction asked to upgrade after another process wrote, can still
 * answer "database is locked" at once - on GitHub's Linux runners 2 of 60
 * processes in test/first-start.test.js did, where macOS showed none. Every
 * step here is idempotent (CREATE ... IF NOT EXISTS, INSERT OR IGNORE
 * seeding), so the whole setup is simply run
 * again on a fresh connection a moment later, up to about half a minute.
 */
function open({ cacheKiB } = {}) {
  if (db) return db;
  const dir = path.dirname(config.sqlitePath);
  fs.mkdirSync(dir, { recursive: true });
  for (let attempt = 1; ; attempt++) {
    try {
      return openOnce(cacheKiB);
    } catch (err) {
      try {
        if (db) db.close();
      } catch {
        // the connection is being thrown away either way
      }
      db = null;
      if (!isBusy(err) || attempt >= 40) throw err;
      logger.debug('database busy while setting up, trying again', { attempt, error: err.message });
      pauseMs(100 + Math.floor(Math.random() * 400));
    }
  }
}

function openOnce(cacheKiB) {
  db = new Database(config.sqlitePath);
  // First, before anything that takes a lock. On a fresh install all four
  // processes open this file at the same moment, and switching it to WAL is
  // itself a write: with the timeout still at its default of zero, the
  // losers of that race failed with SQLITE_BUSY and the process died on its
  // first boot. Why ten seconds is explained below.
  db.pragma('busy_timeout = 10000');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  // A checkpoint copies the log back into the file but leaves the -wal file
  // at its largest size. After a VACUUM - which goes through the log whole -
  // that was a second copy of the database on disk until all four processes
  // closed (review 16.12.2026). With a limit, the next checkpoint that can
  // reset the log cuts it down to this size.
  db.pragma(`journal_size_limit = ${16 * 1024 * 1024}`);
  // Each process has its own page cache, up to 16 MB by better-sqlite3's
  // default. One that reads little gets less (R-0612-02): the pages it does
  // miss still come from the system's file cache.
  if (cacheKiB) db.pragma(`cache_size = -${Math.floor(cacheKiB)}`);
  // Four separate processes (dashboard, peer-profiler, relay-profiler,
  // stratum-race) each hold their OWN connection to this same file. WAL
  // mode lets them read concurrently, but a writer can still briefly block
  // another writer - and peer-profiler's daily retention
  // prune (a multi-statement transaction) and its weekly VACUUM hold a
  // write lock far longer than the single-row inserts every other process
  // normally does. Without a busy_timeout, any OTHER connection's write
  // that lands during that window fails immediately with SQLITE_BUSY
  // instead of just waiting the (usually well under a second) for it to
  // clear - for stratum-race.js specifically, an unhandled failure there
  // used to crash the whole process, silently dropping every pool
  // connection and losing in-flight race data (see stratum-race.js). This
  // makes every connection wait up to 10s and retry instead - the timeout
  // set at the top of this function.
  db.exec(SCHEMA);
  rebuildRelayObservation();
  addChosenColumn();
  addPairedColumn();
  addLaterColumns();
  guardDeleteTrigger();
  movePools();
  // Which Bitcoin network this file belongs to (config resolveSqlitePath).
  db.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES ('network', ?)`).run(config.bitcoin.network);
  // The UTC day the sync count began (lib/sync-help.js): "since 11 Dec 2026".
  db.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES ('sync_help_since', ?)`).run(new Date().toISOString().slice(0, 10));
  endOldRun();
  logger.info('database ready', { path: config.sqlitePath });
  return db;
}

// A test build of "Find your fastest pool" kept five pools as 'top', timed
// behind the first pool and for as long as it liked: no result of this one.
// That run ends here; the pools it had racing stay, as the owner's choice
// (R-2911-01). The owner starts a new run.
// So does one whose "vs yours" is a difference of two means, from before
// it was taken block by block (no paired count) - R-2911-01.
function endOldRun() {
  db.transaction(() => {
    const old = db.prepare(`SELECT 1 FROM stratum_auto_pool
      WHERE status = 'top' OR (status = 'done' AND vs_own_ms IS NOT NULL AND paired IS NULL) LIMIT 1`).get();
    if (!old) return;
    db.prepare(`DELETE FROM stratum_auto_pool`).run();
    db.prepare(`DELETE FROM meta WHERE key = 'stratum_auto'`).run();
  }).immediate();
}

// The delete trigger of a database from before the relay retention lowered
// the lifetime counts for every row: replaced once with the guarded one
// (SCHEMA), in one transaction so the rollup is never left unmaintained.
function guardDeleteTrigger() {
  const row = db.prepare(`SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'trg_relay_observation_delete'`).get();
  if (row && /relay_kept_from_race/.test(row.sql)) return;
  db.transaction(() => {
    const again = db.prepare(`SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'trg_relay_observation_delete'`).get();
    if (again && /relay_kept_from_race/.test(again.sql)) return;
    db.prepare('DROP TRIGGER IF EXISTS trg_relay_observation_delete').run();
    db.exec(DELETE_TRIGGER);
  }).immediate();
}

/**
 * relay_observation from before 14.12.2026 has a rowid: rebuilt once as
 * WITHOUT ROWID (see relayObservationTable), in one IMMEDIATE transaction -
 * copy, drop the old table with its indexes and triggers, rename, then build
 * the indexes and triggers again. A failure or a kill anywhere rolls it all
 * back, and the next start does it again.
 *
 * All four processes run this in open() at the same time after an update.
 * The first to get the write lock rebuilds; the others look again once they
 * have it and find nothing to do. On a long-lived node the rebuild can hold
 * the lock past the 10 s busy_timeout: a process waiting for it then gets
 * SQLITE_BUSY, which open() answers by opening again a moment later, for up
 * to 40 attempts of up to 10 s each. Nothing measures in that time - no
 * process is past open() - so no race is lost to it.
 *
 * The old pages go to the free list; a VACUUM right after the rebuild gives
 * them back to the disk (if it fails, the weekly maybeVacuum does).
 */
function hasRowidRelayObservation() {
  const row = db.prepare(`SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'relay_observation'`).get();
  return !!row && !/\)\s*WITHOUT\s+ROWID\s*$/i.test(row.sql);
}
// The copy goes through the log and the VACUUM after it writes the file
// once more: about three times the database's size, free, or the rebuild
// fails late - and on every start again (review 16.12.2026).
function roomForRebuild() {
  try {
    const { bavail, bsize } = fs.statfsSync(path.dirname(config.sqlitePath));
    const size = fs.statSync(config.sqlitePath).size;
    return { ok: bavail * bsize >= 3 * size, free: bavail * bsize, size };
  } catch {
    return { ok: true };
  }
}
// A rebuild that failed for a reason other than busy is not tried again for
// a day: each of the four processes would copy the whole table again on every
// start (review 17.12.2026).
const REBUILD_RETRY_MS = 24 * 60 * 60 * 1000;
function rebuildFailedRecently() {
  const row = db.prepare(`SELECT value FROM meta WHERE key = 'relay_obs_rebuild_failed_at'`).get();
  return !!row && Date.now() - Number(row.value) < REBUILD_RETRY_MS;
}
function rebuildRelayObservation() {
  if (!hasRowidRelayObservation()) return;
  if (rebuildFailedRecently()) {
    logger.debug('relay_observation rebuild failed within the last day - going on with the old table');
    return;
  }
  const room = roomForRebuild();
  if (!room.ok) {
    logger.warn('not enough free disk for the relay_observation rebuild - going on with the old table', { free: room.free, size: room.size });
    return;
  }
  logger.info('rebuilding relay_observation without rowid, once - the other processes wait for it');
  const started = Date.now();
  let rows;
  try {
    rows = db.transaction(() => {
      if (!hasRowidRelayObservation()) return null;
      db.exec(`DROP TABLE IF EXISTS relay_observation_new;
        ${relayObservationTable('relay_observation_new')}`);
      // In key order, so the new table is written front to back.
      const n = db.prepare(`INSERT INTO relay_observation_new (race_id, peer_id, eligible, first)
        SELECT race_id, peer_id, eligible, first FROM relay_observation ORDER BY race_id, peer_id`).run().changes;
      // Takes the old indexes and triggers with it. No foreign key points at
      // relay_observation, so the drop checks nothing.
      db.exec(`DROP TABLE relay_observation;
        ALTER TABLE relay_observation_new RENAME TO relay_observation;
        ${RELAY_OBSERVATION_DEPENDENTS}`);
      return n;
    }).immediate();
  } catch (err) {
    // Busy: open() opens again and the rebuild is tried again. Anything else -
    // a full disk above all, as the copy goes through the WAL first - rolls
    // back whole and leaves the table as it was, which every query here still
    // reads and prunes: carry on with it and try again at the next start,
    // rather than stop all four processes on every start (review 14.12.2026).
    if (isBusy(err)) throw err;
    logger.warn('relay_observation rebuild failed - going on with the old table, trying again in a day', { error: err.message });
    try {
      db.prepare(`INSERT INTO meta (key, value) VALUES ('relay_obs_rebuild_failed_at', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(Date.now()));
    } catch (markErr) {
      // A full disk may refuse this too: then the next start tries again.
      logger.debug('could not note the failed rebuild', { error: markErr.message });
    }
    return;
  }
  if (rows == null) return;
  // The copy went through the write-ahead log, which keeps its size on disk
  // until it is truncated: give that back now rather than carry it around.
  // And the old pages back to the disk at once, at start-up: the other
  // processes may already be past open() and writing, and then wait on it
  // (busy_timeout, and recordWithRetry for a race). Left to the weekly
  // VACUUM, the file stayed a fifth
  // larger for days, and that VACUUM would lock it while races are measured.
  // On a copy of a real database (1.45M rows): 116 MB before, 131 MB after
  // the rebuild, 70 MB after this, in under half a second (14.12.2026).
  // In WAL mode the vacuumed copy is written to the log first, so the
  // truncate comes after it.
  try {
    db.exec('VACUUM');
  } catch (err) {
    logger.warn('VACUUM after the rebuild failed - the weekly one will do it', { error: err.message });
  }
  // A checkpoint that a reader holds up does not throw: it says busy.
  try {
    const cp = db.pragma('wal_checkpoint(TRUNCATE)')[0];
    if (cp && cp.busy) logger.info('WAL not truncated after the rebuild - a reader held it; a later checkpoint cuts it to the size limit');
  } catch (err) {
    logger.debug('could not truncate the WAL after the rebuild', { error: err.message });
  }
  logger.info('relay_observation rebuilt without rowid', { rows, ms: Date.now() - started });
}

// stratum_auto_pool.paired came after the first test builds (as chosen below).
function addPairedColumn() {
  if (db.prepare(`SELECT 1 FROM pragma_table_info('stratum_auto_pool') WHERE name = 'paired'`).get()) return;
  try {
    db.exec(`ALTER TABLE stratum_auto_pool ADD COLUMN paired INTEGER`);
  } catch (err) {
    if (!/duplicate column/i.test(err.message)) throw err;
  }
}

// Columns that came after the tables (as chosen below): relay_race.template_fees
// with the blockmintxfee advice, stratum_auto_pool.first_ms and firsts with
// the ranking behind the first job (02.12.2026).
function addColumn(table, column, type) {
  if (db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column)) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  } catch (err) {
    if (!/duplicate column/i.test(err.message)) throw err;
  }
}
function addLaterColumns() {
  addColumn('relay_race', 'template_fees', 'TEXT');
  // The node's blockmintxfee when the template was built, sat/vB (03.12.2026).
  addColumn('relay_race', 'template_minfee', 'REAL');
  // The same template's fees about five minutes on, as a block found then
  // would carry them (review 13.12.2026; relay-profiler readMidFees).
  addColumn('relay_race', 'template_fees_mid', 'TEXT');
  // How many peers were connected at the block, kept when its per-peer rows
  // age out (relay retention, 03.12.2026).
  addColumn('relay_race', 'peers_n', 'INTEGER');
  // Whether a pool's first job on the block carried transactions (1) or only
  // the coinbase (0); null before it was recorded or when the pool sent no list.
  addColumn('stratum_observation', 'with_txs', 'INTEGER');
  addColumn('stratum_auto_pool', 'first_ms', 'REAL');
  addColumn('stratum_auto_pool', 'firsts', 'INTEGER');
  // The final: the fastest ten head to head on the same blocks (03.12.2026).
  addColumn('stratum_auto_pool', 'final_ms', 'REAL');
  addColumn('stratum_auto_pool', 'final_firsts', 'INTEGER');
  addColumn('stratum_auto_pool', 'final_blocks', 'INTEGER');
  addColumn('stratum_auto_pool', 'final_reports', 'INTEGER');
  // "empty job first", saved with the pool's 10 test blocks (review R-1212-05
  // #8): read later from every race of the run, it took in warm-up jobs and
  // blocks outside its sample, and aged out with them.
  addColumn('stratum_auto_pool', 'empty_first', 'INTEGER');
  // Who brings transactions (tx-supply.js, 05.12.2026): in how many polls of
  // the session Core's last_transaction moved, out of how many, the last one
  // (unix seconds) and the bytes of tx, inv and getdata the peer sent.
  // Recorded, not shown yet. Since 06.12. (R-0612-01) also the seconds those
  // polls spanned, and the inv and getdata bytes this node sent the peer:
  // its getdata asks us, ours asks it.
  for (const c of ['tx_polls', 'tx_new_polls', 'last_tx_at', 'rx_tx_bytes', 'rx_inv_bytes', 'rx_getdata_bytes',
    'tx_observed_s', 'sent_inv_bytes', 'sent_getdata_bytes']) {
    addColumn('peer_session', c, 'INTEGER');
  }
  // The blockmintxfee advice reads the latest blocks with fees (fee-advice.js):
  // without this, every block of a long history before them is walked first.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_relay_race_fees ON relay_race(id) WHERE template_fees IS NOT NULL`);
}

// CKPool's EU name eusolo.ckpool.org leads to its new French server since
// about 12.12.2026 and left the list in 1.5.0 for frsolo (France) and desolo
// (Germany). A ticked eusolo is unticked - its numbers kept, mostly from
// Germany - and the French server ticked in its place, so the two are not
// mixed and the same server never races twice. Not while a pools test runs:
// its pools stay as they are until it ends, and the next open moves it. A
// test that ends puts back the pools from before it, eusolo too: the next
// open moves it again, and the two are never ticked at once.
//
// DownUnderPool moved from port 3333 to 3336 (23.12.2026, 1.6.0), the same way.
const MOVED_POOLS = [
  { from: { host: 'eusolo.ckpool.org', port: 3333 }, to: { label: 'CKPool Solo France', host: 'frsolo.ckpool.org', port: 3333 } },
  { from: { host: 'mine.downunderpool.xyz', port: 3333 }, to: { label: 'DownUnderPool', host: 'mine.downunderpool.xyz', port: 3336 } },
];
function movePools() {
  db.transaction(() => {
    // The pools test's state (stratum-auto.js readState).
    const run = db.prepare(`SELECT value FROM meta WHERE key = 'stratum_auto'`).get();
    try {
      if (run && JSON.parse(run.value).state === 'running') return;
    } catch {
      // unreadable: the test reads it as off too
    }
    for (const { from, to } of MOVED_POOLS) {
      const old = db.prepare(`SELECT id, enabled FROM stratum_pool WHERE lower(host) = ? AND port = ? AND chosen = 1`).get(from.host, from.port);
      if (!old) continue;
      db.prepare(`UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE id = ?`).run(old.id);
      const row = db.prepare(`SELECT id FROM stratum_pool WHERE lower(host) = ? AND port = ?`).get(to.host, to.port);
      if (row) {
        db.prepare(`UPDATE stratum_pool SET chosen = 1, enabled = MAX(enabled, ?), label = ? WHERE id = ?`).run(old.enabled, to.label, row.id);
      } else {
        db.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES (?, ?, ?, ?, 1, ?)`)
          .run(to.label, to.host, to.port, old.enabled, Date.now());
      }
      logger.info('pool moved to its new address', { label: to.label, host: to.host, port: to.port, paused: !old.enabled });
    }
  }).immediate();
}

// stratum_pool.chosen came with 1.1.0; a database from 1.0 gets it here.
// All four processes open at once: the one that loses the race to add it
// is told the column exists, which is all it wanted.
function addChosenColumn() {
  if (db.prepare(`SELECT 1 FROM pragma_table_info('stratum_pool') WHERE name = 'chosen'`).get()) return;
  try {
    db.exec(`ALTER TABLE stratum_pool ADD COLUMN chosen INTEGER NOT NULL DEFAULT 1`);
  } catch (err) {
    if (!/duplicate column/i.test(err.message)) throw err;
  }
}

// Held for the life of the process rather than compiled per call. This is on
// two hot paths - once per connected peer per 15-second poll, and once per
// connected peer inside the relay profiler's per-block write transaction - so
// at ~200 peers it was compiling 400 statements every poll. Measured: the peer
// poll went 4.58ms -> 1.45ms and the block write transaction 8.25ms -> 4.00ms,
// which is time this process holds the write lock against the other three.
//
// Lazily initialised because `db` does not exist until open() runs. Reading
// first is deliberate: after the first sighting of a peer the row is always
// already there, so the common path is a single indexed SELECT and no write.
let getPeerStmt = null;
let insertPeerStmt = null;
function getOrCreatePeer(address) {
  if (!getPeerStmt) {
    getPeerStmt = db.prepare(`SELECT * FROM peer WHERE address = ?`);
    insertPeerStmt = db.prepare(`INSERT OR IGNORE INTO peer (address, first_seen_at) VALUES (?, ?)`);
  }
  const existing = getPeerStmt.get(address);
  if (existing) return existing;
  insertPeerStmt.run(address, Date.now());
  return getPeerStmt.get(address);
}

// DELETEs (the prunes in queries/maintenance.js) free up rows but SQLite
// never shrinks the file on disk for them on its own - only VACUUM reclaims that
// space. VACUUM briefly needs up to ~2x the file's current size and
// rewrites the whole thing, so it's throttled to at most once a week
// (tracked in `meta`) rather than run after every prune - the DB stays
// small enough at this app's scale that a weekly rewrite is unnoticeable,
// but there's no reason to pay that I/O cost daily for no extra benefit.
const VACUUM_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
function maybeVacuum() {
  const row = db.prepare(`SELECT value FROM meta WHERE key = 'last_vacuum_at'`).get();
  const last = row ? Number(row.value) : 0;
  if (Date.now() - last < VACUUM_INTERVAL_MS) return false;

  // A calendar is the wrong trigger for this. VACUUM rewrites the entire file
  // under an exclusive lock, and most weeks there is little to reclaim. Back
  // when relay_observation was never pruned, the only deletions were feeler
  // sessions and expired stratum history: measured on a year-old database,
  // freelist_count was 0, and the VACUUM took eleven seconds on NVMe to
  // reclaim nothing. On the SD or USB storage an Umbrel usually runs on,
  // considerably longer.
  //
  // The daily prunes do more now - relay rows past the retention, inbound
  // peers that never delivered first (queries/maintenance.js) - but once the
  // retention has caught up, a day frees about what the next day's rows
  // take, and SQLite fills free pages before it grows the file. A large free
  // share is left by one-off events: the retention working off a long
  // history in its first weeks, or the relay_observation rebuild in open()
  // (rebuildRelayObservation), which frees the old table whole.
  //
  // That matters beyond wasted I/O. The exclusive lock outlasts the 10s
  // busy_timeout that db.js sets *because of* this VACUUM, so a block landing
  // inside the window loses its race - the one kind of data this app cannot
  // reconstruct. Ask the file whether there is anything to reclaim instead,
  // which makes this a no-op in the normal case and lets it run after an
  // unusually large prune or the rebuild, the only cases it is for.
  const freePages = db.pragma('freelist_count', { simple: true });
  const totalPages = db.pragma('page_count', { simple: true });
  if (!totalPages || freePages / totalPages < VACUUM_MIN_FREE_FRACTION) {
    // Still stamp it, so this check runs weekly rather than on every prune.
    db.prepare(`INSERT INTO meta (key, value) VALUES ('last_vacuum_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(String(Date.now()));
    logger.debug('skipped VACUUM - nothing worth reclaiming', { freePages, totalPages });
    return false;
  }
  logger.info('running VACUUM', { freePages, totalPages });
  db.exec('VACUUM');
  // The vacuumed copy went through the log: give that space back now. A
  // reader may hold it up; journal_size_limit then cuts it later.
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (err) {
    logger.debug('could not truncate the WAL after VACUUM', { error: err.message });
  }
  db.prepare(`INSERT INTO meta (key, value) VALUES ('last_vacuum_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(String(Date.now()));
  return true;
}

// Recomputes the rollup from the raw observations. Not used on any hot path -
// it exists so the invariant is testable, and as a repair hatch. After the
// relay retention it counts only the rows still there: lower than the
// lifetime counts, so not for a database the retention has worked on.
function rebuildRelayStats() {
  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM peer_relay_stats`).run();
    db.prepare(
      `INSERT INTO peer_relay_stats (peer_id, eligible, first)
       SELECT peer_id, COUNT(*), COALESCE(SUM(first), 0) FROM relay_observation GROUP BY peer_id`,
    ).run();
  });
  tx();
}

/**
 * Throw away all peer measurement data and start counting again, keeping the
 * manual peers themselves.
 *
 * The point of the feature: after changing something that invalidates the
 * history - switching Core to clearnet-only, moving the node, fixing a bug in
 * how blocks were timed - the lifetime percentages describe a world that no
 * longer exists, and there is no honest way to read them. The eight peers
 * found the hard way should not have to be found again for that.
 *
 * The manual set survives, and two things make that true rather than merely
 * nominal. A manual peer at 0 of 0 blocks sits inside the new-peer grace, so
 * no challenger displaces it while the new record builds. But a manual peer that happens to be offline is judged by
 * a different rule - how long it has been away - and that rule reads two
 * things a plain wipe destroys:
 *
 *   - its manual sessions, which say Core has really held it (everManual).
 *     Without them a protected peer reads as an address that never stood up,
 *     the one kind of protected peer Slot Fill does retire.
 *   - trusted_peer.created_at, the clock an offline peer with no closed
 *     session is timed from. Left at the day it was added, a peer reset while
 *     offline was already past its grace on the next tick.
 *
 * So the manual sessions of manual peers are kept, with their peer rows, and
 * created_at is set to now: every manual peer starts the new record with a
 * fresh offline grace, as if it had just joined.
 *
 * relay_observation is emptied with the delete trigger dropped for the
 * duration. It maintains peer_relay_stats one row at a time, which is right
 * for a handful of rows and wrong for a hundred thousand - and pointless here,
 * since the rollup is being cleared in the same breath.
 */
function resetPeerData() {
  const before = storageBreakdown().peerData;
  const tx = db.transaction(() => {
    db.prepare(`DROP TRIGGER IF EXISTS trg_relay_observation_delete`).run();
    try {
      db.prepare(`DELETE FROM relay_observation`).run();
      db.prepare(`DELETE FROM peer_relay_stats`).run();
      db.prepare(`DELETE FROM relay_race`).run();
      db.prepare(
        `DELETE FROM peer_session
          WHERE NOT (connection_type = 'manual'
                     AND peer_id IN (SELECT p.id FROM peer p JOIN trusted_peer tp ON tp.address = p.address))`,
      ).run();
      db.prepare(`DELETE FROM slot_fill_tried`).run();
      // The top row's "peer before" (peer-rotation/fill.js) is history too.
      db.prepare(`DELETE FROM meta WHERE key = 'slot_fill_last_try'`).run();
      db.prepare(`DELETE FROM rotation_log`).run();
      // Nothing is older than the retention any more.
      db.prepare(`DELETE FROM meta WHERE key = 'relay_kept_from_race'`).run();
      db.prepare(`DELETE FROM peer WHERE id NOT IN (SELECT peer_id FROM peer_session)`).run();
    } finally {
      // Recreated inside the same transaction, so a failure anywhere above
      // rolls the whole thing back and cannot leave the rollup unmaintained.
      db.exec(DELETE_TRIGGER);
    }
    // Give every surviving manual peer its (empty) peer row back, so it shows
    // up in the ranking immediately instead of only once Core reconnects it.
    const addresses = db.prepare(`SELECT address FROM trusted_peer`).all();
    const insert = db.prepare(`INSERT OR IGNORE INTO peer (address, first_seen_at) VALUES (?, ?)`);
    for (const row of addresses) insert.run(row.address, Date.now());
    db.prepare(`UPDATE trusted_peer SET created_at = ?`).run(Date.now());
    return addresses.length;
  });
  const keptManualPeers = tx();
  logger.warn('peer measurement data reset', { keptManualPeers, freedBytes: before.bytes, deletedRows: before.rows });
  return { keptManualPeers, freedBytes: before.bytes, deletedRows: before.rows };
}

/**
 * Throw away the stratum pool history. The pools in the table stay - only
 * their measured races and latencies go. Unticked or removed pools (chosen 0)
 * were kept only for those numbers, so they go with them.
 */
function resetPoolHistory() {
  const before = storageBreakdown().poolHistory;
  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM stratum_observation`).run();
    db.prepare(`DELETE FROM stratum_race`).run();
    db.prepare(`DELETE FROM stratum_pool WHERE chosen = 0`).run();
    // The last "Find your fastest pool" result was made of those numbers.
    // (Not while a run is on: the dashboard refuses the reset then.)
    db.prepare(`DELETE FROM stratum_auto_pool`).run();
    // The race worker writes a race still being checked with Core later; this
    // tells it the race belongs to the history just thrown away.
    db.prepare(`INSERT INTO meta (key, value) VALUES ('stratum_reset_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(Date.now()));
  });
  tx();
  logger.warn('stratum pool history reset', { freedBytes: before.bytes, deletedRows: before.rows });
  return { freedBytes: before.bytes, deletedRows: before.rows };
}

/**
 * How much disk this app's data actually occupies, write-ahead log included.
 *
 * Worth surfacing rather than leaving to be discovered: relay_observation, a
 * row per connected peer per block, is most of the file. Before the relay
 * retention it grew without end, at roughly four megabytes a day on a node
 * with a couple of hundred peers (measured, 23 MB over 5.7 days and 864
 * blocks at about 200 peers). Since 03.12.2026 a peer's row for a block it did
 * not deliver first goes after config.relayObservationRetentionDays, so the
 * file levels off after that many days; what still grows for good is one
 * block row and its Firsts per block, and the peers that delivered one.
 *
 * The WAL is counted because it is real disk usage and can be a large fraction
 * of the total between checkpoints. A missing file is simply zero - the sizes
 * are for display, and a failed stat must never take the status endpoint down.
 */
function sizeBytes() {
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      total += fs.statSync(config.sqlitePath + suffix).size;
    } catch { /* not there (yet) - contributes nothing */ }
  }
  return total;
}

// The two groups the user can clear independently, and what each is made of.
// Everything not listed here is configuration or the manual peers themselves,
// and is never touched by a reset.
const PEER_DATA_TABLES = [
  'relay_race', 'relay_observation', 'peer_relay_stats',
  'peer', 'peer_session', 'rotation_log', 'slot_fill_tried',
];
const POOL_HISTORY_TABLES = ['stratum_race', 'stratum_observation'];

/**
 * Bytes on disk per group, plus row counts, so the reset dialog can say what
 * it is about to delete instead of asking for blind confirmation.
 *
 * Uses SQLite's dbstat virtual table, which is exact - it reports the pages
 * actually occupied, indexes included - and expensive: it walks every page in
 * the file. That is why this is its own endpoint rather than part of the
 * status poll. Called when someone opens the reset panel, not every twenty
 * seconds.
 *
 * Indexes are charged to the table they belong to, which is the whole point:
 * relay_observation's index is a large part of what deleting it would free.
 */
function storageBreakdown() {
  const owner = new Map();
  for (const row of db.prepare(`SELECT name, tbl_name FROM sqlite_schema WHERE type IN ('table','index')`).all()) {
    owner.set(row.name, row.tbl_name);
  }

  const bytesByTable = new Map();
  for (const row of db.prepare(`SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name`).all()) {
    const table = owner.get(row.name) || row.name;
    bytesByTable.set(table, (bytesByTable.get(table) || 0) + row.bytes);
  }

  const group = (tables) => {
    let bytes = 0;
    let rows = 0;
    for (const t of tables) {
      bytes += bytesByTable.get(t) || 0;
      try {
        rows += db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
      } catch { /* table not present in an older schema - contributes nothing */ }
    }
    return { bytes, rows };
  };

  return {
    peerData: group(PEER_DATA_TABLES),
    poolHistory: group(POOL_HISTORY_TABLES),
    totalBytes: sizeBytes(),
  };
}

module.exports = {
  open,
  get instance() { return db; },
  getOrCreatePeer,
  maybeVacuum,
  sizeBytes,
  storageBreakdown,
  resetPeerData,
  resetPoolHistory,
  endOldRun,
  movePools,
  guardDeleteTrigger,
  PEER_DATA_TABLES,
  rebuildRelayStats,
};
