'use strict';

// relay_observation from before 14.12.2026 has a rowid; open() rebuilds it
// once as WITHOUT ROWID. Every row, every lifetime count, the indexes and the
// triggers come through, four processes opening at once do it once between
// them, and the prunes work on the new table.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const Database = require('better-sqlite3');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-rebuild-'));
const file = path.join(tmpDir, 'old.db');
process.env.SQLITE_PATH = file;
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

const DB_MODULE = path.join(__dirname, '../src/lib/db');
const DAY = 24 * 60 * 60 * 1000;
const childEnv = { ...process.env, SQLITE_PATH: file, DATA_DIR: tmpDir, LOG_LEVEL: 'error' };

// relay_observation, its indexes and triggers as every database before
// 14.12.2026 has them.
const OLD_RELAY_OBSERVATION = `
CREATE TABLE relay_observation (
  race_id INTEGER NOT NULL REFERENCES relay_race(id),
  peer_id INTEGER NOT NULL REFERENCES peer(id),
  eligible INTEGER NOT NULL DEFAULT 1,
  first INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (race_id, peer_id)
);
CREATE INDEX idx_relay_obs_peer_race ON relay_observation(peer_id, race_id, first);
CREATE INDEX idx_relay_obs_first ON relay_observation(race_id) WHERE first = 1;
CREATE TRIGGER trg_relay_observation_insert
AFTER INSERT ON relay_observation
BEGIN
  INSERT INTO peer_relay_stats (peer_id, eligible, first)
  VALUES (NEW.peer_id, 1, NEW.first)
  ON CONFLICT(peer_id) DO UPDATE SET
    eligible = peer_relay_stats.eligible + 1,
    first = peer_relay_stats.first + NEW.first;
END;
CREATE TRIGGER trg_relay_observation_delete
AFTER DELETE ON relay_observation
WHEN OLD.race_id >= COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'relay_kept_from_race'), 0)
BEGIN
  UPDATE peer_relay_stats
     SET eligible = eligible - 1, first = first - OLD.first
   WHERE peer_id = OLD.peer_id;
END;
CREATE TRIGGER trg_relay_observation_update
AFTER UPDATE OF first ON relay_observation
BEGIN
  UPDATE peer_relay_stats
     SET first = first - OLD.first + NEW.first
   WHERE peer_id = NEW.peer_id;
END;`;

function openInChild() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', `require(${JSON.stringify(DB_MODULE)}).open().close();`], {
      env: { ...childEnv, LOG_LEVEL: 'info' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => resolve([code, err, out]));
  });
}

const relaySql = (h) => h.prepare(`SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'relay_observation'`).get().sql;
const allRows = (h) => h.prepare('SELECT race_id, peer_id, eligible, first FROM relay_observation ORDER BY race_id, peer_id').all();
const allStats = (h) => h.prepare('SELECT peer_id, eligible, first FROM peer_relay_stats ORDER BY peer_id').all();
const objects = (h) => h.prepare(`SELECT type, name FROM sqlite_schema WHERE tbl_name = 'relay_observation' AND name NOT LIKE 'sqlite_%' ORDER BY type, name`).all()
  .map((r) => `${r.type} ${r.name}`);

let before;

