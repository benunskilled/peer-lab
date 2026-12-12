'use strict';

/**
 * Stratum Race - measures which pool delivers a new job (mining.notify with
 * a new prevhash) fastest. The timing is independent of Bitcoin Core/ZMQ:
 * every pool is timed purely from its own TCP `data` events. The first
 * pool to report a given prevhash defines 0ms; everyone else is measured
 * relative to that instant. No pool is treated specially. Core is asked only
 * afterwards, whether the block was real (see blockKnown).
 */

const config = require('./lib/config');
const db = require('./lib/db');
const health = require('./lib/health');
const processGuard = require('./lib/process-guard');
const { isValidHost, isValidPort } = require('./lib/validate');
const logger = require('./lib/logger').make('stratum-race');
const { StratumPoolConnection } = require('./lib/stratum-client');
const toggle = require('./lib/stratum-race-toggle');
const { canonical, encodings } = require('./lib/prevhash');
const rpc = require('./lib/rpc');
const live = require('./lib/stratum-live');
const catalog = require('./lib/pool-catalog');
const auto = require('./lib/stratum-auto');
const { umbrelPool } = require('./lib/local-pools');

// A pool can send nonsense as fast as it likes. Each kind of warning comes at
// most once a minute per pool, saying how many were left out since (R-0512-04).
const POOL_WARN_EVERY_MS = 60_000;
const poolWarned = new Map(); // `${message}|${pool}` -> { at, skipped }
function poolWarn(message, fields, pool = null, now = Date.now()) {
  const key = `${message}|${pool ?? ''}`;
  const last = poolWarned.get(key);
  if (last && now - last.at < POOL_WARN_EVERY_MS) {
    last.skipped += 1;
    return false;
  }
  logger.warn(message, last && last.skipped ? { ...fields, leftOut: last.skipped } : fields);
  poolWarned.set(key, { at: now, skipped: 0 });
  return true;
}

// Pools change through the dashboard. Since 26.11.2026 a tick in "Choose
// pools" adds one and an untick deletes it - often, and a pool unticked kept
// its socket and could still open a race for up to five minutes (R-2611-05).
// One small SELECT every 30 seconds.
const POOL_REFRESH_INTERVAL_MS = 30 * 1000;

// The master switch is checked far more often than the pool list, and for a
// different reason. The pool list changes maybe twice a month, so noticing it
// five minutes late is imperceptible. The switch is a button somebody just
// pressed: "off" that takes five minutes to close the sockets reads as broken.
// It costs one single-row read of `meta` every 30 seconds, and only does
// anything at all when the answer changed.
const TOGGLE_CHECK_INTERVAL_MS = 30 * 1000;

/** @type {Map<number, {conn: StratumPoolConnection, pool: object}>} */
const active = new Map();
const warnedLogin = new Set(); // pools whose refused login was already logged

/**
 * Open races, keyed by prevhash: { createdAt, startHr, timer, reported, results }.
 *
 * This used to be a single `currentRace` slot, which had a subtle but costly
 * failure mode. A pool that is a block behind still broadcasts jobs for the
 * PREVIOUS prevhash; when one of those arrived while the current race was
 * open, the old code called finalizeCurrentRace() first and only afterwards
 * discovered (via INSERT OR IGNORE reporting zero changes) that the prevhash
 * was stale and it should have done nothing at all. The live race was
 * already gone by then, and every pool that had not yet reported - however
 * healthy - was written down as a miss.
 *
 * The consequence was not random noise: it systematically inflated Win % for
 * whichever pool happened to be quickest and inflated Miss for everyone
 * else, i.e. it biased exactly the two numbers this feature exists to
 * produce. Keying races by prevhash removes the shared slot entirely, so a
 * stale job can no longer disturb a race it does not belong to, and two
 * genuinely overlapping races can both stay open.
 */
const openRaces = new Map();
// The prevhash of the race opened last: the one the live view shows.
let newestRace = null;

// See handleNotify for why ten is already absurdly generous.
const MAX_OPEN_RACES = 10;
// Races one pool may have opened and still open: a pool sending made-up
// hashes fills its own two, not the ten a real block needs (R-2611-05).
const MAX_OPEN_RACES_PER_POOL = 2;

// A stale notify must be recognised as stale without a database round-trip on
// every single message, and without growing forever. Prevhashes are only ever
// interesting for seconds, so a small ring of recently seen ones is enough.
const RECENT_PREVHASH_LIMIT = 64;
const recentPrevhashes = new Set();
// The block each pool's last job was on. A pool's job on the block its last
// one was on is never news; a job on another block from a pool that was
// already listening is (R-0312-02 4B). Kept per pool, not in recentPrevhashes:
// a pool that reconnects just as a block comes sends that block as its first
// job, and marking it seen for everyone kept the pools that were listening
// from opening its race - the block went unraced, and the pools test counted
// it as a miss.
const lastBlockOf = new Map();

