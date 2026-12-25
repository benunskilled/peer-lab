'use strict';

// A relay_observation rebuild that fails for a reason other than busy is
// noted, and the next starts within a day go on with the old table instead of
// copying it again in each of the four processes (review 17.12.2026).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const Database = require('better-sqlite3');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-rebuild-failed-'));
const file = path.join(tmpDir, 'old.db');
const DB_MODULE = path.join(__dirname, '../src/lib/db');
const env = { ...process.env, SQLITE_PATH: file, DATA_DIR: tmpDir, LOG_LEVEL: 'debug' };

const openInChild = () => execFileSync(process.execPath, ['-e', `require(${JSON.stringify(DB_MODULE)}).open().close();`],
  { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const hasRowid = (h) => !/WITHOUT ROWID/i.test(h.prepare(`SELECT sql FROM sqlite_schema WHERE name = 'relay_observation'`).get().sql);
const marker = (h) => h.prepare(`SELECT value FROM meta WHERE key = 'relay_obs_rebuild_failed_at'`).get();

test.before(() => {
  openInChild();
  const h = new Database(file);
  // The old shape, with a row whose peer is gone: the copy into the new
  // table checks foreign keys and fails.
  h.exec(`DROP TABLE relay_observation;
    CREATE TABLE relay_observation (
      race_id INTEGER NOT NULL REFERENCES relay_race(id),
      peer_id INTEGER NOT NULL REFERENCES peer(id),
      eligible INTEGER NOT NULL DEFAULT 1,
      first INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (race_id, peer_id));`);
  h.pragma('foreign_keys = OFF');
  const race = Number(h.prepare('INSERT INTO relay_race (block_hash, detected_at) VALUES (?, ?)').run('failed-1', Date.now()).lastInsertRowid);
  h.prepare('INSERT INTO relay_observation (race_id, peer_id, eligible, first) VALUES (?, 999999, 1, 0)').run(race);
  h.close();
});

test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('a failed rebuild is noted and not tried again on the next start', () => {
  openInChild();
  let h = new Database(file, { readonly: true });
  assert.ok(hasRowid(h), 'the old table stays');
  assert.ok(marker(h), 'the failure is noted');
  h.close();

  const out = openInChild();
  assert.doesNotMatch(out, /rebuilding relay_observation/);
  assert.match(out, /rebuild failed within the last day/);

  // A day later it is tried again.
  h = new Database(file);
  h.prepare(`UPDATE meta SET value = ? WHERE key = 'relay_obs_rebuild_failed_at'`).run(String(Date.now() - 25 * 60 * 60 * 1000));
  h.close();
  assert.match(openInChild(), /rebuilding relay_observation/);
});