test.before(() => {
  // A database as the app made it until now: the current schema from a first
  // open, with relay_observation put back the way it was.
  execFileSync(process.execPath, ['-e', `require(${JSON.stringify(DB_MODULE)}).open().close();`], { env: childEnv });
  const h = new Database(file);
  h.pragma('foreign_keys = ON');
  h.exec(`DROP TABLE relay_observation; ${OLD_RELAY_OBSERVATION}
    CREATE INDEX idx_peer_session_open ON peer_session(peer_id, ended_at);`);
  assert.doesNotMatch(relaySql(h), /WITHOUT ROWID/);
  const peer = h.prepare('INSERT INTO peer (address, first_seen_at) VALUES (?, ?)');
  const race = h.prepare('INSERT INTO relay_race (block_hash, detected_at) VALUES (?, ?)');
  const obs = h.prepare('INSERT INTO relay_observation (race_id, peer_id, eligible, first) VALUES (?, ?, 1, ?)');
  const session = h.prepare(`INSERT INTO peer_session (peer_id, direction, connection_type, started_at, ended_at)
    VALUES (?, 'inbound', 'inbound', ?, ?)`);
  h.transaction(() => {
    const now = Date.now();
    const peers = [];
    for (let i = 1; i <= 12; i += 1) {
      const id = Number(peer.run(`203.0.113.${i}:8333`, now - 200 * DAY).lastInsertRowid);
      peers.push(id);
      session.run(id, now - 200 * DAY, now - 150 * DAY);
    }
    // 40 blocks, 100 to 61 days old, then 20 from the last few days. Written
    // out of key order, as the relay profiler writes them: peers in reverse.
    const ages = [...Array.from({ length: 40 }, (_, i) => 100 - i), ...Array.from({ length: 20 }, (_, i) => 3 - i / 10)];
    ages.forEach((age, n) => {
      const raceId = Number(race.run(`rebuild-${n}`, now - age * DAY).lastInsertRowid);
      // Peer 12 is never in a block after the first ones, and never first.
      for (const p of [...peers].reverse()) {
        if (p === peers[11] && n >= 5) continue;
        obs.run(raceId, p, p === peers[n % 11] ? 1 : 0);
      }
    });
  })();
  before = { rows: allRows(h), stats: allStats(h), objects: objects(h) };
  h.close();
});

test('four processes opening an old database at once rebuild it once, every row and count intact', async () => {
  const results = await Promise.all([0, 1, 2, 3].map(openInChild));
  for (const [code, err] of results) assert.equal(code, 0, err);
  const rebuilt = results.filter(([, , out]) => /relay_observation rebuilt without rowid/.test(out)).length;
  assert.equal(rebuilt, 1, 'one of the four rebuilt it');

  const h = new Database(file);
  try {
    assert.match(relaySql(h), /\)\s*WITHOUT\s+ROWID$/i);
    assert.deepEqual(allRows(h), before.rows, 'every row as it was');
    assert.deepEqual(allStats(h), before.stats, 'the lifetime counts untouched by the copy');
    assert.deepEqual(objects(h), before.objects, 'the same indexes and triggers');
    assert.match(h.prepare(`SELECT sql FROM sqlite_schema WHERE name = 'trg_relay_observation_delete'`).get().sql, /relay_kept_from_race/);
    assert.equal(h.prepare(`SELECT COUNT(*) AS n FROM sqlite_schema WHERE name LIKE 'relay_observation_%'`).get().n, 0, 'no copy left behind');
    assert.equal(h.pragma('quick_check', { simple: true }), 'ok');
    assert.deepEqual(h.prepare('PRAGMA foreign_key_check(relay_observation)').all(), []);
    // Dropped on the same open (14.12.2026).
    assert.equal(h.prepare(`SELECT COUNT(*) AS n FROM sqlite_schema WHERE name = 'idx_peer_session_open'`).get().n, 0);
  } finally {
    h.close();
  }
});

test('a second open finds nothing to do', () => {
  const rootpage = () => {
    const h = new Database(file, { readonly: true });
    try {
      return h.prepare(`SELECT rootpage FROM sqlite_schema WHERE name = 'relay_observation'`).get().rootpage;
    } finally {
      h.close();
    }
  };
  const first = rootpage();
  const db = require(DB_MODULE);
  db.open();
  assert.equal(rootpage(), first, 'the table was not built again');
  assert.deepEqual(allRows(db.instance), before.rows);
  assert.deepEqual(allStats(db.instance), before.stats);
});