/**
 * The three statements this worker runs, compiled once.
 *
 * They are prepared once rather than at each point of use: prepare() is a
 * fresh compile every time, and nothing behind it is keyed on the SQL text.
 * None of them runs while a race is open any more - see writeRace.
 *
 * Lazily, not at module load: db.open() happens in main(), and the tests
 * require this module before opening the database.
 */
let stmts = null;
function statements() {
  if (!stmts) {
    stmts = {
      openRace: db.instance.prepare(`INSERT OR IGNORE INTO stratum_race (prevhash, created_at) VALUES (?, ?)`),
      recordReport: db.instance.prepare(
        `INSERT INTO stratum_observation (race_id, pool_id, latency_ms, rank, with_txs)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(race_id, pool_id) DO UPDATE SET latency_ms = excluded.latency_ms, rank = excluded.rank, with_txs = excluded.with_txs
         WHERE stratum_observation.latency_ms IS NULL`,
      ),
      recordMiss: db.instance.prepare(
        `INSERT OR IGNORE INTO stratum_observation (race_id, pool_id, latency_ms, rank) VALUES (?, ?, NULL, NULL)`,
      ),
      // An unticked pool (chosen 0) keeps its row but is out, like a removed one.
      poolIds: db.instance.prepare('SELECT id FROM stratum_pool WHERE chosen = 1'),
    };
  }
  return stmts;
}

function rememberPrevhash(prevhash) {
  recentPrevhashes.add(prevhash);
  if (recentPrevhashes.size > RECENT_PREVHASH_LIMIT) {
    const oldest = recentPrevhashes.values().next().value;
    recentPrevhashes.delete(oldest);
  }
}

// The blocks just below Core's tip, as already seen: after a start (or the
// switch going on) nothing is in memory, and a pool still a block behind
// could open a race for the previous block - Core knows it, two confirmations
// pass, and the lagging pool won while the others were charged a miss
// (R-2611-05). The tip itself is left out: its race may still be coming.
async function rememberRecentBlocks() {
  try {
    const tip = Number(await rpc.getBlockCount());
    for (let h = tip - 1; h >= Math.max(0, tip - RECENT_BLOCKS); h -= 1) {
      rememberPrevhash(canonical(await rpc.call('getblockhash', [h])));
    }
  } catch (err) {
    logger.debug('could not read the recent blocks from Core', { error: err.message });
  }
}

function loadEnabledPools() {
  return db.instance.prepare(`SELECT * FROM stratum_pool WHERE enabled = 1`).all();
}

// Whether the blocks just below the tip are known yet (rememberRecentBlocks):
// until then no pool is connected, so none can open a race for one of them
// while Core is slow to answer (R-2711-10).
// Set false on every switch-on (applyToggle, which main() runs first).
let recentReady = true;

