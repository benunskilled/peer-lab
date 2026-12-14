'use strict';

// Dev tooling, not part of the running app (scripts/ is left out of the
// Docker build). Opens a database the way every process does at start - so
// the one-off migrations run, the relay_observation rebuild among them - and
// prints how long that took and what it did to the file.
//
// Works on the file in place: run it on a COPY, never on a live database.
//
// Usage: node scripts/bench-migrate.js /path/to/copy-of-peerlab.db [--vacuum] [--cache-kib N]
//        --vacuum also runs a VACUUM afterwards, to show the size the file
//        reaches once the freed pages are handed back.
//        --cache-kib opens with that page cache, as a process does
//        (dashboard 8192, the other three 4096); better-sqlite3's default
//        (16 MB) without it.

const fs = require('fs');
const path = require('path');

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.error('usage: node scripts/bench-migrate.js <database file> [--vacuum] [--cache-kib N]');
  process.exit(2);
}
const vacuum = process.argv.includes('--vacuum');
const cacheAt = process.argv.indexOf('--cache-kib');
const cacheKiB = cacheAt > 0 ? Number(process.argv[cacheAt + 1]) : undefined;
process.env.SQLITE_PATH = path.resolve(file);
process.env.DATA_DIR = path.dirname(process.env.SQLITE_PATH);
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'info';

const Database = require('better-sqlite3');
const db = require('../src/lib/db');

const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

// File plus WAL, and what of it is free pages.
function sizes(handle) {
  const pageSize = handle.pragma('page_size', { simple: true });
  const free = handle.pragma('freelist_count', { simple: true }) * pageSize;
  const relay = handle.prepare(`SELECT name, SUM(pgsize) AS bytes FROM dbstat
     WHERE name = 'relay_observation' OR name LIKE 'idx_relay_obs_%' OR name = 'sqlite_autoindex_relay_observation_1'
     GROUP BY name ORDER BY name`).all();
  return { disk: db.sizeBytes(), free, relay };
}
function show(label, s) {
  console.log(`${label}: on disk ${mb(s.disk)} (file + WAL), of it free pages ${mb(s.free)}`);
  for (const r of s.relay) console.log(`  ${r.name.padEnd(38)} ${mb(r.bytes)}`);
}

const before = new Database(process.env.SQLITE_PATH);
const schemaBefore = before.prepare(`SELECT sql FROM sqlite_schema WHERE name = 'relay_observation'`).get();
const rows = before.prepare('SELECT COUNT(*) AS n FROM relay_observation').get().n;
const statsBefore = before.prepare('SELECT COUNT(*) AS n, SUM(eligible) AS e, SUM(first) AS f FROM peer_relay_stats').get();
// The open below has to see the file as it is on disk.
before.pragma('wal_checkpoint(TRUNCATE)');
show('before', sizes(before));
before.close();
console.log(`relay_observation: ${rows} rows, ${/WITHOUT\s+ROWID/i.test(schemaBefore.sql) ? 'already WITHOUT ROWID' : 'with rowid'}`);

const t = process.hrtime.bigint();
db.open({ cacheKiB });
const ms = Number(process.hrtime.bigint() - t) / 1e6;
console.log(`open() with migrations: ${(ms / 1000).toFixed(2)} s`);

const h = db.instance;
const statsAfter = h.prepare('SELECT COUNT(*) AS n, SUM(eligible) AS e, SUM(first) AS f FROM peer_relay_stats').get();
const rowsAfter = h.prepare('SELECT COUNT(*) AS n FROM relay_observation').get().n;
const fk = h.prepare('PRAGMA foreign_key_check(relay_observation)').all().length;
const integrity = h.pragma('quick_check', { simple: true });
show('after', sizes(h));
console.log(`rows ${rowsAfter === rows ? 'unchanged' : `CHANGED ${rows} -> ${rowsAfter}`}, peer_relay_stats ${JSON.stringify(statsAfter) === JSON.stringify(statsBefore) ? 'unchanged' : 'CHANGED'}, foreign key problems ${fk}, quick_check ${integrity}`);

if (vacuum) {
  const tv = process.hrtime.bigint();
  h.exec('VACUUM');
  h.pragma('wal_checkpoint(TRUNCATE)');
  console.log(`VACUUM: ${(Number(process.hrtime.bigint() - tv) / 1e9).toFixed(2)} s`);
  show('after VACUUM', sizes(h));
}
h.close();