test('the triggers keep the counts on the rebuilt table', () => {
  const db = require(DB_MODULE);
  const h = db.instance;
  const [peer] = before.stats;
  const raceId = Number(h.prepare('INSERT INTO relay_race (block_hash, detected_at) VALUES (?, ?)').run('rebuild-new', Date.now()).lastInsertRowid);
  h.prepare('INSERT INTO relay_observation (race_id, peer_id, eligible, first) VALUES (?, ?, 1, 0)').run(raceId, peer.peer_id);
  const count = () => h.prepare('SELECT eligible, first FROM peer_relay_stats WHERE peer_id = ?').get(peer.peer_id);
  assert.deepEqual(count(), { eligible: peer.eligible + 1, first: peer.first });
  h.prepare('UPDATE relay_observation SET first = 1 WHERE race_id = ? AND peer_id = ?').run(raceId, peer.peer_id);
  assert.deepEqual(count(), { eligible: peer.eligible + 1, first: peer.first + 1 });
  h.prepare('DELETE FROM relay_observation WHERE race_id = ? AND peer_id = ?').run(raceId, peer.peer_id);
  assert.deepEqual(count(), { eligible: peer.eligible, first: peer.first });
});

test('the relay retention prunes the rebuilt table in steps, by key', () => {
  const db = require(DB_MODULE);
  const queries = require('../src/lib/queries');
  const maintenance = require('../src/lib/queries/maintenance');
  const h = db.instance;
  const old = h.prepare(`SELECT COUNT(*) AS n FROM relay_observation o JOIN relay_race r ON r.id = o.race_id
    WHERE r.detected_at < ? AND o.first = 0`).get(Date.now() - 90 * DAY).n;
  const stats = allStats(h);
  maintenance._setMaxRowsPerStep(7);
  try {
    assert.equal(queries.pruneOldRelayRows({ days: 90, keepBlocks: 0 }), old, 'every non-First row of a block past 90 days');
  } finally {
    maintenance._setMaxRowsPerStep(20000);
  }
  assert.ok(old > 7, 'more than one step');
  assert.deepEqual(allStats(h), stats, 'the lifetime counts stay');
  assert.equal(h.prepare(`SELECT COUNT(*) AS n FROM relay_observation o JOIN relay_race r ON r.id = o.race_id
    WHERE r.detected_at < ? AND o.first = 0`).get(Date.now() - 90 * DAY).n, 0);
});

test('a peer that never delivered first goes in steps, by key', () => {
  const db = require(DB_MODULE);
  const queries = require('../src/lib/queries');
  const maintenance = require('../src/lib/queries/maintenance');
  const h = db.instance;
  // Peer 12: its rows of the five oldest blocks went with the retention; give
  // it more than a step's worth of recent-enough-to-stay-but-old rows back.
  const p = h.prepare(`SELECT id FROM peer WHERE address = '203.0.113.12:8333'`).get().id;
  const races = h.prepare(`SELECT id FROM relay_race WHERE detected_at < ? AND detected_at > ? ORDER BY id`).all(Date.now() - 31 * DAY, Date.now() - 90 * DAY);
  for (const r of races) h.prepare('INSERT INTO relay_observation (race_id, peer_id, eligible, first) VALUES (?, ?, 1, 0)').run(r.id, p);
  assert.ok(races.length > 5);
  maintenance._setMaxRowsPerStep(5);
  try {
    assert.equal(queries.pruneNeverFirstPeers({ days: 30 }), 1);
  } finally {
    maintenance._setMaxRowsPerStep(20000);
  }
  assert.equal(h.prepare('SELECT COUNT(*) AS n FROM relay_observation WHERE peer_id = ?').get(p).n, 0);
  assert.equal(h.prepare('SELECT COUNT(*) AS n FROM peer WHERE id = ?').get(p).n, 0);
});

test.after(() => {
  try {
    require(DB_MODULE).instance?.close();
  } catch { /* already closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