function syncConnections() {
  // Switched off: hold nothing open, and do not start anything for a pool that
  // was added in the meantime. Cheap and idempotent, so the periodic pass can
  // run unchanged whichever way the switch is set.
  if (!toggle.isEnabled()) {
    shutDownRace();
    return;
  }
  if (!recentReady) return;

  const pools = loadEnabledPools();
  const wanted = new Map(pools.map((p) => [p.id, p]));

  // Stop connections for pools that were disabled/removed.
  for (const [id, entry] of active) {
    if (!wanted.has(id)) {
      entry.conn.stop();
      active.delete(id);
      logger.info('stopped pool (disabled/removed)', { label: entry.pool.label });
    }
  }

  // Start connections for newly enabled pools.
  for (const pool of pools) {
    const running = active.get(pool.id);
    if (running) {
      // Removed and added again under a new name, between two passes: the id
      // and the connection stay, the name follows - into the same object the
      // connection's handlers read, so the live race shows it too (review
      // R-1212-05 #17).
      if (running.pool.label !== pool.label) running.pool.label = pool.label;
      continue;
    }

    // Second line of defence behind the API's own validation (lib/validate.js).
    // net.connect() throws SYNCHRONOUSLY for a port outside 1-65535, and this
    // function runs on a timer - so a single malformed row (a mistyped port,
    // or one written directly into the database) would kill this process on
    // every tick. A bad row disables just itself, loudly, and the race keeps
    // running for every other pool.
    if (!isValidHost(pool.host) || !isValidPort(pool.port)) {
      logger.error('pool has an invalid host/port and was disabled - fix it in the dashboard and re-enable', {
        id: pool.id,
        label: pool.label,
        host: pool.host,
        port: pool.port,
      });
      try {
        db.instance.prepare(`UPDATE stratum_pool SET enabled = 0 WHERE id = ?`).run(pool.id);
      } catch (err) {
        logger.warn('could not disable invalid pool', { id: pool.id, error: err.message });
      }
      continue;
    }

    try {
      const conn = new StratumPoolConnection({
        host: pool.host,
        port: pool.port,
        label: pool.label,
        idleTimeoutMs: config.stratumIdleTimeoutMs,
        authorizeAddress: config.stratumAuthorizeAddress,
        // From the public list: never to an address on this network (R-0512-04).
        publicOnly: Boolean(catalog.find(pool.host, pool.port)),
      });
      conn.on('notify', ({ prevhash, receivedAtHr, receivedAtMs, firstAfterConnect, withTxs }) =>
        handleNotify(pool, prevhash, receivedAtHr, receivedAtMs, firstAfterConnect, withTxs));
      conn.on('socketError', (err) => logger.debug('pool socket error', { label: pool.label, error: err.message }));
      // Every lost connection, at info: who ended it and why, how long it
      // stood. A block that falls into the gap is a race this pool cannot be
      // timed in, and this is the line that says why (25.11.2026).
      conn.on('disconnect', (info) => {
        if (!info || info.reason === 'stopped') return;
        logger.info('pool connection closed', {
          label: pool.label,
          reason: info.reason,
          heldMinutes: Math.round(info.heldMs / 60000),
          jobs: info.jobs,
          nextTryMs: info.nextTryMs,
        });
      });
      conn.on('protocolError', (info) => poolWarn('pool sent something unusable', { label: pool.label, ...info }, pool.label));
      conn.on('authorizeResult', ({ ok, error }) => {
        if (ok) return;
        // A pool on the list known to refuse the login and send jobs anyway
        // (Braiins Pool): the warning would be wrong, so only at debug.
        if (catalog.find(pool.host, pool.port)?.loginRefused) logger.debug('pool refused the login, as it always does; jobs still come', { label: pool.label });
        else if (!warnedLogin.has(pool.id)) {
          // Once per pool and run: a pool that refuses and sends nothing is
          // dialled again and again, and would say it each time.
          warnedLogin.add(pool.id);
          logger.warn('pool rejected mining.authorize - it will likely never send us a job', { label: pool.label, error });
        }
      });
      // Per-pool proof of life, at debug: at one line per pool every 15
      // minutes, info would be ~32 lines an hour of "still fine", burying the
      // warnings worth reading. The same
      // information is available at a glance in the dashboard, and
      // LOG_LEVEL=debug brings it back when actually diagnosing a pool.
      conn.on('heartbeat', ({ connectedMs, notifyCount, authorized }) => {
        logger.debug('pool connection status', {
          label: pool.label,
          connectedMinutes: Math.round(connectedMs / 60000),
          notifyCount,
          authorized,
        });
      });
      conn.start();
      active.set(pool.id, { conn, pool });
      logger.info('watching pool', { label: pool.label, host: pool.host, port: pool.port });
    } catch (err) {
      logger.error('could not start pool connection - skipping it this round', {
        label: pool.label,
        host: pool.host,
        port: pool.port,
        error: err.message,
      });
    }
  }
}

/**
 * Writes a finished race: its row, every pool that reported, and - when
 * `misses` - a miss for every watched pool that did not.
 *
 * All of it at the end, none of it while the race is open. better-sqlite3
 * writes synchronously, and a write that meets another process's lock waits
 * up to the busy_timeout with the whole event loop standing still. Every
 * pool's `data` event that arrives in that wait is stamped when the loop
 * comes back, not when the job came in: an outside review held a lock for
 * one second and turned 21 ms between two pools into 1,033 ms. With nothing
 * written inside the window, a lock can only delay the bookkeeping, never a
 * timestamp. (Two blocks inside one window would still overlap one race's
 * write with the other's timing - a coincidence too rare to build for.)
 */
// When the pool history was last reset (db.resetPoolHistory, in the
// dashboard's process): a race from before it, still waiting for Core then,
// is not written into the emptied history (review G4).
function resetAt() {
  const row = db.instance.prepare(`SELECT value FROM meta WHERE key = 'stratum_reset_at'`).get();
  return row ? Number(row.value) : 0;
}

const WRITE_RETRY_MS = 5000;
const WRITE_TRIES = 4;

// A try again waits for the lock only briefly: each wait stands the event
// loop still, and a race open meanwhile would stamp its jobs late (as in
// autoTick and the relay profiler).
const RETRY_BUSY_MS = 200;

function writeRace(race, opts, tries = 1) {
  if (race.written || (tries === 1 && race.writeQueued)) return;
  // One short IMMEDIATE transaction from the reset check to the last miss: a
  // reset or an untick in the dashboard's process lands wholly before or
  // wholly after it, never between the check and the insert (R-2711-10).
  // Nothing in it waits for Core.
  let before = null;
  try {
    if (tries > 1) {
      before = db.instance.pragma('busy_timeout', { simple: true });
      db.instance.pragma(`busy_timeout = ${RETRY_BUSY_MS}`);
    }
    db.instance.transaction(() => writeRaceRows(race, opts)).immediate();
    race.written = true;
  } catch (err) {
    // Locked longer than the busy timeout (a VACUUM after a large prune): the
    // race is tried again a few times rather than lost (R-0712-06). Its
    // numbers were taken at close and do not change meanwhile.
    if (/^SQLITE_BUSY|^SQLITE_LOCKED/.test(String(err && err.code)) && tries < WRITE_TRIES) {
      race.writeQueued = true;
      logger.warn('database busy, race to be recorded again', { prevhash: race.prevhash, tries });
      setTimeout(() => writeRace(race, opts, tries + 1), WRITE_RETRY_MS).unref();
      return;
    }
    race.written = true;
    logger.warn('failed to record race', { prevhash: race.prevhash, error: err.message });
    return;
  } finally {
    if (before != null) db.instance.pragma(`busy_timeout = ${before}`);
  }
  // Written on a later try: "Find your fastest pool" moves on now, as it
  // would have right after the race.
  if (tries > 1 && opts.misses) stepAuto();
}

