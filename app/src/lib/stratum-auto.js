'use strict';

/**
 * "Find your fastest pool": a test run over every pool on the public list.
 *
 * While it runs the owner only watches. The race holds the owner's local
 * pools, the five fastest found so far ("top") and ten on trial ("probe").
 * A probe gets at least 20 blocks, then is either promoted (clearly faster
 * than the slowest of the five, on the same blocks), kept for up to 40
 * (too close to call) or let go. One that is plainly bad after five blocks
 * goes early. The next pool from the queue takes its place. When the queue
 * is empty the race keeps the local pools and the five, and the page shows
 * the result (28.11.2026).
 *
 * The run lives in the database, not in a process: the dashboard starts and
 * stops it, the stratum worker moves it on after each block (step), and a
 * restart of either picks it up where it was. Every change is one IMMEDIATE
 * transaction, as the other writers here.
 *
 * Times are what the race stores: how far behind the first pool of that
 * block each pool's job came. A block a pool had and sent nothing for counts
 * as the whole race window - a pool that is often silent does not look good.
 */

const db = require('./db');
const config = require('./config');
const catalog = require('./pool-catalog');

const META_KEY = 'stratum_auto';
const TOP = 5;
const PROBES = 10;
const SCREEN_BLOCKS = 20;
const MAX_BLOCKS = 40;
const EARLY_BLOCKS = 5;
const EARLY_BEHIND_MS = 1000;
const PROMOTE_MS = 25;
const EVEN_MS = 50;
// A pool just switched in needs a moment to connect and get its first job;
// a block inside that moment is not its chance yet.
const GRACE_MS = 60_000;
const BLOCK_MS = 10 * 60_000;
// The blocks a pool already has from before the run that make it tested.
const HISTORY_RACES = 100;

const missMs = () => config.stratumRaceTimeoutMs || 8000;

const CONTINENT = {
  AU: 'Oceania', NZ: 'Oceania',
  BR: 'South America', VE: 'South America',
  CA: 'North America', US: 'North America',
  ZA: 'Africa',
  AE: 'Asia', CN: 'Asia', GE: 'Asia', HK: 'Asia', ID: 'Asia', IL: 'Asia', IN: 'Asia', JP: 'Asia', KR: 'Asia',
  KZ: 'Asia', MY: 'Asia', OM: 'Asia', SG: 'Asia', TH: 'Asia', TR: 'Asia',
};
const continentOf = (country) => (country ? CONTINENT[country] || 'Europe' : null);

