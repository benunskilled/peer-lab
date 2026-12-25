'use strict';

// How a pool app of this Umbrel hears of a new block, shown beside its
// "local" tag in the race table (R-1212-01, 12.12.2026).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-path-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

const db = require('../src/lib/db');
const queries = require('../src/lib/queries');
const { blockPath } = require('../src/lib/local-pools');
const { isLocalHost } = require('../src/lib/stratum-auto');

test.before(() => db.open());

test('each pool app of this Umbrel has its way of hearing of a block, other pools none', () => {
  const p = (host, port) => blockPath({ host, port }, isLocalHost, false);
  assert.equal(p('gobrrr-pool_ckpool_1', 3333), 'zmq');
  assert.equal(p('bassin_ckpool_1', 3333), 'zmq', 'Bassin without IPC in the Bitcoin Node app');
  assert.equal(blockPath({ host: 'bassin_ckpool_1', port: 3333 }, isLocalHost, true), 'ipc');
  assert.equal(p('public-pool_server_1', 2018), 'poll-0.5');
  assert.equal(p('datum_datum_1', 23334), 'poll-1');
  assert.equal(p('pogolo_pogolo_1', 5661), 'zmq');
  assert.equal(p('pool.example.com', 3333), null);
});

test('the race table carries it, with Bassin on IPC once the relay profiler noted the switch on', () => {
  const add = db.instance.prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, chosen, created_at) VALUES (?, ?, ?, 1, 0, 1, 0)`);
  add.run('Bassin', 'bassin_ckpool_1', 3333);
  add.run('Somebody', 'pool.example.com', 3333);
  const row = (label) => queries.stratumRanking('all').find((r) => r.label === label);
  assert.equal(row('Bassin').path, 'zmq');
  assert.equal(row('Somebody').path, null);
  db.instance.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('bitcoin_ipc', '1')`).run();
  assert.equal(row('Bassin').path, 'ipc');
});

// Bassin's own log before the switch (lib/bassin-log.js, 21.12.2026): the
// switch on and Bassin started before Core's socket was there took ZMQ.
test('Bassin: its log decides, the switch only when the log says nothing', () => {
  const b = (ipc, seen) => blockPath({ host: 'bassin_ckpool_1', port: 3333 }, isLocalHost, ipc, seen);
  assert.equal(b(true, 'zmq'), 'zmq-missed');
  assert.equal(b(false, 'zmq'), 'zmq');
  assert.equal(b(false, 'ipc'), 'ipc', 'this app read the switch before it was turned on');
  assert.equal(b(true, null), 'ipc');
  assert.equal(b(false, null), 'zmq');
  assert.equal(blockPath({ host: 'gobrrr-pool_ckpool_1', port: 3333 }, isLocalHost, true, 'ipc'), 'zmq', 'only Bassin');
});