// A row for a pool deleted since the race opened: the foreign key refuses it.
const isGonePool = (err) => /FOREIGN KEY/i.test(String(err && err.message)) || String(err && err.code) === 'SQLITE_CONSTRAINT_FOREIGNKEY';

function writeRaceRows(race, { misses }) {
  let s;
  let id;
  let results;
  let alive;
  let createdAt = race.createdAt;
  try {
    if (race.createdAt <= resetAt()) {
      logger.debug('race from before a reset, not recorded', { prevhash: race.prevhash });
      return;
    }
    s = statements();
    // A pool unticked or removed while the race was open is out of the
    // table: its row would fail, and the pool behind it would be saved as
    // second with no first. The rest move up, timed from the first that is
    // still there (R-2611-05).
    results = race.results;
    alive = null;
    try {
      alive = new Set(s.poolIds.all().map((r) => r.id));
      const kept = results.filter((r) => alive.has(r.poolId));
      if (kept.length < results.length && kept.length) {
        const base = kept[0].elapsedMs;
        results = kept.map((r, i) => ({ ...r, elapsedMs: r.elapsedMs - base, rank: i + 1 }));
        // The race starts at the first still there: "Core to your pool" is
        // measured from it.
        createdAt += Math.round(base);
      } else {
        results = kept;
      }
      // Everyone who reported was removed: a race with no one in it says
      // nothing, and would only charge the rest a miss.
      if (race.results.length && !kept.length) {
        logger.debug('every pool that reported was removed - race not recorded', { prevhash: race.prevhash });
        return;
      }
    } catch (err) {
      logger.debug('could not check which pools are still there', { error: err.message });
    }
    const info = s.openRace.run(race.prevhash, createdAt);
    if (info.changes === 0) {
      // Already in the database from an earlier run - the original start
      // instant is lost, so these offsets would mean nothing.
      logger.debug('duplicate prevhash race, not recorded', { prevhash: race.prevhash });
      return;
    }
    id = info.lastInsertRowid;
  } catch (err) {
    logger.warn('failed to record race', { prevhash: race.prevhash, error: err.message });
    return;
  }
  race.id = id;

  // One statement per row rather than all of them in one transaction.
  // `active` is only reconciled with stratum_pool every
  // POOL_REFRESH_INTERVAL_MS, so for a few minutes after the user deletes a
  // pool it still holds that pool's id - and an insert referencing a deleted
  // pool violates the foreign key. ON CONFLICT resolution does NOT cover
  // foreign-key violations, so inside one transaction that row took every
  // other pool's row down with it on rollback: the race ended up with rows
  // only for some pools, which is precisely the Win%/Miss bias that once had
  // to be erased from the whole history.
  // Per-row failure costs exactly that row, and never crashes this process.
  for (const r of results) {
    try {
      s.recordReport.run(id, r.poolId, r.elapsedMs, r.rank, r.withTxs == null ? null : (r.withTxs ? 1 : 0));
    } catch (err) {
      // Only a pool removed meanwhile is skipped. Anything else takes the
      // whole race back (the transaction around this): kept, it was a race
      // without its winner, and the same block written again later counted as
      // a duplicate (review R-1212-05 #15).
      if (!isGonePool(err)) throw err;
      logger.warn('failed to record pool report', { label: r.label, error: err.message });
    }
  }
  if (!misses) return;
  // Anyone enabled when the race closed who never reported for it gets a miss.
  // The list is taken at close, not now: a race Core is asked about again is
  // written minutes later, and a pool added in between was never in it.
  for (const poolId of race.watched || active.keys()) {
    if (race.reported.has(poolId) || race.excused.has(poolId)) continue;
    if (alive && !alive.has(poolId)) continue; // removed meanwhile
    try {
      s.recordMiss.run(id, poolId);
    } catch (err) {
      if (!isGonePool(err)) throw err;
      logger.warn('failed to record a miss for finalized race', { raceId: id, poolId, error: err.message });
    }
  }
}

// A finished race, written with its misses: "Find your fastest pool" then
// moves on (lib/stratum-auto.js), and a pool it swapped is connected or
// dropped now rather than on the next 30-second pass.
function recordRace(race) {
  writeRace(race, { misses: true });
  stepAuto();
}

function stepAuto() {
  try {
    if (auto.step()) syncConnections();
  } catch (err) {
    logger.warn('find your fastest pool could not move on', { error: err.message });
  }
}

