'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-txsupply-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

const db = require('../src/lib/db');
const txSupply = require('../src/lib/tx-supply');
const { upsertSessions } = require('../src/peer-profiler');

test.before(() => db.open());
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const T0 = 1_796_000_000; // unix seconds
const peer = (addr, conntime, lastTx, txBytes) => ({
  addr, id: 1, inbound: true, connection_type: 'inbound', conntime, subver: '/Satoshi:32.1.0/',
  last_transaction: lastTx, bytesrecv_per_msg: { tx: txBytes, inv: 610, getdata: 0 },
  bytessent_per_msg: { inv: 9000, getdata: txBytes ? 61 : 0 },
});
const row = (addr) => db.instance.prepare(
  `SELECT ps.tx_polls, ps.tx_new_polls, ps.last_tx_at, ps.rx_tx_bytes, ps.rx_inv_bytes, ps.rx_getdata_bytes,
          ps.tx_observed_s, ps.sent_inv_bytes, ps.sent_getdata_bytes
     FROM peer_session ps JOIN peer p ON p.id = ps.peer_id WHERE p.address = ?`).get(addr);

test('a session counts the polls in which its peer brought a new transaction (05.12.2026)', () => {
  txSupply.reset();
  const a = '203.0.113.10:8333';
  const b = '198.51.100.20:8333';
  const polls = [
    // first reading: baseline only
    [peer(a, T0, T0 + 5, 1000), peer(b, T0, 0, 0)],
    [peer(a, T0, T0 + 20, 3000), peer(b, T0, 0, 0)],
    [peer(a, T0, T0 + 20, 3000), peer(b, T0, 0, 0)],
    [peer(a, T0, T0 + 50, 4500), peer(b, T0, 0, 0)],
  ];
  polls.forEach((ps, i) => {
    const at = (T0 + 60 + i * 15) * 1000;
    upsertSessions(ps, at);
    txSupply.note(ps, at);
    // The same copy handed out twice is one poll, not two.
    txSupply.note(ps, at);
  });
  txSupply.flush();
  assert.deepEqual({ ...row(a) }, { tx_polls: 3, tx_new_polls: 2, last_tx_at: T0 + 50, rx_tx_bytes: 4500, rx_inv_bytes: 610, rx_getdata_bytes: 0, tx_observed_s: 45, sent_inv_bytes: 9000, sent_getdata_bytes: 61 });
  assert.deepEqual({ ...row(b) }, { tx_polls: 3, tx_new_polls: 0, last_tx_at: null, rx_tx_bytes: 0, rx_inv_bytes: 610, rx_getdata_bytes: 0, tx_observed_s: 45, sent_inv_bytes: 9000, sent_getdata_bytes: 0 });

  // Written as deltas: a second flush with nothing new adds nothing.
  txSupply.flush();
  assert.equal(row(a).tx_polls, 3);
  const at = (T0 + 200) * 1000;
  const next = [peer(a, T0, T0 + 190, 5000), peer(b, T0, 0, 0)];
  upsertSessions(next, at);
  txSupply.note(next, at);
  txSupply.flush();
  assert.equal(row(a).tx_polls, 4);
  assert.equal(row(a).tx_new_polls, 3);
  assert.equal(row(a).tx_observed_s, 45 + 95, 'a poll after a gap covers the gap');
});

test('a short session that only announced keeps its inv and getdata bytes (R-0712-06)', () => {
  txSupply.reset();
  const a = '203.0.113.30:8333';
  const p = { ...peer(a, T0 + 1000, 0, 0), id: 7, bytesrecv_per_msg: { inv: 200 }, bytessent_per_msg: { getdata: 60 } };
  const at = (T0 + 1010) * 1000;
  upsertSessions([p], at);
  txSupply.note([p], at);
  txSupply.flush();
  const r = row(a);
  assert.equal(r.rx_inv_bytes, 200);
  assert.equal(r.sent_getdata_bytes, 60);
  assert.equal(r.tx_polls, 0);
});

test('two connections to one address in the same second stay two sessions (R-0712-06)', () => {
  txSupply.reset();
  const a = '203.0.113.40:8333';
  const t = T0 + 2000;
  const one = { ...peer(a, t, 0, 7000), id: 11 };
  const two = { ...peer(a, t, 0, 0), id: 12 };
  upsertSessions([one], t * 1000 + 100);
  txSupply.note([one], t * 1000 + 100);
  upsertSessions([two], t * 1000 + 15100);
  txSupply.note([two], t * 1000 + 15100);
  txSupply.flush();
  const rows = db.instance.prepare(
    `SELECT ps.core_peer_id AS id, ps.rx_tx_bytes, ps.tx_polls FROM peer_session ps JOIN peer p ON p.id = ps.peer_id
      WHERE p.address = ? ORDER BY ps.core_peer_id`).all(a).map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ id: 11, rx_tx_bytes: 7000, tx_polls: 0 }, { id: 12, rx_tx_bytes: 0, tx_polls: 0 }]);
});
