'use strict';

/**
 * "Find your fastest pool": a test run over the pools on the public list -
 * all of them, or only the solo or only the shared ones.
 *
 * Every pool is tested the same (28.11.2026): exactly 10 blocks, fifteen at a
 * time, none sooner out and none kept longer. The owner's local pools race
 * all the way through. While it runs the owner only watches. When every pool
 * has had its 10 the race keeps only the local pools, and the page shows the
 * ranking; "Use the top 5" adds the five fastest (29.11.2026).
 *
 * The yardstick is the block itself (02.12.2026): how far behind the first
 * job for that block a pool's job came. Core and the local pool were the
 * yardstick before, and both moved under the pools: a block that reached
 * this node late made every pool tested on it look early, and a local pool
 * slowed by full templates made every pool tested then look fast. On a run
 * of 169 pools the top five were five pools tested on the same ten blocks,
 * while one that sent the first job on all ten of its blocks came 60th.
 * Against the first job of the same block those cancel out. Its weak side:
 * who was first depends a little on the group racing then; the local pools
 * race throughout and the groups overlap. Core still decides what counts as
 * a block (R-2811-04: unconfirmed races counted). "vs yours" is a pool's
 * mean behind the first against the local pool's over the whole run.
 *
 * The run lives in the database, not in a process: the dashboard starts and
 * stops it, the stratum worker moves it on after each block (step), and a
 * restart of either picks it up where it was. Every change is one IMMEDIATE
 * transaction, as the other writers here.
 */

const net = require('net');
const db = require('./db');
const catalog = require('./pool-catalog');
const { canonical } = require('./prevhash');

const META_KEY = 'stratum_auto';
const KINDS = ['all', 'solo', 'shared'];
const PROBES = 15;
// What the race holds at most (dashboard-server.js MAX_POOLS): the local
// pools come first, the trial places get what is left.
const MAX_RACING = 20;
// 10, not 20 (30.11.2026): on a run over 120 pools 10 blocks already put
// every top-ten pool of 20 in the top twenty (rank correlation 0.98), and
// the order at the very top was chance on 20 as well (the two halves of ten
// agreed on 2 of the top five). Half the run for the same answer; the
// fastest then go on racing, where their order settles.
const SCREEN_BLOCKS = 10;
// The final (03.12.2026): the groups race at different times, so "behind the
// first" only compares a pool with its own group - two pools first on all of
// their blocks were never measured against each other. At the end the
// fastest fifteen - a full group, as many as race at once - race once more,
// all on the same blocks, and that decides their order. As many blocks as
// each had alone.
const FINAL_POOLS = 15;
// Finalists without an empty job first, at least (11.12.2026): "Without
// empty" then has its five from the final too, measured on the same blocks.
const FINAL_CLEAN = 5;
const FINAL_BLOCKS = SCREEN_BLOCKS;
// Blocks from before the run count as its test only when about as many public
// pools raced as in a group of the run: alone or among a few a pool is first
// at 0 ms however slow it is, and took a place in the final (review 22.12.2026).
const TAKEOVER_POOLS = 10;
const EVEN_MS = 50;
// A pool just switched in needs a moment to connect and get its first job;
// a block inside that moment is not its chance yet. Three minutes: a connect
// that fails waits for the worker's next 30-second pass, and some pools are
// slow to authorise - a miss there would be ours, not the pool's (29.11.2026).
const GRACE_MS = 3 * 60_000;
const BLOCK_MS = 10 * 60_000;
// The blocks a pool already has from before the run that make it tested.
const HISTORY_RACES = 100;
// How far apart Core's announcement and a race may start and still be one block.
const CORE_MATCH_MS = 5 * 60_000;
// A run is timed on Core's announcements (relay_race, written by the relay
// profiler on ZMQ hashblock): none in this long and a run would never move.
const CORE_RECENT_MS = 3 * 60 * 60_000;
// This many blocks in a row raced and never announced by Core: the page says so.
const CORE_SILENT_BLOCKS = 3;
// No block counted for this long while the test runs: said, not hidden behind
// a normal time left. A gap of an hour comes about once in 400 blocks, so the
// page says how long, not that something broke (R-0312-03 C).
const STALL_MS = 60 * 60_000;
// A pool with fewer of its 10 blocks answered is listed, but not among the
// fastest: one lucky job among absences is no result (R-2911-01).
const MIN_REPORTS = 8;
// A block Core announced with no race of it is the pools' miss only this
// long after: a race is written up to about 11 minutes after its block, when
// Core could not be asked at once (stratum-race.js VERIFY_RETRY_MS).
const UNRACED_AFTER_MS = 15 * 60_000;
// When the race worker was listening (meta): a list of [from, to], one per
// start of the worker, `to` moved on every 30 seconds. A block outside them
// was no one's (review).
const LISTENING_KEY = 'stratum_listening';
const LISTENING_KEEP = 200;

const CONTINENT = {
  AU: 'Oceania', NZ: 'Oceania',
  BR: 'South America', VE: 'South America',
  CA: 'North America', US: 'North America',
  ZA: 'Africa',
  AE: 'Asia', CN: 'Asia', GE: 'Asia', HK: 'Asia', ID: 'Asia', IL: 'Asia', IN: 'Asia', JP: 'Asia', KR: 'Asia',
  KZ: 'Asia', MY: 'Asia', OM: 'Asia', SG: 'Asia', TH: 'Asia', TR: 'Asia',
};
const continentOf = (country) => (country ? CONTINENT[country] || 'Europe' : null);

// On this Umbrel or this network: a container name (no dot), a .local name,
// a private IPv4 or a local IPv6 address. A public IPv6 address has no dot
// either, and "10.example.org" starts like a private one (R-2811-04).
// Written out (0:0:0:0:0:0:0:1 is ::1) and with a closing dot (miner.local.)
// it is the same address (R-2911-01).
function isLocalHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '').replace(/^::ffff:(?=\d+\.)/, '');
  const ip = net.isIP(h);
  if (ip === 4) return /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
  if (ip === 6) {
    // The first group decides fc/fd and fe8-feb; ::1 in any spelling is the
    // only address whose groups are all 0 but a last 1.
    const [head, tail = ''] = h.split('::');
    const parts = (x) => (x ? x.split(':') : []);
    const groups = h.includes('::')
      ? [...parts(head), ...Array(8 - parts(head).length - parts(tail).length).fill('0'), ...parts(tail)]
      : parts(h);
    const n = groups.map((g) => parseInt(g, 16));
    if (n.length === 8 && n.slice(0, 7).every((x) => x === 0) && n[7] === 1) return true;
    const first = n[0] ?? 0;
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return !h.includes('.') || h.endsWith('.local');
}