// The same, without a race: on start and every 30 seconds (R-2911-01). A
// trial that got its 10th block from a late Core row, a run whose pools all
// went quiet, a worker that crashed between writing a race and moving on -
// each would otherwise wait for the next race. With the race switched off
// the run ends, as the switch on the page does (it may have died between
// the two).
// Its writes wait at most a second for a lock, not the 10-second busy
// timeout, and none while a race is open (R-0312-02 2A): a write here stands
// the event loop still, and a pool's job arriving then would be stamped when
// the loop comes back - the first job of a new block too. A tick that meets
// a lock is simply the next one, 30 seconds later.
const AUTO_TICK_BUSY_MS = 1000;
function autoTick() {
  if (openRaces.size) return;
  const before = db.instance.pragma('busy_timeout', { simple: true });
  db.instance.pragma(`busy_timeout = ${AUTO_TICK_BUSY_MS}`);
  try {
    if (!toggle.isEnabled()) {
      if (auto.locked()) auto.stop();
      return;
    }
    auto.markListening(Date.now());
    if (auto.step()) syncConnections();
  } finally {
    db.instance.pragma(`busy_timeout = ${before}`);
  }
}

/**
 * Does Core know the block this race was about?
 *
 * The client only lets a well-formed hash through, and a pool can still send
 * one that is shaped right and made up: it opened a race, came first in it,
 * and every other pool was charged a miss for a block that never existed. An
 * outside review did exactly that. The pools are ones the owner chose, so this
 * is a guard against a broken or dishonest pool, not a likely event - and one
 * getblockheader per block is all it costs.
 *
 * Asked only once the race is over, on the side: the timing itself still never
 * waits for Core. true when Core has the header and it is one of the last few
 * blocks, 'old' when Core has it but it is not (a job on the genesis block won
 * a race alone and charged everybody else a miss: review G4, 15.11.2026),
 * false when Core has no such block in any of the spellings, null when Core
 * could not be asked.
 */
// A block this far below the tip is not what a new job is built on. Six
// covers the ten-minute check again and a quick run of blocks; a block that
// lost a race to another one (confirmations -1) counts while this close too.
const RECENT_BLOCKS = 6;
async function blockKnown(prevhash) {
  let unreachable = false;
  for (const hash of encodings(prevhash)) {
    let header;
    try {
      header = await rpc.getBlockHeader(hash);
    } catch (err) {
      if (!/\(code -5\)/.test(err.message || '')) unreachable = true;
      continue;
    }
    const conf = Number(header && header.confirmations);
    if (conf >= 1) return conf <= RECENT_BLOCKS ? true : 'old';
    try {
      const tip = Number(await rpc.getBlockCount());
      return Number(header.height) >= tip - RECENT_BLOCKS ? true : 'old';
    } catch {
      return null;
    }
  }
  return unreachable ? null : false;
}

// Core usually has the block well before the race's eight seconds are up (it
// is what the pools build on). When it does not yet, it is asked again; after
// the last try a block it still does not know is dropped, while a Core that
// could not be asked at all is given the benefit of the doubt - the pools are
// the owner's own, and losing every race while Core restarts would be worse.
const VERIFY_RETRY_MS = [60_000, 10 * 60_000];

// A pool that sends well-formed but made-up prevhashes opens a race for each,
// and every one waits here for Core to be asked again. Fifty is about eight
// hours of real blocks; past that the new one is dropped unasked, so made-up
// hashes cannot turn into a steady stream of getblockheader calls.
const MAX_PENDING_RACES = 50;

let verify = blockKnown;

// Moves on at every switching off and shutdown: a race being checked with
// Core when that happened knows it belongs to the time before.
let generation = 0;

// Races waiting for Core to be asked again. A restart or the switch going off
// writes them without misses, like a race still open (abandonOpenRaces).
const pendingRaces = new Set();

async function settleRace(race, attempt = 0) {
  let known;
  try {
    known = await verify(race.prevhash);
  } catch (err) {
    known = null;
  }
  // Switched off or restarted while Core was asked: written as abandoned
  // races are, with no misses (review G4: it was written with them).
  // Not a block Core knows as recent: not written at all.
  if (race.generation !== generation) {
    if (!race.written && (known === true || (known === null && !race.unknownToCore))) writeRace(race, { misses: false });
    return undefined;
  }
  if (known === 'old') {
    poolWarn('a pool sent a job on an old block - race not recorded', {
      prevhash: race.prevhash,
      first: race.results.length ? race.results[0].label : null,
    }, race.results.length ? race.results[0].label : null);
    return undefined;
  }
  if (known === true) return recordRace(race);
  // Core has said it does not know this block: if the race is cut short
  // before it is asked again, it is not written (R-2611-05: a made-up hash
  // won a race that way, on switching off).
  if (known === false) race.unknownToCore = true;
  if (attempt < VERIFY_RETRY_MS.length) {
    if (attempt === 0 && pendingRaces.size >= MAX_PENDING_RACES) {
      poolWarn('too many races waiting for Core, dropping this one', {
        prevhash: race.prevhash,
        first: race.results.length ? race.results[0].label : null,
      });
      return undefined;
    }
    race.retry = setTimeout(() => {
      pendingRaces.delete(race);
      settleRace(race, attempt + 1).catch((err) =>
        logger.warn('failed to settle race', { prevhash: race.prevhash, error: err.message }));
    }, VERIFY_RETRY_MS[attempt]);
    if (race.retry.unref) race.retry.unref();
    pendingRaces.add(race);
    return undefined;
  }
  if (known === null && !race.unknownToCore) {
    logger.warn('Core could not be asked about a race\'s block - recorded unchecked', { prevhash: race.prevhash });
    return recordRace(race);
  }
  poolWarn('a pool sent a job for a block Core does not know - race not recorded', {
    prevhash: race.prevhash,
    first: race.results.length ? race.results[0].label : null,
  }, race.results.length ? race.results[0].label : null);
  return undefined;
}

