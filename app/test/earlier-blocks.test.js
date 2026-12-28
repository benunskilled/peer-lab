'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-earlier-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

const db = require('../src/lib/db');
const { earlierBlocks } = require('../src/lib/queries');

const T = 1_700_000_000_000;
test.before(() => db.open());
test.beforeEach(() => {
  for (const t of ['relay_observation', 'relay_race', 'peer_session', 'peer_relay_stats', 'peer']) db.instance.prepare(`DELETE FROM ${t}`).run();
});

let n = 0;
function block(at, cols = {}) {
  const all = { block_hash: `hash${n += 1}`, block_height: 900000 + n, detected_at: at, ...cols };
  const keys = Object.keys(all);
  return db.instance.prepare(`INSERT INTO relay_race (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...Object.values(all)).lastInsertRowid;
}
function brought(raceId, address, first = 1) {
  const peer = db.getOrCreatePeer(address);
  db.instance.prepare('INSERT INTO relay_observation (race_id, peer_id, eligible, first) VALUES (?, ?, 1, ?)').run(raceId, peer.id, first);
  return peer.id;
}
function session(peerId, type, startedAt, endedAt = null, network = 'ipv4') {
  db.instance.prepare(`INSERT INTO peer_session (peer_id, direction, connection_type, network, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(peerId, type === 'inbound' ? 'inbound' : 'outbound', type, network, startedAt, endedAt);
}

test('the blocks since a moment, newest first, each once', () => {
  block(T - 1);
  const a = block(T);
  const b = block(T + 1000, { pool_name: 'AntPool', recon: 'asked', recon_missing_bytes: 5000 });
  brought(b, '1.2.3.4:8333');
  brought(b, '1.2.3.5:8333', 0);
  const rows = earlierBlocks(T);
  assert.deepEqual(rows.map((r) => r.id), [b, a]);
  assert.equal(rows[0].pool, 'AntPool');
  assert.equal(rows[0].recon, 'asked');
  assert.equal(rows[0].missingBytes, 5000);
  assert.equal(rows[0].credited, true);
  assert.equal(rows[1].credited, false, 'nobody was credited for it');
  assert.equal(rows[1].group, null);
});

test('the group is the one the peer was in when it brought the block', () => {
  const id = block(T);
  const peer = brought(id, '1.2.3.4:8333');
  session(peer, 'outbound-full-relay', T - 5000, T - 3000);
  session(peer, 'manual', T - 2000, T + 2000);
  session(peer, 'inbound', T + 3000);
  assert.equal(earlierBlocks(T)[0].group, 'manual');
});

test('every kind of outbound connection is outbound', () => {
  for (const type of ['outbound-full-relay', 'block-relay-only']) {
    const id = block(T);
    session(brought(id, `${type === 'block-relay-only' ? '5.6.7.8' : '5.6.7.9'}:8333`), type, T - 10);
  }
  assert.deepEqual(earlierBlocks(T).map((r) => r.group), ['outbound', 'outbound']);
});

test('an inbound Tor peer is Tor, not the proxy address it came through', () => {
  const id = block(T);
  session(brought(id, '10.21.0.7:41234'), 'inbound', T - 10, null, 'onion');
  const [row] = earlierBlocks(T);
  assert.equal(row.network, 'onion');
  assert.equal(row.country, null);
});

test('no address leaves with the list', () => {
  const id = block(T);
  session(brought(id, '1.2.3.4:8333'), 'inbound', T - 10);
  assert.equal(JSON.stringify(earlierBlocks(T)).includes('1.2.3.4'), false);
});