function listening() {
  const row = db.instance.prepare('SELECT value FROM meta WHERE key = ?').get(LISTENING_KEY);
  try {
    const list = row ? JSON.parse(row.value) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// `fresh`: the worker has just started listening - a new stretch. Else the
// current stretch goes on to `now`. Only the worker writes it.
function markListening(now = Date.now(), fresh = false) {
  const list = listening();
  if (fresh || !list.length) list.push([now, now]);
  else list[list.length - 1][1] = now;
  db.instance
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(LISTENING_KEY, JSON.stringify(list.slice(-LISTENING_KEEP)));
}

function readState() {
  const row = db.instance.prepare('SELECT value FROM meta WHERE key = ?').get(META_KEY);
  if (!row) return { state: 'off' };
  try {
    return JSON.parse(row.value);
  } catch {
    return { state: 'off' };
  }
}

function writeState(s) {
  db.instance
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(META_KEY, JSON.stringify(s));
}

// Running: nothing in the pool list changes by hand. A finished run only leaves
// its result on the page, and the owner's race goes on beside it (22.12.2026).
function locked() {
  return readState().state === 'running';
}

const chosenRows = () => db.instance.prepare('SELECT * FROM stratum_pool WHERE chosen = 1 ORDER BY id').all();
const ofKind = (kind) => (e) => kind === 'all' || Boolean(e && e.kind === kind);

// Shuffled, then one from each part of the world in turn, so that a run
// stopped halfway has still seen pools from everywhere.
function queueOrder(pools, random = Math.random) {
  const groups = new Map();
  for (const p of pools) {
    const k = continentOf(p.country) || 'Anywhere';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  const lists = [...groups.values()].map((list) => {
    for (let i = list.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  });
  const out = [];
  for (let i = 0; out.length < pools.length; i += 1) for (const list of lists) if (list[i]) out.push(list[i]);
  return out;
}

/**
 * Races with Core's moment for their block, oldest first: each
 * { at, core, ms: Map(poolId -> latency or null) }. A race whose block Core
 * did not announce (relay_race, written by the relay profiler on ZMQ
 * hashblock) is left out. Either the races since `since`, or the last `last`.
 *
 * In a run (`since`), a block Core announced and no pool raced is a block
 * too, with no row for anyone - a miss, outside the mean. Else a run whose
 * pools all went silent would wait for a race that never comes (R-2911-01).
 * Only once it is UNRACED_AFTER_MS old - its race may still be on its way -
 * and only inside a stretch the worker was listening (after its grace): a
 * block nobody raced during a crash or a restart is no pool's miss
 * (review). A race the first pools to reconnect did write still counts
 * one without a row as a miss, as always - outside the mean.
 */
function coreRaces({ since = 0, last = null, now = Date.now() }) {
  const races = last
    ? db.instance.prepare('SELECT id, prevhash, created_at AS at FROM stratum_race ORDER BY created_at DESC, id DESC LIMIT ?').all(last).reverse()
    : db.instance.prepare('SELECT id, prevhash, created_at AS at FROM stratum_race WHERE created_at >= ? ORDER BY created_at, id').all(since);
  if (!races.length && last) return [];
  const from = (last ? races[0].at : since) - CORE_MATCH_MS;
  const to = last ? races[races.length - 1].at + CORE_MATCH_MS : now;
  const core = new Map();
  for (const r of db.instance.prepare('SELECT block_hash AS hash, detected_at AS at FROM relay_race WHERE detected_at BETWEEN ? AND ?').all(from, to)) {
    core.set(canonical(r.hash), r.at);
  }
  const kept = [];
  const raced = new Set();
  for (const r of races) {
    const c = core.get(r.prevhash);
    if (c != null && Math.abs(r.at - c) <= CORE_MATCH_MS) {
      kept.push({ id: r.id, at: r.at, core: c, ms: new Map() });
      raced.add(r.prevhash);
    }
  }
  if (kept.length) {
    const byId = new Map(kept.map((r) => [r.id, r]));
    const rows = db.instance
      .prepare(`SELECT race_id AS race, pool_id AS pool, latency_ms AS ms FROM stratum_observation
                WHERE race_id IN (${kept.map(() => '?').join(',')})`)
      .all(...kept.map((r) => r.id));
    for (const r of rows) byId.get(r.race).ms.set(r.pool, r.ms);
  }
  if (!last) {
    const stretches = listening();
    const heard = (at) => stretches.some(([from, to]) => at >= from + GRACE_MS && at <= to);
    for (const [hash, at] of core) {
      if (!raced.has(hash) && at >= since && at <= now - UNRACED_AFTER_MS && heard(at)) kept.push({ id: null, at, core: at, ms: new Map() });
    }
    kept.sort((a, b) => a.at - b.at);
  }
  return kept;
}

// How long after Core this pool's job came in this race. undefined when it
// sent none: no row (not connected) or a miss (connected and silent) - one
// rule for both (R-0712-06, 07.12.2026). Silence counts in the answer rate,
// and MIN_REPORTS keeps a pool that often says nothing out of the fastest;
// as 8 s in the mean it outweighed what decides, and only for the pool that
// stayed connected - a dropped one got nothing.
function afterCore(race, poolId) {
  const ms = race.ms.get(poolId);
  return ms == null ? undefined : race.at + ms - race.core;
}

/**
 * A pool's numbers on the given races. A block it sent no job for - no row
 * (reconnecting, not yet ready) or a miss row - counts as a miss, so a pool
 * that never connects shows as silent, but stays out of the mean (afterCore).
 */
function statsOn(poolId, races) {
  const times = [];
  let misses = 0;
  for (const r of races) {
    const t = afterCore(r, poolId);
    if (t === undefined) misses += 1;
    else times.push(t);
  }
  return {
    blocks: races.length,
    misses,
    reports: races.length - misses,
    scoreMs: times.length ? times.reduce((a, b) => a + b, 0) / times.length : null,
  };
}

// A pool's test blocks: the first 10 after it joined (and the grace).
const chancesOf = (entry, races) => races.filter((r) => r.at > entry.joined_at + GRACE_MS).slice(0, SCREEN_BLOCKS);

// Whether these chances may still change: Core announced a block among them
// that no pool raced, and it is too young to count yet (UNRACED_AFTER_MS).
// Taken now, a later block would stand in its place - 8 of 10 answered where
// the first ten blocks held 7 (review R-1212-05 #7). Waited for instead; at
// most until the last of them is UNRACED_AFTER_MS old.
function unsettled(blocks, after, now) {
  if (!blocks.length) return false;
  const last = blocks[blocks.length - 1];
  if (now - last.at >= UNRACED_AFTER_MS) return false;
  const announced = db.instance.prepare('SELECT COUNT(*) AS n FROM relay_race WHERE detected_at > ? AND detected_at <= ?')
    .get(after, last.core).n;
  return announced > blocks.filter((r) => r.core > after && r.core <= last.core).length;
}

/**
 * "vs yours", block by block (R-2911-01): on each block where both have a
 * sent a job, how much later than the local pool this pool's job came. Two
 * means taken on different blocks would compare nothing. `paired` is how many blocks it rests on.
 */
function vsOwnOn(poolId, ownId, races) {
  if (ownId == null) return { vsOwnMs: null, paired: 0 };
  let sum = 0;
  let paired = 0;
  for (const r of races) {
    const a = afterCore(r, poolId);
    const b = afterCore(r, ownId);
    if (a === undefined || b === undefined) continue;
    sum += a - b;
    paired += 1;
  }
  return { vsOwnMs: paired ? sum / paired : null, paired };
}

// Whether a race says who was faster: with a job from one pool only it was
// first against nobody, 0 ms behind itself. The table's rule (stratum.js).
function compared(race) {
  let n = 0;
  for (const ms of race.ms.values()) if (ms != null && (n += 1) > 1) return true;
  return false;
}

// On how many of the given races this pool's job came first of all that
// raced it (01.12.2026: the owner wants to see, on a phone too, how often a
// pool on trial was first on its own test blocks).
function firstsOn(poolId, races) {
  let n = 0;
  for (const r of races) {
    const mine = r.ms.get(poolId);
    if (mine == null || !compared(r)) continue;
    if ([...r.ms.values()].every((ms) => ms == null || ms >= mine)) n += 1;
  }
  return n;
}

/**
 * How far behind the first job of each block this pool's job came, on
 * average over the blocks it sent one for - a block without (no row, or a
 * miss) is left out, as for statsOn, and so is one no other pool answered.
 * null when it has none.
 */
function behindFirstOn(poolId, races) {
  let sum = 0;
  let n = 0;
  for (const r of races) {
    const ms = r.ms.get(poolId);
    if (ms == null || !compared(r)) continue;
    sum += ms;
    n += 1;
  }
  return n ? sum / n : null;
}

// The local pool's mean after Core on the given races; null when it sent nothing.
function ownScore(ownId, races) {
  if (ownId == null) return null;
  const times = races.map((r) => afterCore(r, ownId)).filter((t) => t !== undefined);
  return times.length ? times.reduce((a, b) => a + b, 0) / times.length : null;
}

const byScore = (a, b) => (a.scoreMs ?? Infinity) - (b.scoreMs ?? Infinity);

// Which local pool "vs yours" is measured against: with two or more, the
// fastest over the last blocks, if it has SCREEN_BLOCKS of them - the run
// asks whether any pool beats the best one here (21.12.2026: GoBrrr over ZMQ
// was the yardstick beside Bassin over IPC, and every pool looked faster).
// Fixed at the start: each pool's number is saved against it. Otherwise the
// first one switched on, as before.
function yardstick(own) {
  const first = own.find((r) => r.enabled)?.id ?? own[0]?.id ?? null;
  if (own.length < 2) return first;
  const races = coreRaces({ last: HISTORY_RACES });
  let best = null;
  for (const r of own) {
    if (!r.enabled) continue;
    const times = races.map((race) => afterCore(race, r.id)).filter((t) => t !== undefined);
    if (times.length < SCREEN_BLOCKS) continue;
    const mean = times.reduce((a, b) => a + b, 0) / times.length;
    if (!best || mean < best.mean) best = { id: r.id, mean };
  }
  return best ? best.id : first;
}

/**
 * Who the run would start with: the local pools, the listed pools racing
 * now that already have their 10 blocks, and the queue.
 */
// An empty job first on most of these blocks it answered (11.12.2026).
function emptyOn(poolId, races) {
  if (!races.length) return false;
  const seen = db.instance.prepare(`SELECT with_txs AS tx FROM stratum_observation
      WHERE pool_id = ? AND latency_ms IS NOT NULL AND with_txs IS NOT NULL AND race_id IN (${races.map(() => '?').join(',')})`)
    .all(poolId, ...races.map((r) => r.id));
  return seen.filter((o) => o.tx === 0).length * 2 > seen.length;
}

function plan(kind = 'all') {
  const rows = chosenRows();
  const own = rows.filter((r) => isLocalHost(r.host));
  const ownId = yardstick(own);
  const publicRows = rows.filter((r) => !isLocalHost(r.host));
  // Only pools that race now: a paused one is not known to work (R-2811-04).
  // A pool added by hand that is not on the list is not part of a run.
  const racing = publicRows.filter((r) => {
    const e = catalog.find(r.host, r.port);
    return r.enabled && e && ofKind(kind)(e);
  });
  const history = racing.length ? coreRaces({ last: HISTORY_RACES }) : [];
  const ownIds = new Set(own.map((r) => r.id));
  const fullGroup = (race) => [...race.ms.keys()].filter((id) => !ownIds.has(id)).length >= TAKEOVER_POOLS;
  const done = new Set();
  const tested = [];
  for (const r of racing) {
    const e = catalog.find(r.host, r.port);
    const k = `${e.host}:${e.port}`;
    // One per listed pool: a 1.0 database may hold it in two spellings (review).
    if (done.has(k)) continue;
    // The last 10 blocks, and a row on every one: a block without one may be
    // a pause as well as a drop, and either way it would count against the
    // pool here, not in the run - such a pool is tested in the run (R-2911-01,
    // review).
    const mine = history.slice(-SCREEN_BLOCKS);
    if (mine.length < SCREEN_BLOCKS || !mine.every((race) => race.ms.has(r.id) && fullGroup(race))) continue;
    done.add(k);
    tested.push({ row: r, entry: e, ...statsOn(r.id, mine), ...vsOwnOn(r.id, ownId, mine),
      firstMs: behindFirstOn(r.id, mine), firsts: firstsOn(r.id, mine), empty: emptyOn(r.id, mine) });
  }
  const queue = catalog.all().filter((p) => ofKind(kind)(p) && !done.has(`${p.host}:${p.port}`));
  const places = Math.min(PROBES, MAX_RACING - own.length);
  return { own, ownId, publicRows, tested, queue, places };
}

// The trial places of a run; a state from an earlier test build has none stored.
function placesOf(s) {
  if (s.places != null) return s.places;
  const locals = chosenRows().filter((r) => isLocalHost(r.host)).length;
  return Math.max(0, Math.min(PROBES, MAX_RACING - locals));
}

// When Core last announced a block to this app, or null.
const lastCoreAt = () => db.instance.prepare('SELECT MAX(detected_at) AS at FROM relay_race').get().at ?? null;

// Blocks to go, as a time. The pools move in groups: a place frees when its
// pool has its 10, and the next from the queue takes it - so the places are
// played through one by one, and the last group needs its full 10 (R-2911-01).
function estimateMs(queued, left, places) {
  if (places <= 0) return null;
  const lanes = Array.from({ length: places }, (_, i) => left[i] ?? 0).sort((a, b) => a - b);
  for (let i = 0; i < queued; i += 1) {
    lanes[0] += SCREEN_BLOCKS;
    lanes.sort((a, b) => a - b);
  }
  return Math.round(Math.max(...lanes) * BLOCK_MS);
}

// What the final adds to a run's time: its blocks and the moment to connect;
// nothing when there would be no final.
const finalMs = (pools) => (Math.min(pools, FINAL_POOLS) >= 2 ? FINAL_BLOCKS * BLOCK_MS + GRACE_MS : 0);

// What a run of each kind would take, for the question before it starts.
function preview() {
  const kinds = {};
  let hasOwn = false;
  let places = PROBES;
  for (const kind of KINDS) {
    const p = plan(kind);
    hasOwn = p.ownId != null;
    places = p.places;
    const est = estimateMs(p.queue.length, [], p.places);
    kinds[kind] = { total: p.tested.length + p.queue.length, estimateMs: est == null ? null : est + finalMs(p.tested.length + p.queue.length) };
  }
  return { total: kinds.all.total, estimateMs: kinds.all.estimateMs, hasOwn, places, kinds };
}

/** Starts a run. The owner's choice is replaced; every pool keeps its numbers. */
function start(now = Date.now(), random = Math.random, kind = 'all') {
  if (!KINDS.includes(kind)) throw new Error(`unknown kind ${kind}`);
  return db.instance.transaction(() => {
    const p = plan(kind);
    if (p.places <= 0) {
      const err = new Error(`${p.own.length} local pools leave no place to test others - remove some first`);
      err.code = 'NO_PLACES';
      throw err;
    }
    // None yet - a fresh install before its first block (11.12.2026): it may
    // start, the run waits for the next block anyway and says "Waiting for
    // Core" if none comes. Blocks that stopped coming are what stops it.
    const core = lastCoreAt();
    if (core != null && now - core > CORE_RECENT_MS) {
      const err = new Error('Core has not announced a block to Peer Lab lately (ZMQ hashblock) - the test is timed on it');
      err.code = 'NO_CORE';
      throw err;
    }
    db.instance.prepare('DELETE FROM stratum_auto_pool').run();
    // The owner's choice as it was: back when the run is stopped without
    // "Use the top 5" (R-0312-03: it stayed replaced, a favourite added by hand
    // switched off for good).
    // Started over while one runs: its choice is already the run's, so the one
    // from before that run is kept (R-0712-06: a favourite was lost). After a
    // finished one the choice is the owner's own again, edits and all.
    const prev = readState();
    const before = prev.state === 'running' && Array.isArray(prev.before) ? prev.before
      : db.instance.prepare('SELECT id, chosen, enabled, label FROM stratum_pool').all();
    const ins = db.instance.prepare(`INSERT INTO stratum_auto_pool
      (host, port, pool_id, status, pos, joined_at, ended_at, blocks, misses, reports, score_ms, vs_own_ms, paired, first_ms, firsts)
      VALUES (@host, @port, @pool_id, @status, @pos, @joined_at, @ended_at, @blocks, @misses, @reports, @score_ms, @vs_own_ms, @paired, @first_ms, @firsts)`);
    for (const t of p.tested) {
      ins.run({ host: t.entry.host, port: t.entry.port, pool_id: t.row.id, status: 'done', pos: 0, joined_at: null, ended_at: now,
        blocks: t.blocks, misses: t.misses, reports: t.reports, score_ms: t.scoreMs, vs_own_ms: t.vsOwnMs, paired: t.paired,
        first_ms: t.firstMs, firsts: t.firsts });
    }
    queueOrder([...p.queue], random).forEach((entry, i) => {
      ins.run({ host: entry.host, port: entry.port, pool_id: null, status: 'queued', pos: i + 1, joined_at: null, ended_at: null,
        blocks: null, misses: null, reports: null, score_ms: null, vs_own_ms: null, paired: null, first_ms: null, firsts: null });
    });
    // Out of the race: every public pool. The local ones race all the way
    // through, a paused one too.
    const out = db.instance.prepare('UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE id = ?');
    for (const r of p.publicRows) out.run(r.id);
    for (const r of p.own) db.instance.prepare('UPDATE stratum_pool SET enabled = 1 WHERE id = ?').run(r.id);
    const preKey = (t) => `${String(t.entry.host).toLowerCase()}:${t.entry.port}`;
    writeState({ state: 'running', startedAt: now, ownId: p.ownId, kind, places: p.places, before,
      preTested: p.tested.map(preKey), preEmpty: p.tested.filter((t) => t.empty).map(preKey) });
    fill(now, p.places);
    return true;
  }).immediate();
}

// The tested pools with a result, fastest first: behind the first job of
// each block, the most firsts on a tie - the order the page shows. With
// `skip`, the pools in it are passed over and the next move up ("Without
// empty", 11.12.2026).
function fastest(n, skip = null) {
  const rows = db.instance
    .prepare(`SELECT host, port, pool_id FROM stratum_auto_pool
              WHERE status = 'done' AND reports * ? >= ? * blocks AND first_ms IS NOT NULL
                -- and, after a final, enough answers in it (R-0312-03)
                AND (final_blocks IS NULL OR final_reports IS NULL OR final_reports * ? >= ? * final_blocks)
              -- A tie at the cutoff (several groups' winners first on all ten,
              -- 0 ms): after Core decides, timed from the same announcement on
              -- every block and so comparable across groups; then the queue order,
              -- never the database's whim (R-0312-03 C).
              ORDER BY final_ms IS NULL, final_ms, final_firsts DESC, first_ms, firsts DESC, score_ms IS NULL, score_ms, pos`)
    .all(SCREEN_BLOCKS, MIN_REPORTS, FINAL_BLOCKS, MIN_REPORTS);
  // Before the cut: a pool gone from the list since the run cannot be taken,
  // and the next one fills its place (24.12.2026).
  return rows.filter((r) => catalog.find(r.host, r.port) && !(skip && r.pool_id != null && skip.has(r.pool_id))).slice(0, n);
}

// Pools whose first job was coinbase-only on most blocks they answered in
// the run's test blocks: up to the final (11.12.2026, review: one that turned
// "empty" only in the final left "Without empty" a finalist short), or to
// the end with no final - a finished report does not change (R-1012-03).
// A pool taken over as already tested is judged once, at the start, on the
// blocks it was taken over on (s.preTested, s.preEmpty by host:port; review:
// counted as without, it filled the final's places for those; a block caught
// as the run began must not decide it).
function emptyFirstIds(s) {
  const until = s.finalAt || s.finishedAt || Number.MAX_SAFE_INTEGER;
  const key = (h, p) => `${String(h).toLowerCase()}:${p}`;
  const preTested = new Set(s.preTested || []);
  const preEmpty = new Set(s.preEmpty || []);
  const pre = new Set();
  const out = new Set();
  for (const r of db.instance.prepare(`SELECT host, port, pool_id AS id, empty_first AS e FROM stratum_auto_pool WHERE pool_id IS NOT NULL`).all()) {
    const k = key(r.host, r.port);
    if (preTested.has(k)) pre.add(r.id);
    if (preEmpty.has(k)) out.add(r.id);
    // Saved with its 10 test blocks: decided on exactly those (review R-1212-05 #8).
    if (r.e != null && !preTested.has(k)) {
      pre.add(r.id);
      if (r.e === 1) out.add(r.id);
    }
  }
  for (const { id } of db.instance.prepare(`SELECT pool_id AS id FROM stratum_observation
      WHERE race_id IN (SELECT id FROM stratum_race WHERE created_at >= ? AND created_at <= ?) GROUP BY pool_id
      HAVING SUM(CASE WHEN with_txs = 0 AND latency_ms IS NOT NULL THEN 1 ELSE 0 END) * 2
        > SUM(CASE WHEN with_txs IS NOT NULL AND latency_ms IS NOT NULL THEN 1 ELSE 0 END)`)
    .all(s.startedAt || 0, until)) {
    if (!pre.has(id)) out.add(id);
  }
  return out;
}

/**
 * A run finished before the yardstick changed (02.12.2026) has no first_ms:
 * worked out once from the races it kept, so its ranking is the new one too.
 */
function fillBehindFirst(s) {
  if (s.state !== 'done' || !s.startedAt) return s;
  // firsts, not first_ms: a pool that never sent a job keeps first_ms null
  // for good, and would be worked out again on every look.
  const missing = db.instance.prepare(`SELECT * FROM stratum_auto_pool WHERE status = 'done' AND blocks IS NOT NULL AND firsts IS NULL`).all();
  if (!missing.length && (s.ownId == null || s.ownFirstMs !== undefined)) return s;
  const races = coreRaces({ since: s.startedAt, now: s.finishedAt || Date.now() });
  // A pool tested before the run (joined_at null) was tested on the last 10
  // blocks before it started, as plan() took them.
  const before = missing.some((e) => e.joined_at == null)
    ? coreRaces({ since: s.startedAt - 2 * 24 * 60 * 60_000, now: s.startedAt }).filter((r) => r.at < s.startedAt && r.id != null).slice(-SCREEN_BLOCKS)
    : [];
  const set = db.instance.prepare('UPDATE stratum_auto_pool SET first_ms = ?, firsts = ? WHERE host = ? AND port = ?');
  for (const e of missing) {
    const mine = e.joined_at == null ? before : chancesOf(e, races);
    set.run(behindFirstOn(e.pool_id, mine), firstsOn(e.pool_id, mine), e.host, e.port);
  }
  if (s.ownFirstMs === undefined) {
    s = { ...s, ownFirstMs: behindFirstOn(s.ownId, races) };
    writeState(s);
  }
  return s;
}

function needsBackfill() {
  const s = readState();
  if (s.state !== 'done' || !s.startedAt) return false;
  if (s.ownId != null && s.ownFirstMs === undefined) return true;
  return Boolean(db.instance.prepare(`SELECT 1 FROM stratum_auto_pool WHERE status = 'done' AND blocks IS NOT NULL AND firsts IS NULL LIMIT 1`).get());
}

// The same, as a write of its own (review): inside status()'s read it could
// meet the stratum worker's write and fail at once (SQLITE_BUSY_SNAPSHOT).
const backfill = () => db.instance.transaction(() => { fillBehindFirst(readState()); }).immediate();

// The owner's choice from before the run, as it was (R-0312-03).
function restoreBefore(s) {
  if (!Array.isArray(s.before)) return;
  const was = new Map(s.before.map((r) => [r.id, r]));
  const set = db.instance.prepare('UPDATE stratum_pool SET chosen = ?, enabled = ? WHERE id = ?');
  // The name the owner gave it: a test names a list pool as the list does
  // (fill), and "Mein Alias" stayed "CKPool Solo Australia" (R-1012-03).
  const name = db.instance.prepare('UPDATE stratum_pool SET label = ? WHERE id = ?');
  for (const r of db.instance.prepare('SELECT id FROM stratum_pool').all()) {
    const b = was.get(r.id);
    set.run(b ? b.chosen : 0, b ? b.enabled : 0, r.id);
    if (b && typeof b.label === 'string' && b.label) name.run(b.label, r.id);
  }
}

// Done: the result stays on the page, and the race goes on with the owner's
// choice from before the run - not the local pool alone until someone looks
// (09.12.2026). "Use the top 5" still replaces it.
function finish(s, now, races) {
  restoreBefore(s);
  // Not kept: from here on the choice is the owner's to change.
  const { before, ...rest } = s;
  writeState({ ...rest, state: 'done', finishedAt: now, ownMs: ownScore(s.ownId, races), ownFirstMs: behindFirstOn(s.ownId, races) });
  db.movePools(); // as in settle()
}

/**
 * Once at the start: a run that finished under 1.5 or older still holds the
 * choice from before it, and the pool list was locked since. Given back (before
 * 1.3.0 only the local pool raced on), then dropped, so it cannot undo a later
 * change.
 */
function settle() {
  db.instance.transaction(() => {
    const { before, ...rest } = readState();
    if (rest.state !== 'done' || !Array.isArray(before)) return;
    restoreBefore({ before });
    writeState(rest);
  }).immediate();
  // The choice given back may name the retired EU CKPool, moved when the
  // database was opened (review 22.12.2026).
  db.movePools();
}

/**
 * Off. With `use`, the five fastest of a finished run join the race (with
 * `noEmpty`, the five fastest without an empty job first); else
 * the choice from before the run comes back (R-0312-03). Returns how
 * many joined. `use` on a run that is not finished (a page left open from an
 * earlier run) changes nothing (R-2911-01).
 */
function stop({ use = false, remove = false, run = null, noEmpty = false } = {}) {
  if (use) backfill();
  return db.instance.transaction(() => {
    const s = readState();
    let added = 0;
    if ((use || remove) && s.state !== 'done') return null;
    // A page still showing an earlier run: not this run's five (R-1012-03).
    // Nor a "Stop test" asked for an earlier one (review 28.12.2026).
    if (run != null && run !== s.startedAt) return null;
    // The five, or what is left of the race's twenty beside the local pools
    // (review) - still on the list.
    const locals = chosenRows().filter((r) => r.enabled && isLocalHost(r.host)).length;
    const picks = use ? fastest(Math.max(0, Math.min(5, MAX_RACING - locals)), noEmpty ? emptyFirstIds(s) : null).map((f) => catalog.find(f.host, f.port)).filter(Boolean) : [];
    if (use && picks.length) {
      // They replace the public pools raced before (back since the run ended,
      // 09.12.2026); the local ones stay. None to take: the choice stays
      // (R-0912-01).
      for (const r of chosenRows()) {
        if (!isLocalHost(r.host)) db.instance.prepare('UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE id = ?').run(r.id);
      }
      for (const entry of picks) {
        const row = db.instance.prepare('SELECT id FROM stratum_pool WHERE lower(host) = lower(?) AND port = ? ORDER BY chosen DESC, id').get(entry.host, entry.port);
        if (row) db.instance.prepare('UPDATE stratum_pool SET chosen = 1, enabled = 1, label = ? WHERE id = ?').run(entry.name, row.id);
        else {
          db.instance.prepare('INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES (?, ?, ?, 1, 1, ?)')
            .run(entry.name, entry.host, entry.port, Date.now());
        }
        added += 1;
      }
    }
    // Stopped: the choice from before the run. A finished one gave it back
    // when it ended, and the owner may have changed it since.
    if (s.state === 'running') restoreBefore(s);
    db.instance.prepare('DELETE FROM meta WHERE key = ?').run(META_KEY);
    db.movePools(); // as in settle()
    return added;
  }).immediate();
}

// Trial places filled from the queue, in its order.
function fill(now, places) {
  const probes = db.instance.prepare(`SELECT COUNT(*) AS n FROM stratum_auto_pool WHERE status = 'probe'`).get().n;
  if (probes >= places) return 0;
  // A group runs to its end before the next joins: topped up on the next
  // tick, its pools would end at different blocks and the last could again
  // race alone (review of #4).
  if (probes) return 0;
  // A new group, when the last one is done: the queue in groups of even size.
  // 76 shared pools in groups of 15 left one to race alone at the end - first
  // on every block, 0 ms behind itself, into the final (review R-1212-05 #4).
  // Six groups of 12 or 13 instead.
  let free = places;
  const queued = db.instance.prepare(`SELECT COUNT(*) AS n FROM stratum_auto_pool WHERE status = 'queued'`).get().n;
  if (queued > 0) free = Math.min(free, Math.ceil(queued / Math.ceil(queued / places)));
  const next = db.instance.prepare(`SELECT host, port FROM stratum_auto_pool WHERE status = 'queued' ORDER BY pos LIMIT ?`).all(free);
  for (const q of next) {
    const entry = catalog.find(q.host, q.port);
    let id = null;
    if (entry) {
      const row = db.instance.prepare('SELECT id FROM stratum_pool WHERE lower(host) = lower(?) AND port = ? ORDER BY chosen DESC, id').get(entry.host, entry.port);
      if (row) {
        db.instance.prepare('UPDATE stratum_pool SET chosen = 1, enabled = 1, label = ? WHERE id = ?').run(entry.name, row.id);
        id = row.id;
      } else {
        id = Number(db.instance
          .prepare('INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES (?, ?, ?, 1, 1, ?)')
          .run(entry.name, entry.host, entry.port, now).lastInsertRowid);
      }
    }
    // A pool gone from the list since the run began is skipped.
    db.instance
      .prepare(`UPDATE stratum_auto_pool SET status = ?, pool_id = ?, joined_at = ?, ended_at = ? WHERE host = ? AND port = ?`)
      .run(id ? 'probe' : 'done', id, now, id ? null : now, q.host, q.port);
  }
  return next.length;
}

// The final's blocks: the first ones after the finalists had their moment to
// connect, the same for all of them.
function finalBlocks(s, now) {
  return coreRaces({ since: s.finalAt, now }).filter((r) => r.at > s.finalAt + GRACE_MS).slice(0, FINAL_BLOCKS);
}

// Every pool has had its 10: the fastest fifteen race again, together. Fewer than
// two make no final. Returns whether it started.
function startFinal(s, now) {
  const n = Math.min(FINAL_POOLS, placesOf(s));
  const picks = n >= 2 ? withClean(fastest(n), n, emptyFirstIds(s)) : [];
  if (picks.length < 2) return false;
  for (const f of picks) {
    const entry = catalog.find(f.host, f.port);
    if (!entry) continue;
    const row = db.instance.prepare('SELECT id FROM stratum_pool WHERE lower(host) = lower(?) AND port = ? ORDER BY chosen DESC, id').get(entry.host, entry.port);
    const id = row ? row.id : Number(db.instance
      .prepare('INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES (?, ?, ?, 1, 1, ?)')
      .run(entry.name, entry.host, entry.port, now).lastInsertRowid);
    if (row) db.instance.prepare('UPDATE stratum_pool SET chosen = 1, enabled = 1, label = ? WHERE id = ?').run(entry.name, id);
    db.instance.prepare(`UPDATE stratum_auto_pool SET status = 'final', pool_id = ? WHERE host = ? AND port = ?`).run(id, f.host, f.port);
  }
  writeState({ ...s, finalAt: now });
  return true;
}

// The fastest n, but with FINAL_CLEAN of them (or as many as there are)
// without an empty job first: the next such pools take the places of the
// slowest empty ones (11.12.2026). The fastest five always stay: with few
// places fewer are swapped in (review).
function withClean(picks, n, empty) {
  const isEmpty = (p) => p.pool_id != null && empty.has(p.pool_id);
  const want = Math.max(0, Math.min(FINAL_CLEAN, n - 5));
  const clean = picks.filter((p) => !isEmpty(p)).length;
  if (clean >= want) return picks;
  const key = (p) => `${String(p.host).toLowerCase()}:${p.port}`;
  const inPicks = new Set(picks.map(key));
  const extra = fastest(want, empty).filter((p) => !inPicks.has(key(p))).slice(0, want - clean);
  if (!extra.length) return picks;
  const out = picks.slice();
  let drop = extra.length - (n - out.length);
  for (let i = out.length - 1; i >= 0 && drop > 0; i -= 1) {
    if (isEmpty(out[i])) { out.splice(i, 1); drop -= 1; }
  }
  return [...out, ...extra];
}

// Behind the first in the final: the same rule as the test blocks, over the
// blocks it sent a job for (R-0712-06). One answer and nine blocks away is
// 0 ms then, but too few answers - listed last and never the fastest
// (fewReports, fastest()).
const finalBehind = behindFirstOn;

// The final has its blocks: each finalist's numbers on them, and the run is done.
function endFinal(s, finalists, now) {
  const blocks = finalBlocks(s, now);
  if (blocks.length < FINAL_BLOCKS && finalists.length) return false;
  if (finalists.length && unsettled(blocks, s.finalAt + GRACE_MS, now)) return false;
  const set = db.instance.prepare(`UPDATE stratum_auto_pool SET status = 'done', final_ms = ?, final_firsts = ?, final_blocks = ?, final_reports = ?
    WHERE host = ? AND port = ?`);
  const answered = (id) => blocks.filter((r) => r.ms.get(id) != null).length;
  for (const f of finalists) {
    set.run(finalBehind(f.pool_id, blocks), firstsOn(f.pool_id, blocks), blocks.length, answered(f.pool_id), f.host, f.port);
    db.instance.prepare('UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE id = ?').run(f.pool_id);
  }
  finish(s, now, coreRaces({ since: s.startedAt, now }));
  return true;
}

/**
 * After a block: moves the run on. Returns true when the pools racing
 * changed, so the worker connects and drops at once.
 */
function step(now = Date.now()) {
  return db.instance.transaction(() => {
    const s = readState();
    if (s.state !== 'running') return false;
    const races = coreRaces({ since: s.startedAt, now });
    const probes = db.instance.prepare(`SELECT * FROM stratum_auto_pool WHERE status = 'probe'`).all();
    const finalists = db.instance.prepare(`SELECT * FROM stratum_auto_pool WHERE status = 'final'`).all();
    let changed = false;
    // In a run only the local pools and the ones on trial race. Anything else
    // still ticked (left by an earlier test build, R-2911-01) goes out.
    const onTrial = new Set([...probes, ...finalists].map((p) => p.pool_id));
    for (const r of chosenRows()) {
      if (!isLocalHost(r.host) && !onTrial.has(r.id)) {
        db.instance.prepare('UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE id = ?').run(r.id);
        changed = true;
      }
    }
    for (const p of probes) {
      const mine = chancesOf(p, races);
      if (mine.length < SCREEN_BLOCKS) continue;
      if (unsettled(mine, p.joined_at + GRACE_MS, now)) continue;
      // Its numbers are saved once, from its 10 blocks.
      const st = statsOn(p.pool_id, mine);
      const v = vsOwnOn(p.pool_id, s.ownId, mine);
      db.instance.prepare(`UPDATE stratum_auto_pool SET status = 'done', ended_at = ?, blocks = ?, misses = ?, reports = ?,
        score_ms = ?, vs_own_ms = ?, paired = ?, first_ms = ?, firsts = ?, empty_first = ? WHERE host = ? AND port = ?`)
        .run(now, st.blocks, st.misses, st.reports, st.scoreMs, v.vsOwnMs, v.paired,
          behindFirstOn(p.pool_id, mine), firstsOn(p.pool_id, mine), emptyOn(p.pool_id, mine) ? 1 : 0, p.host, p.port);
      db.instance.prepare('UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE id = ?').run(p.pool_id);
      changed = true;
    }
    if (s.finalAt) return endFinal(s, finalists, now) || changed;
    if (fill(now, placesOf(s))) changed = true;
    const left = db.instance.prepare(`SELECT COUNT(*) AS n FROM stratum_auto_pool WHERE status IN ('probe', 'queued')`).get().n;
    if (!left && startFinal(s, now)) return true;
    if (!left) {
      // The local pool's number is kept with the result: the races are not
      // read again for it, and later blocks do not change it.
      finish(s, now, races);
      changed = true;
    }
    return changed;
  }).immediate();
}

/** The run as the page shows it, read in one go (review: a step between reads). */
function status() {
  // Only when there is something to fill (R-0312-02): a write of its own
  // takes the database's one writer slot, and a plain look must not wait
  // for the stratum worker's writes.
  if (needsBackfill()) backfill();
  return db.instance.transaction(() => statusNow())();
}

// The pools stop({ use }) would take now, as the page's rows; with `skip`,
// those stop({ use, noEmpty }) would take.
function picksNow(ranking, skip = null) {
  const locals = chosenRows().filter((r) => r.enabled && isLocalHost(r.host)).length;
  const key = (p) => `${String(p.host).toLowerCase()}:${p.port}`;
  const byKey = new Map(ranking.map((p) => [key(p), p]));
  return fastest(Math.max(0, Math.min(5, MAX_RACING - locals)), skip).map((f) => byKey.get(key(f))).filter(Boolean);
}

function statusNow() {
  const s = readState();
  if (s.state === 'off') return { state: 'off', ...preview() };
  const running = s.state === 'running';
  const races = running ? coreRaces({ since: s.startedAt }) : [];
  const ownMs = running ? ownScore(s.ownId, races) : s.ownMs ?? null;
  // The local pool behind the first job, over the whole run so far.
  const ownFirstMs = running ? behindFirstOn(s.ownId, races) : s.ownFirstMs ?? null;
  const ownRow = s.ownId != null ? db.instance.prepare('SELECT id, label FROM stratum_pool WHERE id = ?').get(s.ownId) : null;
  // A local pool that has not sent a job in the run (paused, down) is no
  // yardstick: then it is as if there were none (R-2811-04).
  const own = ownRow && ownMs != null ? ownRow : null;
  // Pools that left the list during the run were skipped, not tested.
  const rows = db.instance.prepare('SELECT * FROM stratum_auto_pool ORDER BY pos').all()
    .filter((e) => !(e.status === 'done' && e.blocks == null && !catalog.find(e.host, e.port)));
  // The last blocks raced, none of them announced by Core: the run waits.
  let coreSilent = false;
  if (running) {
    const lastRaces = db.instance.prepare('SELECT created_at AS at FROM stratum_race WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?')
      .all(s.startedAt, CORE_SILENT_BLOCKS);
    const newestCore = races.length ? races[races.length - 1].at : -Infinity;
    coreSilent = lastRaces.length === CORE_SILENT_BLOCKS && lastRaces.every((r) => r.at > newestCore);
  }
  const finalSoFar = running && s.finalAt ? finalBlocks(s, Date.now()) : [];
  // Minutes since the last block the test counted (or since it, or its final,
  // began): also when Core and the pools went quiet together, which
  // coreSilent cannot see.
  const lastCounted = Math.max(races.length ? races[races.length - 1].at : 0, s.finalAt || 0, s.startedAt || 0);
  const stalledMin = running && Date.now() - lastCounted > STALL_MS ? Math.floor((Date.now() - lastCounted) / 60_000) : null;
  const emptyFirst = emptyFirstIds(s);
  const pools = [];
  const left = [];
  let queued = 0;
  for (const e of rows) {
    if (e.status === 'queued') {
      queued += 1;
      continue;
    }
    const entry = catalog.find(e.host, e.port);
    let st = { blocks: e.blocks, misses: e.misses, reports: e.reports, scoreMs: e.score_ms, firstMs: e.first_ms, firsts: e.firsts };
    // "vs yours" block by block, as saved from its test blocks (vsOwnOn).
    let vs = e.vs_own_ms;
    // In the final, or after it: its numbers there (so far).
    const fin = e.status === 'final'
      ? { finalMs: finalBehind(e.pool_id, finalSoFar), finalFirsts: firstsOn(e.pool_id, finalSoFar), finalBlocks: finalSoFar.length,
        finalReports: finalSoFar.filter((r) => r.ms.get(e.pool_id) != null).length }
      : { finalMs: e.final_ms, finalFirsts: e.final_firsts, finalBlocks: e.final_blocks, finalReports: e.final_reports };
    // A pool on trial: its numbers so far.
    if (e.status === 'probe') {
      const mine = chancesOf(e, races);
      st = statsOn(e.pool_id, mine);
      st.firstMs = behindFirstOn(e.pool_id, mine);
      st.firsts = firstsOn(e.pool_id, mine);
      vs = vsOwnOn(e.pool_id, s.ownId, mine).vsOwnMs;
      left.push(SCREEN_BLOCKS - st.blocks);
    }
    // Only on the blocks both raced (R-0312-03 C, 03.12.2026): the pool's mean
    // held against the local pool's over the whole run compared different
    // blocks, and a pool behind yours on every block it raced could show as
    // ahead. It can now disagree with the ranking's order, which is behind
    // the first job; the number is true for the pool it stands next to.
    const vsOwnMs = own && vs != null ? vs : null;
    pools.push({
      id: e.status === 'done' ? null : e.pool_id,
      name: entry ? entry.name : e.host,
      // Where a miner connects: the winner's line in the card (02.12.2026).
      host: e.host,
      port: e.port,
      country: entry ? entry.country : null,
      continent: entry ? continentOf(entry.country) : null,
      emptyFirst: e.pool_id != null && emptyFirst.has(e.pool_id),
      sv2: Boolean(entry && entry.sv2),
      status: e.status === 'done' ? 'done' : e.status === 'final' ? 'final' : 'probe',
      ...st,
      ...fin,
      vsOwnMs,
      // As a share: a pool finished on 20 blocks before the run was 10 (30.11.2026)
      // needs as many in 20 as 8 in 10, not 8 of 20.
      // In the final too: after it, too few answers there (R-0312-03).
      // In a final still running, once it has missed more of its blocks than
      // it may and can no longer reach MIN_REPORTS (R-0712-06): one silent
      // block early on would else send it to the end and back (review).
      fewReports: e.status === 'done' && fin.finalBlocks != null && fin.finalReports != null ? fin.finalReports * FINAL_BLOCKS < MIN_REPORTS * fin.finalBlocks
        : e.status === 'final' && fin.finalBlocks && fin.finalBlocks - fin.finalReports > FINAL_BLOCKS - MIN_REPORTS ? true
        : e.status !== 'probe' && st.blocks != null && (st.reports ?? 0) * SCREEN_BLOCKS < MIN_REPORTS * st.blocks,
    });
  }
  // Behind the first job of each block, the most firsts on a tie (02.12.2026),
  // with or without a local pool. Every tested pool in that order - the whole
  // ranking (R-2911-01) - those with too few answers after the rest; the
  // fastest and the counts only from the others.
  // The final's pools first, in the final's order (03.12.2026).
  const order = (a, b) => (a.finalMs == null) - (b.finalMs == null) || (a.finalMs ?? 0) - (b.finalMs ?? 0)
    || (b.finalFirsts ?? 0) - (a.finalFirsts ?? 0)
    || (a.firstMs == null) - (b.firstMs == null) || (a.firstMs ?? 0) - (b.firstMs ?? 0)
    || (b.firsts ?? 0) - (a.firsts ?? 0) || byScore(a, b);
  const ranking = pools.filter((p) => p.status !== 'probe' && p.blocks != null)
    .sort((a, b) => a.fewReports - b.fewReports || order(a, b));
  const measured = ranking.filter((p) => !p.fewReports && p.firstMs != null);
  const compared = own ? measured.filter((p) => p.vsOwnMs != null) : [];
  const faster = compared.filter((p) => p.vsOwnMs < -EVEN_MS).length;
  const even = compared.filter((p) => Math.abs(p.vsOwnMs) <= EVEN_MS).length;
  const slower = compared.filter((p) => p.vsOwnMs > EVEN_MS).length;
  return {
    state: s.state,
    kind: s.kind || 'all',
    startedAt: s.startedAt,
    finishedAt: s.finishedAt || null,
    total: rows.length,
    tested: rows.length - queued - left.length,
    queued,
    // The blocks of the run so far that Core announced: the local pools race
    // through all of them, so that is their Blocks column.
    runBlocks: races.length,
    // And on how many of them the local pool was first: its Wins in the run.
    ownFirsts: own ? firstsOn(own.id, races) : null,
    // The other local pools, through the whole run like the yardstick: their
    // "vs yours" and Wins on its blocks (21.12.2026: they showed dashes).
    locals: own ? Object.fromEntries(chosenRows().filter((r) => isLocalHost(r.host) && r.id !== own.id)
      .map((r) => [r.id, { vsOwnMs: vsOwnOn(r.id, own.id, races).vsOwnMs, firsts: firstsOn(r.id, races) }])) : {},
    // The pools on trial now, and the blocks counted so far - every finished
    // pool as its 10 plus those the trial pools have - so the bar grows with
    // each block, not only when a group of pools finishes.
    onTrial: left.length,
    blocksDone: (rows.length - queued - left.length) * SCREEN_BLOCKS + left.reduce((n, l) => n + SCREEN_BLOCKS - l, 0) + finalSoFar.length,
    blocksTotal: rows.length * SCREEN_BLOCKS + (finalMs(rows.length) ? FINAL_BLOCKS : 0),
    remainingMs: !running ? 0 : s.finalAt
      ? (FINAL_BLOCKS - finalSoFar.length) * BLOCK_MS + (finalSoFar.length ? 0 : Math.max(0, s.finalAt + GRACE_MS - Date.now()))
      : estimateMs(queued, left, placesOf(s)) + finalMs(rows.length),
    // The final, while it runs: how many race, and its blocks so far.
    final: running && s.finalAt ? { pools: pools.filter((p) => p.status === 'final').length, blocks: finalSoFar.length, of: FINAL_BLOCKS } : null,
    finalBlocks: FINAL_BLOCKS,
    own: own ? { id: own.id, label: own.label, scoreMs: ownMs, firstMs: ownFirstMs } : null,
    rank: own ? compared.filter((p) => p.vsOwnMs < 0).length + 1 : null,
    of: own ? compared.length + 1 : measured.length,
    coreSilent,
    stalledMin,
    faster,
    even,
    slower,
    silent: pools.filter((p) => p.status === 'done' && p.blocks && !p.reports).length,
    fewReports: ranking.filter((p) => p.fewReports).length,
    minReports: MIN_REPORTS,
    // Exactly the pools "Use the top 5" takes, in its order (R-1012-03): the
    // final's list showed finalists the button passes over for too few answers.
    fastest: picksNow(ranking),
    // What "Without empty" shows and takes (11.12.2026).
    fastestNoEmpty: picksNow(ranking, emptyFirst),
    ranking,
    screenBlocks: SCREEN_BLOCKS,
    // For "Run again": how long the next run would take.
    ...(s.state === 'done' ? (({ estimateMs, hasOwn, kinds, places }) => ({ estimateMs, hasOwn, kinds, places }))(preview()) : { estimateMs: null }),
    pools,
  };
}

module.exports = {
  KINDS, CORE_RECENT_MS, start, stop, settle, step, status, locked, preview, isLocalHost, queueOrder, continentOf, readState,
  PROBES, SCREEN_BLOCKS, GRACE_MS, BLOCK_MS, META_KEY, MIN_REPORTS, UNRACED_AFTER_MS, estimateMs, markListening,
  FINAL_POOLS, FINAL_CLEAN, FINAL_BLOCKS,
};