// Returns once the race is written (or set aside to be checked again), so the
// tests can wait for it.
function finalizeRace(hash) {
  const prevhash = canonical(hash);
  const race = openRaces.get(prevhash);
  if (!race) return Promise.resolve();
  openRaces.delete(prevhash);
  clearTimeout(race.timer);
  // Charged a miss only if its connection stood for the whole race (review
  // G4) and had already brought a job before it began: a pool we could not
  // reach, that dropped meanwhile, or that was still authorising us (see
  // readySince in lib/stratum-client.js) had no chance, and Miss says
  // "connected and silent" - how fast pools are, not whether this node
  // reaches them.
  race.watched = [...active].filter(([, { conn }]) => {
    const since = conn.connectedSince;
    if (!(since === undefined || (since != null && since <= race.createdAt))) return false;
    const ready = conn.readySince;
    return ready === undefined || (ready != null && ready <= race.createdAt);
  }).map(([id]) => id);
  race.generation = generation;
  publishLive(race, true);
  return settleRace(race);
}

function finalizeAllRaces() {
  return Promise.all([...openRaces.keys()].map((prevhash) => finalizeRace(prevhash)));
}

/**
 * A pool's job has arrived.
 *
 * `firstAfterConnect` says this is the first mining.notify of a freshly opened
 * connection (the client counts them, see stratum-client.js), and it is not
 * timeable. A pool sends the job it is working on the moment a subscriber
 * authorizes, so that notify is a state dump answering "what is current?", not
 * an announcement answering "what just happened?" - its arrival is timed from
 * our own TCP connect, not from the block.
 *
 * Left alone, that is the most misleading measurement this worker can make. On
 * a fresh start every pool sends one within milliseconds of its handshake, the
 * first socket to complete opens the race and is credited 0ms, everyone else
 * is charged whatever their connect happened to cost - and any pool whose
 * handshake takes longer than stratumRaceTimeoutMs is written down as a miss
 * for a block it reported perfectly well. The figure produced is TCP connect
 * order, presented as which pool heard about the block first.
 *
 * So a first-after-connect job opens no race and is recorded nowhere. It only
 * notes, for that pool alone, which block it is on (lastBlockOf): its next job
 * on the same block is no news either. Everything this worker then records is
 * a job that arrived on a connection that was already open and already
 * listening, where the difference between two pools is the pools.
 *
 * If a block lands in the same instant a pool is reconnecting, that pool's
 * first job may carry the new block. It is not marked seen for everyone (that
 * lost the whole race, R-0312-02 4B): the pools that were listening open the
 * race as usual, and the reconnected pool is excused - neither timed nor
 * charged a miss.
 */