function isLocalHost(host) {
  const h = String(host || '').toLowerCase();
  return !h.includes('.') || h.endsWith('.local')
    || /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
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

// Running or finished and not yet taken: nothing in the pool list changes by hand.
function locked() {
  return readState().state !== 'off';
}

const chosenRows = () => db.instance.prepare('SELECT * FROM stratum_pool WHERE chosen = 1 ORDER BY id').all();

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

// What a pool did in the last HISTORY_RACES blocks: enough of them and it
// counts as tested before the run begins.
function historyOf(poolIds, ownId) {
  if (!poolIds.length) return new Map();
  const races = db.instance.prepare('SELECT id FROM stratum_race ORDER BY created_at DESC, id DESC LIMIT ?').all(HISTORY_RACES).map((r) => r.id);
  if (!races.length) return new Map();
  const rows = db.instance
    .prepare(`SELECT race_id AS race, pool_id AS pool, latency_ms AS ms FROM stratum_observation
              WHERE race_id IN (${races.map(() => '?').join(',')})`)
    .all(...races);
  const byRace = new Map();
  for (const r of rows) {
    if (!byRace.has(r.race)) byRace.set(r.race, new Map());
    byRace.get(r.race).set(r.pool, r.ms);
  }
  const out = new Map();
  for (const id of poolIds) {
    const lat = [];
    const vs = [];
    for (const m of byRace.values()) {
      if (!m.has(id)) continue;
      const ms = m.get(id) ?? missMs();
      lat.push(ms);
      const own = ownId != null ? m.get(ownId) : null;
      if (own != null) vs.push(ms - own);
    }
    out.set(id, summary(lat, vs));
  }
  return out;
}

function summary(lat, vs) {
  const miss = missMs();
  const misses = lat.filter((ms) => ms >= miss).length;
  return {
    blocks: lat.length,
    misses,
    reports: lat.length - misses,
    scoreMs: lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : null,
    vsOwnMs: vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null,
  };
}

/**
 * Who the run would start with: the local pools, the ones already tested
 * (with the five best among them as the first "top"), and the queue.
 */
function plan() {
  const rows = chosenRows();
  const own = rows.filter((r) => isLocalHost(r.host));
  const ownId = own.find((r) => r.enabled)?.id ?? own[0]?.id ?? null;
  const publicRows = rows.filter((r) => !isLocalHost(r.host));
  const hist = historyOf(publicRows.map((r) => r.id), ownId);
  const all = publicRows
    .map((r) => ({ row: r, ...hist.get(r.id) }))
    .filter((t) => t.blocks >= SCREEN_BLOCKS && catalog.find(t.row.host, t.row.port));
  // Usable ones first: a pool that never sends work does not start on top.
  all.sort((a, b) => (usable(b) - usable(a)) || compareRank(a, b));
  // One per listed pool: a 1.0 database may hold it in two spellings (review).
  const done = new Set();
  const tested = [];
  for (const t of all) {
    const e = catalog.find(t.row.host, t.row.port);
    const k = `${e.host}:${e.port}`;
    if (done.has(k)) continue;
    done.add(k);
    tested.push(t);
  }
  const tops = tested.filter(usable).slice(0, TOP);
  const queue = catalog.all().filter((p) => !done.has(`${p.host}:${p.port}`));
  return { rows, own, ownId, publicRows, tested, tops, queue };
}

// One order for all: the paired gap to the own pool where there is one
// (those first), else how far behind the first job on average. The two are
// on different scales and are never compared with each other (review).
function compareRank(a, b) {
  const av = a.vsOwnMs != null;
  const bv = b.vsOwnMs != null;
  if (av && bv) return a.vsOwnMs - b.vsOwnMs;
  if (av !== bv) return av ? -1 : 1;
  return (a.scoreMs ?? Infinity) - (b.scoreMs ?? Infinity);
}

// Sent work for at least half the blocks it had.
const usable = (st) => st.blocks > 0 && st.misses * 2 < st.blocks;

// Blocks to go, as a time: what the probes still need and the queue at the
// blocks a pool has taken so far (20 until there is something to go by).
function estimateMs(queued, probeLeft, finished) {
  const avg = finished.length >= 5 ? finished.reduce((a, b) => a + b, 0) / finished.length : SCREEN_BLOCKS;
  const blocks = (queued * avg + probeLeft.reduce((a, b) => a + b, 0)) / PROBES;
  const longest = probeLeft.length ? Math.max(...probeLeft) : 0;
  return Math.round(Math.max(blocks, longest) * BLOCK_MS);
}

function preview() {
  const p = plan();
  return { total: catalog.size, alreadyTested: p.tested.length, hasOwn: p.ownId != null, estimateMs: estimateMs(p.queue.length, [], []) };
}

/** Starts a run. The owner's choice is replaced; every pool keeps its numbers. */
function start(now = Date.now(), random = Math.random) {
  return db.instance.transaction(() => {
    const p = plan();
    db.instance.prepare('DELETE FROM stratum_auto_pool').run();
    const ins = db.instance.prepare(`INSERT INTO stratum_auto_pool
      (host, port, pool_id, status, pos, joined_at, ended_at, blocks, misses, reports, score_ms, vs_own_ms)
      VALUES (@host, @port, @pool_id, @status, @pos, @joined_at, @ended_at, @blocks, @misses, @reports, @score_ms, @vs_own_ms)`);
    const topSet = new Set(p.tops);
    p.tested.forEach((t) => {
      const entry = catalog.find(t.row.host, t.row.port);
      const top = topSet.has(t);
      ins.run({
        host: entry.host, port: entry.port, pool_id: t.row.id, status: top ? 'top' : 'done', pos: 0,
        joined_at: top ? now : null, ended_at: top ? null : now,
        blocks: t.blocks, misses: t.misses, reports: t.reports, score_ms: t.scoreMs, vs_own_ms: t.vsOwnMs,
      });
    });
    queueOrder([...p.queue], random).forEach((entry, i) => {
      ins.run({
        host: entry.host, port: entry.port, pool_id: null, status: 'queued', pos: i + 1, joined_at: null, ended_at: null,
        blocks: null, misses: null, reports: null, score_ms: null, vs_own_ms: null,
      });
    });
    // Out of the race: every public pool that is not one of the five.
    const keep = new Set(p.tops.map((t) => t.row.id));
    const out = db.instance.prepare('UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE id = ?');
    for (const r of p.publicRows) if (!keep.has(r.id)) out.run(r.id);
    // The five and the local pools race all the way through, a paused one too.
    for (const id of [...keep, ...p.own.map((r) => r.id)]) db.instance.prepare('UPDATE stratum_pool SET enabled = 1 WHERE id = ?').run(id);
    db.instance.prepare(`UPDATE stratum_auto_pool SET was_top = 1 WHERE status = 'top'`).run();
    writeState({ state: 'running', startedAt: now, ownId: p.ownId, total: catalog.size });
    fill(now);
    return true;
  }).immediate();
}

/** Off: the pools racing now stay, as the owner's own choice again. */
function stop() {
  db.instance.prepare('DELETE FROM meta WHERE key = ?').run(META_KEY);
}

// Probe places filled from the queue, in its order.
function fill(now) {
  const probes = db.instance.prepare(`SELECT COUNT(*) AS n FROM stratum_auto_pool WHERE status = 'probe'`).get().n;
  if (probes >= PROBES) return 0;
  const next = db.instance.prepare(`SELECT host, port FROM stratum_auto_pool WHERE status = 'queued' ORDER BY pos LIMIT ?`).all(PROBES - probes);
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

/**
 * The blocks of the run: for each, every pool's time. A pool's chances are
 * the blocks after it joined (and a short grace) until it left.
 */
function runRaces(startedAt) {
  const races = db.instance.prepare('SELECT id, created_at AS at FROM stratum_race WHERE created_at >= ? ORDER BY created_at, id').all(startedAt);
  if (!races.length) return [];
  const rows = db.instance
    .prepare(`SELECT o.race_id AS race, o.pool_id AS pool, o.latency_ms AS ms FROM stratum_observation o
              JOIN stratum_race r ON r.id = o.race_id WHERE r.created_at >= ?`)
    .all(startedAt);
  const byRace = new Map(races.map((r) => [r.id, { at: r.at, ms: new Map() }]));
  for (const r of rows) byRace.get(r.race)?.ms.set(r.pool, r.ms);
  return [...byRace.values()];
}

function chancesOf(entry, races) {
  return races.filter((r) => r.at > entry.joined_at + GRACE_MS && (entry.ended_at == null || r.at <= entry.ended_at));
}

const timeIn = (race, poolId) => race.ms.get(poolId) ?? missMs();

// A block a pool had a row for: sent its job (the time) or not (a miss,
// counted as the whole window). A block with no row at all - the worker
// writes none for a pool that was reconnecting or not yet ready - counts as
// a miss for the sieve, so a pool that never connects goes, but stays out of
// the averages: one blip as 8 s would outweigh the 25 ms that decide (review).
function statsOf(entry, races, ownId) {
  const mine = chancesOf(entry, races);
  const lat = [];
  const vs = [];
  let absent = 0;
  for (const r of mine) {
    if (!r.ms.has(entry.pool_id)) {
      absent += 1;
      continue;
    }
    const ms = timeIn(r, entry.pool_id);
    lat.push(ms);
    if (ownId != null && ownId !== entry.pool_id) {
      const own = r.ms.get(ownId);
      if (own != null) vs.push(ms - own);
    }
  }
  const sum = summary(lat, vs);
  return { races: mine, ...sum, blocks: mine.length, misses: sum.misses + absent };
}

// A probe against one of the five, on the blocks both had: the mean of
// (probe - top) and on how many blocks.
function against(probe, top, races) {
  const theirs = new Set(chancesOf(top, races));
  const both = chancesOf(probe, races).filter((r) => theirs.has(r) && r.ms.has(probe.pool_id) && r.ms.has(top.pool_id));
  if (!both.length) return { diff: null, n: 0, behind: [] };
  const d = both.map((r) => timeIn(r, probe.pool_id) - timeIn(r, top.pool_id));
  return { diff: d.reduce((a, b) => a + b, 0) / d.length, n: d.length, behind: d };
}

/**
 * After a block: moves the run on. Returns true when the pools racing
 * changed, so the worker connects and drops at once.
 */
function step(now = Date.now()) {
  return db.instance.transaction(() => {
    const s = readState();
    if (s.state !== 'running') return false;
    const races = runRaces(s.startedAt);
    const entries = db.instance.prepare(`SELECT * FROM stratum_auto_pool WHERE status IN ('probe', 'top')`).all();
    let tops = entries.filter((e) => e.status === 'top');
    const probes = entries.filter((e) => e.status === 'probe');
    let changed = false;

    const save = db.instance.prepare(`UPDATE stratum_auto_pool SET status = @status, ended_at = @ended_at, early = @early,
      blocks = @blocks, misses = @misses, reports = @reports, score_ms = @score_ms, vs_own_ms = @vs_own_ms WHERE host = @host AND port = @port`);
    const leave = (e, early = 0) => {
      const st = statsOf({ ...e, ended_at: now }, races, s.ownId);
      save.run({ host: e.host, port: e.port, status: 'done', ended_at: now, early, blocks: st.blocks, misses: st.misses,
        reports: st.reports, score_ms: st.scoreMs, vs_own_ms: st.vsOwnMs });
      db.instance.prepare('UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE id = ?').run(e.pool_id);
      changed = true;
    };
    const weakest = () => {
      let worst = null;
      for (const t of tops) {
        const st = statsOf(t, races, s.ownId);
        if (!worst || compareRank(st, worst.st) > 0) worst = { t, st };
      }
      return worst && worst.t;
    };

    for (const p of probes) {
      const st = statsOf(p, races, s.ownId);
      const n = st.blocks;
      if (n < EARLY_BLOCKS) continue;
      const w = weakest();
      const cmp = w ? against(p, w, races) : { diff: null, n: 0, behind: [] };
      if (n < SCREEN_BLOCKS) {
        const silent = st.misses * 5 >= 3 * n;
        const slow = tops.length >= TOP && cmp.n >= EARLY_BLOCKS && cmp.behind.every((d) => d > EARLY_BEHIND_MS);
        if (silent || slow) leave(p, 1);
        continue;
      }
      const ok = usable(st);
      const promote = db.instance.prepare(`UPDATE stratum_auto_pool SET status = 'top', was_top = 1 WHERE host = ? AND port = ?`);
      if (tops.length < TOP) {
        if (ok) {
          promote.run(p.host, p.port);
          tops = [...tops, { ...p, status: 'top' }];
        } else leave(p);
        continue;
      }
      if (ok && cmp.diff != null && cmp.diff <= -PROMOTE_MS) {
        promote.run(p.host, p.port);
        tops = tops.filter((t) => t !== w).concat({ ...p, status: 'top' });
        leave(w);
        continue;
      }
      if (ok && n < MAX_BLOCKS && (cmp.diff == null || Math.abs(cmp.diff) < PROMOTE_MS)) continue;
      leave(p);
    }

    if (fill(now)) changed = true;
    const left = db.instance.prepare(`SELECT COUNT(*) AS n FROM stratum_auto_pool WHERE status IN ('probe', 'queued')`).get().n;
    if (!left) {
      for (const t of db.instance.prepare(`SELECT * FROM stratum_auto_pool WHERE status = 'top'`).all()) {
        const st = statsOf(t, races, s.ownId);
        if (st.blocks) {
          save.run({ host: t.host, port: t.port, status: 'top', ended_at: null, early: 0, blocks: st.blocks, misses: st.misses,
            reports: st.reports, score_ms: st.scoreMs, vs_own_ms: st.vsOwnMs });
        }
      }
      writeState({ ...s, state: 'done', finishedAt: now });
      changed = true;
    }
    return changed;
  }).immediate();
}

/** The run as the page shows it, read in one go (review: a step between reads). */
function status(now = Date.now()) {
  return db.instance.transaction(() => statusNow(now))();
}

function statusNow(now) {
  const s = readState();
  if (s.state === 'off') return { state: 'off', ...preview() };
  const races = runRaces(s.startedAt);
  const own = s.ownId != null ? db.instance.prepare('SELECT id, label FROM stratum_pool WHERE id = ?').get(s.ownId) : null;
  const rows = db.instance.prepare('SELECT * FROM stratum_auto_pool ORDER BY pos').all();
  const pools = [];
  const probeLeft = [];
  const finished = [];
  let queued = 0;
  for (const e of rows) {
    if (e.status === 'queued') {
      queued += 1;
      continue;
    }
    const live = e.status === 'probe' || (e.status === 'top' && s.state === 'running');
    const st = live ? statsOf(e, races, s.ownId) : null;
    const entry = catalog.find(e.host, e.port);
    const p = {
      id: e.status === 'done' ? null : e.pool_id,
      name: entry ? entry.name : e.host,
      country: entry ? entry.country : null,
      continent: entry ? continentOf(entry.country) : null,
      status: e.status,
      early: Boolean(e.early),
      blocks: st ? st.blocks : e.blocks,
      misses: st ? st.misses : e.misses,
      reports: st ? st.reports : e.reports,
      scoreMs: st ? st.scoreMs : e.score_ms,
      vsOwnMs: st && st.vsOwnMs != null ? st.vsOwnMs : e.vs_own_ms,
    };
    // A top from before the run keeps its earlier numbers until it has new ones.
    if (st && !st.blocks) Object.assign(p, { blocks: e.blocks, misses: e.misses, reports: e.reports, scoreMs: e.score_ms, vsOwnMs: e.vs_own_ms });
    if (e.status === 'probe') probeLeft.push(Math.max(0, SCREEN_BLOCKS - (p.blocks || 0)));
    // How long a trial took, for the estimate: not a top's time on top.
    if (e.status === 'done' && e.joined_at != null && e.ended_at !== e.joined_at && !e.was_top) finished.push(e.blocks || 0);
    pools.push(p);
  }
  const measured = pools.filter((p) => p.blocks && p.reports);
  // A local pool that has not sent a job in the run (paused, down) is no
  // yardstick: then it is as if there were none (review).
  const ownSeen = own && measured.some((p) => p.vsOwnMs != null) ? own : null;
  const faster = measured.filter((p) => p.vsOwnMs != null && p.vsOwnMs < -EVEN_MS).length;
  const even = measured.filter((p) => p.vsOwnMs != null && Math.abs(p.vsOwnMs) <= EVEN_MS).length;
  const slower = measured.filter((p) => p.vsOwnMs != null && p.vsOwnMs > EVEN_MS).length;
  const rank = measured.filter((p) => p.vsOwnMs != null && p.vsOwnMs < 0).length + 1;
  const best = [...measured].sort(compareRank);
  const byContinent = {};
  for (const p of best) if (p.continent && !p.early && !byContinent[p.continent]) byContinent[p.continent] = p.name;
  return {
    state: s.state,
    startedAt: s.startedAt,
    finishedAt: s.finishedAt || null,
    total: rows.length,
    tested: rows.length - queued - probeLeft.length,
    queued,
    remainingMs: s.state === 'running' ? estimateMs(queued, probeLeft, finished) : 0,
    own: ownSeen ? { id: ownSeen.id, label: ownSeen.label } : null,
    rank: ownSeen ? rank : null,
    of: measured.length + (ownSeen ? 1 : 0),
    faster,
    even,
    slower,
    silent: pools.filter((p) => p.status === 'done' && p.blocks && !p.reports).length,
    fastest: best.filter((p) => p.status === 'top').slice(0, TOP),
    byContinent,
    screenBlocks: SCREEN_BLOCKS,
    // For "Run again": how long the next run would take.
    ...(s.state === 'done' ? (({ estimateMs, hasOwn }) => ({ estimateMs, hasOwn }))(preview()) : { estimateMs: null }),
    pools,
  };
}

module.exports = {
  start, stop, step, status, locked, preview, isLocalHost, queueOrder, continentOf, readState,
  TOP, PROBES, SCREEN_BLOCKS, MAX_BLOCKS, EARLY_BLOCKS, GRACE_MS, BLOCK_MS, META_KEY,
};