function handleNotify(pool, hash, receivedAtHr, receivedAtMs = Date.now(), firstAfterConnect = false, withTxs = null) {
  if (!hash) return;
  // One key per block, whatever case or word order this pool writes it in -
  // see prevhash.canonical. Everything below, the stored race included, uses it.
  const prevhash = canonical(hash);

  let race = openRaces.get(prevhash);
  const before = lastBlockOf.get(pool.id);
  lastBlockOf.set(pool.id, prevhash);
  // The block a pool moved on from is old news for every pool: a lagging
  // backend's late job on it must not open a race (review). Only the block
  // left behind, never the new one - that is the 4B case above.
  if (before && before !== prevhash) rememberPrevhash(before);

  if (!race && firstAfterConnect) {
    logger.debug('first job after connect is the current one, not news - not racing it', { prevhash, label: pool.label });
    return;
  }
  // A catch-up job for a race that IS open comes from a pool that finished
  // connecting in the middle of one. Its timing measures the handshake just
  // the same, so it is not recorded - but it is excused rather than ignored:
  // the pool plainly has the job, and charging it a miss at finalize would
  // blame it for a socket of ours that happened to be down. It is not added
  // to `reported` either, because that would take a rank off the pools that
  // were actually timed.
  if (race && firstAfterConnect) {
    race.excused.add(pool.id);
    logger.debug('pool connected mid-race - neither timed nor charged', { prevhash, label: pool.label });
    return;
  }

  if (!race) {
    // Not an open race. Either this is a genuinely new block, or it is a
    // lagging pool re-sending a job for a prevhash that has already been
    // raced and closed. Crucially, this decision is made WITHOUT touching any
    // other open race - a stale job is simply ignored.
    if (recentPrevhashes.has(prevhash)) {
      logger.debug('stale prevhash from a lagging pool, ignoring', { prevhash, label: pool.label });
      return;
    }
    // The block it was already on (its job at connect, or a fresh job on the
    // same block): not news.
    if (before === prevhash) return;

    // One race per block, and a block every ten minutes against an eight
    // second window - so two open at once is already a coincidence and three
    // is not a thing that happens. The client only lets through a well-formed
    // 64-hex prevhash, which is the real guard; this is the second one, for
    // the case where a pool sends hashes that are shaped right and still made
    // up. Refusing to open the eleventh costs a block nothing, because a
    // genuine new block would have to arrive while ten others are still
    // unresolved.
    let mine = 0;
    for (const r of openRaces.values()) if (r.openedBy === pool.id) mine += 1;
    if (mine >= MAX_OPEN_RACES_PER_POOL) {
      poolWarn('pool opened too many races at once, ignoring this prevhash', { open: mine, label: pool.label }, pool.label);
      return;
    }
    if (openRaces.size >= MAX_OPEN_RACES) {
      poolWarn('too many races open at once, ignoring this prevhash', {
        open: openRaces.size,
        label: pool.label,
      });
      return;
    }

    // Nothing is written yet - see writeRace. The row is only built here,
    // stamped with when the first job ARRIVED, not when it had been parsed
    // and got this far: the block card lays this zero next to the moment Core
    // announced the block, so a late zero made "Core to your pool" look
    // longer than it was.
    rememberPrevhash(prevhash);
    newestRace = prevhash;
    race = {
      prevhash,
      createdAt: receivedAtMs,
      startHr: receivedAtHr,
      openedBy: pool.id,
      reported: new Set(),
      // What each pool scored, in the order they came in. Written at the end.
      results: [],
      // Pools that turned up mid-race with a job they could not be timed on -
      // see handleNotify's doc comment. No result, and no miss either.
      // Pools already on this block when it opened: they got it as their job
      // at connect, which cannot be timed - see handleNotify's doc comment.
      excused: new Set([...lastBlockOf].filter(([id, h]) => h === prevhash && id !== pool.id).map(([id]) => id)),
      timer: setTimeout(() => finalizeRace(prevhash), config.stratumRaceTimeoutMs),
    };
    openRaces.set(prevhash, race);
  }

  // Only the first notify per pool counts; one excused at reconnect sent its
  // first already, so a later copy of the same job is not its arrival either.
  if (race.reported.has(pool.id) || race.excused.has(pool.id)) return;
  race.reported.add(pool.id);

  const elapsedMs = Number(receivedAtHr - race.startHr) / 1e6;
  const rank = race.reported.size;

  race.results.push({ poolId: pool.id, label: pool.label, elapsedMs, rank, withTxs });
  // After the timestamp, and asynchronously: see lib/stratum-live.js.
  publishLive(race);
  logger.info('pool reported job', { label: pool.label, rank, elapsedMs: Number(elapsedMs.toFixed(1)) });
}

/**
 * The race so far, for the block card while it is still open (and once more
 * when it closes, with the pools that sent nothing). Only labels and times:
 * no hosts, nothing the page would not get from the database a moment later.
 */
function publishLive(race, done = false) {
  // One file, so one race: the newest opened. A second race open at the same
  // time (a lagging or made-up prevhash) shows instead of the real one if it
  // opened later - the live view only, for the race's eight seconds; the
  // recorded race is unaffected and replaces it on the card.
  if (race.prevhash !== newestRace) return;
  const own = (poolId) => {
    const a = active.get(poolId);
    return Boolean(a && a.pool && !a.pool.is_default);
  };
  // A pool app of this Umbrel: the relay profiler waits for its job before it
  // asks Core for the template (relay-profiler poolsHaveJob).
  const umbrel = (poolId) => {
    const a = active.get(poolId);
    return Boolean(a && a.pool && umbrelPool(a.pool, auto.isLocalHost));
  };
  const entries = race.results.map((r) => ({ label: r.label, own: own(r.poolId), umbrel: umbrel(r.poolId), latencyMs: r.elapsedMs, rank: r.rank, withTxs: r.withTxs ?? null }));
  if (done) {
    for (const poolId of race.watched || []) {
      if (race.reported.has(poolId) || race.excused.has(poolId)) continue;
      const a = active.get(poolId);
      if (a && a.pool) entries.push({ label: a.pool.label, own: own(poolId), latencyMs: null, rank: null });
    }
  }
  live.publish({ prevhash: race.prevhash, createdAt: race.createdAt, done, entries });
}

function stopAllConnections() {
  for (const { conn } of active.values()) conn.stop();
}

/**
 * Drop every open race WITHOUT recording a miss for anyone.
 *
 * The difference from finalizeRace() is the whole point. A miss means "this
 * pool had its chance and said nothing" - a fact about the pool. A race that
 * is cut short because somebody switched the feature off is a fact about the
 * user, and charging every pool a miss for it would bias Win % and Miss in
 * exactly the way the comments above spend so long guarding against. The race
 * row stays with whatever really did report; nobody is charged for the rest.
 * It is written without asking Core about its block (the process may be on
 * its way out): with no misses written, a made-up hash costs no other pool.
 */
// Not written at all since 27.11.2026: Core has not vouched for the block of
// a race still open or still waiting for it, and a pool with a made-up job
// would have taken the win and a place in "the last 10 blocks" (R-2711-10).
// A race lost to a restart costs one block of numbers, never a wrong one.
function abandonOpenRaces() {
  for (const race of openRaces.values()) clearTimeout(race.timer);
  openRaces.clear();
  for (const race of pendingRaces) clearTimeout(race.retry);
  pendingRaces.clear();
}

// Everything the worker holds, released. Idempotent: with nothing open and
// nothing connected this does nothing at all.
function shutDownRace() {
  generation += 1;
  abandonOpenRaces();
  stopAllConnections();
  active.clear();
}

/**
 * Act on the master switch, and only when it has actually moved.
 *
 * `null` on the first pass, so the first check always logs and always acts -
 * which is what makes the state after a restart correct without a special
 * case for it.
 */
let lastToggleState = null;

function applyToggle() {
  const enabled = toggle.isEnabled();
  if (enabled === lastToggleState) return;
  lastToggleState = enabled;
  if (enabled) {
    logger.info('stratum race switched on');
    // From here this worker listens (the grace covers connecting): a block
    // Core announces and nobody raced is then a block the pools on trial
    // missed; one while the worker was down is no one's (lib/stratum-auto.js).
    // Before the first step, which may otherwise read the last stretch (review).
    try { auto.markListening(Date.now(), true); } catch (err) { logger.warn('could not note the race listening', { error: err.message }); }
    recentReady = false;
    const gen = generation;
    rememberRecentBlocks().finally(() => {
      // Switched off (or off and on) meanwhile: that pass decides.
      if (gen !== generation || lastToggleState !== true) return;
      recentReady = true;
      try { syncConnections(); } catch (err) { logger.warn('syncConnections failed', { error: err.message }); }
    });
  } else {
    logger.info('stratum race switched off - closing every pool connection');
    shutDownRace();
  }
}

/**
 * The process is going away - a container restart, an app update, SIGTERM.
 *
 * The same release path as the master switch, for the same reason. A race cut
 * short by a restart says nothing about the pools that had not answered yet,
 * so nobody is charged a miss for it; abandonOpenRaces above has the whole
 * argument.
 *
 * This used to call finalizeAllRaces(), which does charge them. A restart
 * landing inside the eight-second race window therefore wrote misses that were
 * the restart's fault and not the pool's - the exact Win%/Miss bias the rest of
 * this file goes to some length to avoid. Rare, because that window is eight
 * seconds out of a ten-minute block interval, but wrong every time it happened
 * and in a direction nothing later could correct.
 */
function handleProcessShutdown() {
  shutDownRace();
}

function main() {
  processGuard.install(logger, { onShutdown: handleProcessShutdown });
  // Writes a race and reads a few rows: a small page cache does.
  db.open({ cacheKiB: 4096 });
  // The heartbeat runs whether or not the race does. A worker that is switched
  // off is healthy, not wedged, and its healthcheck has to be able to tell the
  // two apart.
  health.start(db, 'stratum-race', logger, () => ({
    enabled: toggle.isEnabled(),
    pools: active.size,
    openRaces: openRaces.size,
  }), () => openRaces.size > 0);
  applyToggle();
  // A busy database on one tick is a warning, not a reason to exit the worker.
  const guarded = (fn) => () => {
    try { fn(); } catch (err) { logger.warn(`${fn.name} failed`, { error: err.message }); }
  };
  setInterval(guarded(applyToggle), TOGGLE_CHECK_INTERVAL_MS);
  setInterval(guarded(syncConnections), POOL_REFRESH_INTERVAL_MS);
  guarded(autoTick)();
  setInterval(guarded(autoTick), POOL_REFRESH_INTERVAL_MS);
  logger.info('started', {
    enabled: toggle.isEnabled(),
    timeoutMs: config.stratumRaceTimeoutMs,
    pools: active.size,
  });
}

// Only run as a service when executed directly, so the race logic above can
// be exercised by the test suite instead of being unreachable behind a
// module-load side effect. The stale-prevhash regression in particular was
// only ever reproducible end to end; now it has a test.
if (require.main === module) main();

module.exports = {
  handleNotify,
  finalizeRace,
  finalizeAllRaces,
  abandonOpenRaces,
  shutDownRace,
  handleProcessShutdown,
  applyToggle,
  syncConnections,
  active,
  openRaces,
  pendingRaces,
  main,
  blockKnown,
  // Tests only: stand in for Core's answer.
  setVerifier: (fn) => { verify = fn || blockKnown; },
  VERIFY_RETRY_MS,
  MAX_PENDING_RACES,
  poolWarn,
};
