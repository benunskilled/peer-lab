'use strict';

const test = require('node:test');
const { mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Point at a throwaway SQLite file and a small manual-peer cap before any
// app module is required, so config.js/db.js pick both up at module-load
// time - a cap of 2 keeps the promote/swap tests small instead of needing
// 8 seeded manual peers to exercise the "slots full" branch.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-peer-rotation-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';
process.env.MAX_MANUAL_PEERS = '2';
// One per region with two slots, so a "full region" fits in a small test.
process.env.MANUAL_PER_REGION = '1';

const config = require('../src/lib/config');
const db = require('../src/lib/db');
const rpc = require('../src/lib/rpc');
const manualPeer = require('../src/lib/manual-peer');
const queries = require('../src/lib/queries');
const peerRotation = require('../src/lib/peer-rotation');
const peerSync = require('../src/lib/peer-sync');
const network = require('../src/lib/network');
const { LOG_ENTRIES } = require('../src/lib/peer-rotation/log');

// Where each test address is, set per test with at(). The real table would
// tie these tests to a database that changes every week; an address with no
// entry is unknown, like an onion peer.
const PLACES = new Map();
// Core's "tried" table, as getrawaddrman returns it, and its bans.
let BOOK = {};
let NEWBOOK = {};
let BANNED = [];
// An address Core has only heard of ("new"), passed on `ago` seconds back.
function inNew(host, region, ago = 3600) {
  const address = `${host}:8333`;
  NEWBOOK[`${Object.keys(NEWBOOK).length}`] = { address: host, port: 8333, network: 'ipv4', services: 1033, time: Math.floor(Date.now() / 1000) - ago };
  if (region) at(address, region);
  return address;
}
function inBook(host, region, { port = 8333, network: net = 'ipv4', operator, country, ago = null } = {}) {
  const address = `${host}:${port}`;
  BOOK[`${Object.keys(BOOK).length}`] = { address: host, port, network: net, services: 1033, time: ago == null ? 0 : Math.floor(Date.now() / 1000) - ago };
  if (region) at(address, region, operator, country);
  return address;
}
function at(address, region, operator = `op-${address}`, country = { EU: 'DE', NA: 'US', AS: 'JP', OC: 'AU' }[region] || 'XX') {
  PLACES.set(address, { asn: 1, operator, country, region });
  return address;
}

test.before(() => {
  db.open();
});

test.beforeEach(() => {
  // Default: Core reports nothing live via RPC (peer-sync's
  // disconnectIfLiveNonManual then simply no-ops) and every mutating RPC
  // call succeeds - individual tests override/inspect these as needed.
  mock.method(rpc, 'getPeerInfo', async () => []);
  mock.method(rpc, 'addNode', async () => {});
  mock.method(rpc, 'disconnectNode', async () => {});
  mock.method(rpc, 'getNetworkInfo', async () => ({ networks: [{ name: 'ipv4', reachable: true, proxy: '' }, { name: 'ipv6', reachable: true, proxy: '' }] }));
  mock.method(rpc, 'getBlockchainInfo', async () => ({ blocks: TIP, headers: TIP, initialblockdownload: false }));
  mock.method(network, 'lookup', (address) => PLACES.get(address) || { asn: 0, operator: '', country: '', region: '' });
  // Core's address book is empty unless a test fills it.
  mock.method(rpc, 'call', async (method) => {
    if (method === 'getrawaddrman') return { new: NEWBOOK, tried: BOOK };
    if (method === 'listbanned') return BANNED;
    throw new Error(`no ${method} in tests`);
  });
});

test.afterEach(() => {
  mock.restoreAll();
  peerRotation._resetAwayForTest();
  // Full reset between tests except `meta` (pools_seeded and the switches) -
  // each test that cares about the rotation-enabled flag sets/resets it
  // itself via setEnabled().
  // Children before parents - db.js turns on `foreign_keys = ON`, and
  // peer_session/relay_observation/peer_relay_stats all reference peer(id).
  db.instance.exec(`
    DELETE FROM peer_session;
    DELETE FROM relay_observation;
    DELETE FROM peer_relay_stats;
    DELETE FROM relay_race;
    DELETE FROM trusted_peer;
    DELETE FROM rotation_log;
    DELETE FROM peer;
  `);
  racePool.length = 0;
  PLACES.clear();
  BOOK = {};
  NEWBOOK = {};
  BANNED = [];
  require('../src/lib/peer-rotation/addrbook').resetForTests();
  db.instance.exec(`DELETE FROM slot_fill_tried;
    DELETE FROM meta WHERE key IN ('slot_fill_trial', 'slot_fill_swap_rest_until', 'peer_rotation_enabled',
      'slot_fill_last_pass', 'slot_fill_core_down', 'slot_fill_core_down_last', 'slot_fill_gaps', 'slot_fill_last_try', 'slot_fill_away');`);
});

// Core's chain tip in these tests.
const TIP = 900000;

let addrCounter = 0;
function nextAddress() {
  addrCounter += 1;
  return `203.0.113.${addrCounter}:8333`;
}

const HOUR = 60 * 60 * 1000;

let raceCounter = 0;
// Every peer's observations land on the SAME races, growing the pool only when
// a peer needs more than it already holds.
//
// This used to give each peer a private run of races, which cannot happen: a
// race is one block, and every peer connected at that moment is eligible for
// it. The difference stayed invisible while nothing looked at *when* an
// observation happened - and became visible the moment the score gained a
// recent window, because with private races the newest window belonged
// entirely to whichever peer was seeded last, and everyone else read as having
// delivered nothing lately.
const racePool = [];
function seedEligibility(peerId, eligible, first) {
  const insertRace = db.instance.prepare('INSERT INTO relay_race (block_hash, detected_at) VALUES (?, ?)');
  const insertObs = db.instance.prepare('INSERT INTO relay_observation (race_id, peer_id, eligible, first) VALUES (?, ?, 1, ?)');
  while (racePool.length < eligible) {
    raceCounter += 1;
    racePool.push(insertRace.run(`rotation-race-${raceCounter}`, Date.now()).lastInsertRowid);
  }
  for (let i = 0; i < eligible; i++) {
    insertObs.run(racePool[i], peerId, i < first ? 1 : 0);
  }
}

// Builds a peer with an open (live) session and, optionally, lifetime
// relay-observation history and/or trusted-peer status - everything
// peerRanking() reads from. Returns the address so callers don't need to
// know the peer's internal row id.
function seedLivePeer({
  address = nextAddress(),
  direction = 'outbound',
  connectionType = 'outbound-full-relay',
  eligible = 0,
  first = 0,
  trusted = false,
  kept = false,
  // When this peer entered the manual set: long ago, or (justPromoted) just now.
  justPromoted = false,
  // Core picked it as one of its three high-bandwidth compact-block peers.
  hb = false,
} = {}) {
  const peer = db.getOrCreatePeer(address);
  db.instance
    .prepare('INSERT INTO peer_session (peer_id, direction, connection_type, started_at, ended_at, hb_to) VALUES (?, ?, ?, ?, NULL, ?)')
    .run(peer.id, direction, connectionType, Date.now() - 3600000, hb ? 1 : 0);
  seedEligibility(peer.id, eligible, first);
  if (trusted) {
    db.instance
      .prepare('INSERT INTO trusted_peer (address, label, kept, created_at) VALUES (?, ?, ?, ?)')
      .run(address, null, kept ? 1 : 0, justPromoted ? Date.now() + 1000 : Date.now() - 30 * 24 * HOUR);
  }
  return address;
}

// A trusted peer that is NOT currently connected: a trusted_peer row plus a
// closed session, which is exactly what Core retrying a manual peer that went
// dark looks like from here.
function seedOfflineTrustedPeer({
  address = nextAddress(),
  eligible = 0,
  first = 0,
  offlineHours = 1,
  kept = false,
  // Whether Core ever actually held a manual connection to it. False models
  // the address that answered a port probe but never stood up as an outbound
  // connection - the common fate of a peer that only ever dialled in.
  everManual = true,
} = {}) {
  const peer = db.getOrCreatePeer(address);
  const endedAt = Date.now() - offlineHours * HOUR;
  db.instance
    .prepare('INSERT INTO peer_session (peer_id, direction, connection_type, started_at, ended_at) VALUES (?, ?, ?, ?, ?)')
    .run(peer.id, everManual ? 'outbound' : 'inbound', everManual ? 'manual' : 'inbound', endedAt - HOUR, endedAt);
  seedEligibility(peer.id, eligible, first);
  db.instance
    .prepare('INSERT INTO trusted_peer (address, label, kept, created_at) VALUES (?, ?, ?, ?)')
    .run(address, null, kept ? 1 : 0, endedAt - HOUR);
  return address;
}

function ranking() {
  return queries.peerRanking();
}


test('an inbound peer is still measured and still ranked', async () => {
  // Excluding it from the loop must not quietly exclude it from the table -
  // seeing that a peer you did not choose is your best one is the whole
  // argument for adding it by hand.
  const inbound = seedLivePeer({ address: '198.51.100.9:61234', direction: 'inbound', connectionType: 'inbound', eligible: 500, first: 400 });
  const row = ranking().find((p) => p.address === inbound);
  assert.ok(row, 'it is in the ranking');
  assert.ok(row.firstPct > 50, `with its real rate, got ${row.firstPct}`);
});

test('setEnabled/isEnabled round-trip through the meta table', () => {
  assert.equal(peerRotation.isEnabled(), false);
  peerRotation.setEnabled(true);
  assert.equal(peerRotation.isEnabled(), true);
  peerRotation.setEnabled(false);
  assert.equal(peerRotation.isEnabled(), false);
});

// --- Offline manual peers: a grace period bought with performance -----------
//
test('the offline grace: an hour for a peer never first, a day for one that ever was', () => {
  const hours = (pct) => peerRotation.offlineGraceMs(pct) / HOUR;
  assert.equal(hours(null), 1);
  assert.equal(hours(0), 1);
  assert.equal(hours(0.1), 24, 'one block first is enough');
  assert.equal(hours(40), 24, 'and being first often buys no more');
});

test('a manual peer never first loses its slot once it is offline past its hour', async () => {
  const address = seedOfflineTrustedPeer({ eligible: 200, first: 0, offlineHours: 5 });

  const retired = await peerRotation.retireOfflineManualPeers(ranking());

  assert.equal(retired, 1);
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer WHERE address = ?').get(address).n, 0);
  const logRow = db.instance.prepare('SELECT * FROM rotation_log WHERE action = ?').get('retire');
  assert.equal(logRow.address, address);
});

// The pass that retires a peer goes on to fill the gap it left, and that
// peer's region is now the gap: without a mark it is the first candidate.
test('a peer retired for being offline is not the next candidate', async () => {
  const address = seedOfflineTrustedPeer({ eligible: 200, first: 0, offlineHours: 5 });

  await peerRotation.retireOfflineManualPeers(ranking());

  const row = db.instance.prepare('SELECT ok, reason FROM slot_fill_tried WHERE address = ?').get(address);
  assert.deepEqual({ ...row }, { ok: 0, reason: 'offline' }, 'held against like one Core could not reach');
});

test('Slot Fill switched off while a pass waits for Core: nothing more is retired', async () => {
  const address = seedOfflineTrustedPeer({ eligible: 200, first: 0, offlineHours: 5 });

  const retired = await peerRotation.retireOfflineManualPeers(ranking(), null, [], () => false);

  assert.equal(retired, 0);
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer WHERE address = ?').get(address).n, 1);
});

test('Slot Fill switched off while a pass waits for Core: the pass stops there', async () => {
  const address = seedOfflineTrustedPeer({ eligible: 200, first: 0, offlineHours: 5 });
  peerRotation.setEnabled(true);
  // The switch goes off while the pass waits for Core's answer.
  mock.method(rpc, 'getPeerInfo', async () => { peerRotation.setEnabled(false); return []; });
  const added = [];
  mock.method(rpc, 'addNode', async (a, c) => { added.push(`${c} ${a}`); });

  const result = await peerRotation.tick();

  assert.equal(result.enabled, false);
  assert.equal(result.retired, 0);
  assert.equal(result.started, 0);
  assert.deepEqual(added, [], 'no addnode, add or remove, after the switch went off');
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer WHERE address = ?').get(address).n, 1);
});

test('a manual peer that was ever first keeps its slot through an outage that retires one that never was', async () => {
  // One block first: a day of grace. Offline for 5 - the outage that just
  // cost the other peer its slot in the test above.
  const strong = seedOfflineTrustedPeer({ eligible: 200, first: 1, offlineHours: 5 });

  const retired = await peerRotation.retireOfflineManualPeers(ranking());

  assert.equal(retired, 0);
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer WHERE address = ?').get(strong).n, 1);
});

test('a live manual peer is never retired, however bad its record', async () => {
  seedLivePeer({ connectionType: 'manual', eligible: 500, first: 0, trusted: true });

  const retired = await peerRotation.retireOfflineManualPeers(ranking());

  assert.equal(retired, 0);
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer').get().n, 1);
});

test('a manual peer that has never connected at all is timed from when it was added', async () => {
  // No session row ever - so there is no offlineSinceMs to measure. It was
  // reachable when it was added (every add path probes first), so silence
  // since then means the same thing and must not grant infinite patience.
  const address = nextAddress();
  db.getOrCreatePeer(address);
  db.instance
    .prepare('INSERT INTO trusted_peer (address, label, created_at) VALUES (?, ?, ?)')
    .run(address, null, Date.now() - 5 * HOUR);

  const retired = await peerRotation.retireOfflineManualPeers(ranking());

  assert.equal(retired, 1);
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer WHERE address = ?').get(address).n, 0);
});

// --- REGRESSIONS: the rotation loop eating itself (v1.15.5) ------------------
//
// Every one of these reproduces a defect that shipped in v1.15.0-v1.15.4 and
// was found by review rather than by this suite. They are written as the
// scenario, not as the fix, so they stay meaningful if the implementation
// changes again.

test('REGRESSION: (re-)joining the manual set restarts the offline clock', () => {
  const now = Date.now();
  // Last seen five hours ago, but added to the manual set one minute ago.
  const peer = { live: false, offlineSinceMs: 5 * HOUR, trustedSince: now - 60_000 };
  const measured = peerRotation.offlineGraceMs(1); // 1% -> the 1h floor
  assert.ok(
    Math.min(peer.offlineSinceMs, now - peer.trustedSince) < measured,
    'a peer added a minute ago is one minute old, not five hours overdue',
  );
});

test('REGRESSION: a manual peer added seconds ago is not retired on the next tick', async () => {
  // The exact shape that caused it: a stale closed session, and a
  // trusted_peer row created just now.
  const address = nextAddress();
  const peer = db.getOrCreatePeer(address);
  const endedAt = Date.now() - 5 * HOUR;
  db.instance
    .prepare('INSERT INTO peer_session (peer_id, direction, connection_type, started_at, ended_at) VALUES (?, ?, ?, ?, ?)')
    .run(peer.id, 'outbound', 'manual', endedAt - HOUR, endedAt);
  seedEligibility(peer.id, 200, 2); // 1% -> one hour of grace
  db.instance.prepare('INSERT INTO trusted_peer (address, label, created_at) VALUES (?, ?, ?)').run(address, null, Date.now());

  const retired = await peerRotation.retireOfflineManualPeers(ranking());

  assert.equal(retired, 0, 'it has been manual for seconds, not five hours');
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer WHERE address = ?').get(address).n, 1);
});

test('the rotation log never holds more than it can show', async () => {
  // Nothing is kept that is not shown: the table is trimmed on every write to
  // exactly the number the dashboard offers behind "Show all", so there is no
  // retention window to reason about and no way for a misbehaving loop to
  // leave tens of thousands of rows behind before anyone notices.
  const limit = LOG_ENTRIES;

  for (let i = 0; i < limit + 15; i += 1) {
    peerRotation.logAction({ action: 'retire', address: `198.51.100.${i}:8333`, note: `entry ${i}` });
  }

  const stored = db.instance.prepare('SELECT COUNT(*) AS n FROM rotation_log').get().n;
  assert.equal(stored, limit, 'older entries go on the way in, not on a sweep');

  // And it is the NEWEST that survive - trimming the wrong end would quietly
  // freeze the log at whatever it held first.
  const notes = peerRotation.recentLog().map((e) => e.note);
  assert.equal(notes[0], `entry ${limit + 14}`, 'newest first');
  assert.ok(!notes.includes('entry 0'), 'the oldest is gone');
});

// A clock stepped back must not make the newest action the first to go: the
// log keeps the last ones written, whatever time they carry.
test('an action written after the clock stepped back stays in the log', (t) => {
  const real = Date.now();
  for (let i = 0; i < LOG_ENTRIES; i += 1) {
    peerRotation.logAction({ action: 'retire', address: `198.51.100.${i}:8333`, note: `before ${i}` });
  }
  t.mock.method(Date, 'now', () => real - 60 * 60 * 1000);
  peerRotation.logAction({ action: 'retire', address: '198.51.100.200:8333', note: 'after the step' });
  t.mock.restoreAll();
  const notes = peerRotation.recentLog().map((e) => e.note);
  assert.equal(notes[0], 'after the step', 'the action written last is shown first and kept');
});

// ---------------------------------------------------------------------------
// The keep star
//
// Its whole purpose is to hold a slot for a reason the app cannot measure: a
// friend's node, a second node of your own, a peer kept for how it is reached
// rather than for what it delivers. So the two ways the rotation can take a
// slot away - displacing it for a better peer, retiring it while it is offline
// - both have to leave it alone. With one exception, which the last test here
// pins down.
// ---------------------------------------------------------------------------

test('re-adding a peer never clears a star that is already set', async () => {
  // addTrustedPeer is called by the rotation too - adopting a peer Core
  // already knows - and those calls pass kept=false.
  // Taking the star off is the star's own control, not a side effect.
  const address = seedLivePeer({ address: '198.51.100.100:8333', trusted: true, kept: true });
  await peerSync.addTrustedPeer(address, null);

  assert.equal(ranking().find((p) => p.address === address)?.kept, true);

  peerSync.setKept(address, false);
  assert.equal(ranking().find((p) => p.address === address)?.kept, false, 'and the control itself works');
});

test('two adds at the same moment cannot take the manual set past its limit', async () => {
  // The count was read before the RPCs and the row written after them, so two
  // adds racing through the gap both saw a free slot. MAX_MANUAL_PEERS is 2.
  seedLivePeer({ connectionType: 'manual', trusted: true });
  const calls = [];
  rpc.addNode.mock.mockImplementation(async (addr, cmd) => {
    calls.push(`${cmd} ${addr}`);
    await new Promise((r) => setTimeout(r, 10));
  });

  const results = await Promise.all([
    peerSync.addTrustedPeer('198.51.100.201:8333'),
    peerSync.addTrustedPeer('198.51.100.202:8333'),
  ]);

  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer').get().n, 2);
  assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
  const refused = results.find((r) => !r.ok);
  assert.match(refused.error, /slots are taken/);
  // Core was told to add it before the loss was known, so it is told to drop
  // it again - otherwise Core holds an addnode this app does not know about.
  const loser = results[0].ok ? '198.51.100.202:8333' : '198.51.100.201:8333';
  assert.ok(calls.includes(`remove ${loser}`), calls.join(', '));
});

// Both found by an outside review. The peer being replaced was chosen before
// the RPCs and removed after them, so in between another swap could free the
// same slot (both then wrote their row) or the padlock could go on it.
test('typing in a peer when the slots are full never displaces a protected one', async () => {
  // MAX_MANUAL_PEERS is 2. Both slots hold protected peers: nothing may go.
  const a = seedLivePeer({ connectionType: 'manual', trusted: true, kept: true, eligible: 144, first: 1 });
  const b = seedLivePeer({ connectionType: 'manual', trusted: true, kept: true, eligible: 144, first: 2 });
  const result = await peerSync.addTrustedPeer('198.51.100.210:8333', 'typed', { evictToFit: true, kept: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /slots are locked - release one with its padlock first/);
  const rows = db.instance.prepare('SELECT address FROM trusted_peer ORDER BY address').all().map((r) => r.address);
  assert.deepEqual(rows, [a, b].sort());
});

test('typing in a peer displaces the weakest unprotected one, even when a protected one is weaker', async () => {
  const keptWeak = seedLivePeer({ connectionType: 'manual', trusted: true, kept: true, eligible: 144, first: 1 });
  const free = seedLivePeer({ connectionType: 'manual', trusted: true, eligible: 144, first: 40 });
  const result = await peerSync.addTrustedPeer('198.51.100.211:8333', 'typed', { evictToFit: true, kept: true });
  assert.equal(result.ok, true);
  assert.equal(result.evicted.address, free);
  const rows = db.instance.prepare('SELECT address FROM trusted_peer').all().map((r) => r.address);
  assert.ok(rows.includes(keptWeak) && !rows.includes(free));
});

// 11.12.2026: with Slot Fill busy, all eight slots had just been filled, and an
// address typed in was refused with no padlock anywhere (a new-slot grace held
// them; it is gone - only the padlock protects).
test('typing in a peer displaces one Slot Fill has just added', async () => {
  seedLivePeer({ connectionType: 'manual', trusted: true, kept: true, eligible: 144, first: 1 });
  const fresh = seedLivePeer({ connectionType: 'manual', trusted: true, eligible: 144, first: 40, justPromoted: true });
  const result = await peerSync.addTrustedPeer('198.51.100.214:8333', 'typed', { evictToFit: true, kept: true });
  assert.equal(result.ok, true);
  assert.equal(result.evicted.address, fresh);
});

test('a peer without any record can be displaced by hand', async () => {
  seedLivePeer({ connectionType: 'manual', trusted: true, kept: true, eligible: 144, first: 1 });
  seedLivePeer({ connectionType: 'manual', trusted: true });   // unprotected, no record
  const result = await peerSync.addTrustedPeer('198.51.100.212:8333', 'typed', { evictToFit: true, kept: true });
  assert.equal(result.ok, true);
});

test('a manual peer displaced by hand while offline is the one that goes', async () => {
  const offline = seedOfflineTrustedPeer({ eligible: 144, first: 2 });
  seedLivePeer({ connectionType: 'manual', trusted: true, kept: true, eligible: 144, first: 40 });
  const result = await peerSync.addTrustedPeer('198.51.100.213:8333', 'typed', { evictToFit: true, kept: true });
  assert.equal(result.ok, true);
  assert.equal(result.evicted.address, offline);
});

test('a Tor manual peer that stays offline is let go, not parked', async () => {
  const onion = seedOfflineTrustedPeer({
    address: 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz23.onion:8333', eligible: 0, offlineHours: 24 * 30,
  });
  assert.equal(await peerRotation.retireOfflineManualPeers(ranking()), 1);
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer WHERE address = ?').get(onion).n, 0);
});

// --- Manual slot fill: a candidate on trial, and Core decides ----------------
//
// The slot fill never dials anyone itself and never touches Core's own
// connections. It adds a candidate from Core's address book, lets the peer it replaces go, and waits for Core: a manual
// connection to a node that serves blocks on our tip within the trial, or the
// candidate goes and the peer it replaced comes back.

const fill = require('../src/lib/peer-rotation/fill');
const MIN = 60 * 1000;

// One of Core's own outbound connections: proof the network works from here.
let coreId = 500;
function coreOut(network = 'ipv4', extra = {}) {
  coreId += 1;
  const addr = network === 'onion' ? `${'c'.repeat(56)}${coreId}.onion:8333` : `192.0.2.${coreId % 250}:8333`;
  return { id: coreId, addr, network, connection_type: 'outbound-full-relay', services: '0000000000000409', synced_headers: TIP, ...extra };
}
// Core's manual connection to a candidate.
function manualSession(address, { services = '0000000000000409', synced = TIP, network = 'ipv4', ...extra } = {}) {
  return { id: 900, addr: address, network, connection_type: 'manual', services, synced_headers: synced, ...extra };
}
function setPeers(list) {
  rpc.getPeerInfo.mock.mockImplementation(async () => list);
  return list;
}
const isManual = (address) => Boolean(db.instance.prepare('SELECT 1 FROM trusted_peer WHERE address = ?').get(address));
const logRows = () => db.instance.prepare('SELECT * FROM rotation_log ORDER BY id').all();
// One pass of the slot fill as tick() runs it, without the retire and dedupe
// around it.
async function step(peers, now) {
  const chain = await rpc.getBlockchainInfo();
  const settled = await fill.settle(peers, chain, now);
  for (const address of settled.gone) peers = fill.withoutSession(peers, address);
  const started = await fill.start(ranking(), peers, chain, now);
  return { started: started.length, confirmed: settled.confirmed, reverted: settled.reverted };
}

test('slot fill: a free slot goes to an address-book peer from a missing region, and Core is asked, not probed', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.11', 'EU', { operator: 'Other' }); // Europe has its peer
  const asia = inBook('198.18.0.10', 'AS');
  const peers = setPeers([coreOut()]);
  const disconnects = [];
  rpc.disconnectNode.mock.mockImplementation(async (a) => { disconnects.push(a); });
  const probe = mock.method(manualPeer, 'probePort', async () => true);

  const result = await step(peers, Date.now());

  assert.equal(result.started, 1);
  assert.equal(fill.currentTrial().address, asia);
  assert.ok(isManual(asia));
  assert.equal(ranking().find((p) => p.address === asia).status, 'TESTING');
  assert.equal(probe.mock.callCount(), 0, 'nothing is dialled from this container');
  assert.deepEqual(disconnects, [], 'and nothing of Core\'s is touched');
  assert.equal(logRows().length, 0, 'nothing is logged until Core has connected');
});

test('slot fill: once Core holds a working connection the candidate keeps the slot', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);

  const result = await step(setPeers([coreOut(), manualSession(asia)]), t0 + 10 * MIN);

  assert.equal(result.confirmed, 1);
  assert.equal(fill.currentTrial(), null);
  assert.ok(isManual(asia));
  const [row] = logRows();
  assert.equal(row.action, 'promote');
  assert.equal(row.note, 'Asia had none', 'where it is shows under the address; the note says why');
});

test('slot fill: a missing region "tried" has nobody from is looked for in "new", fresh addresses only', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.20', 'EU');
  inNew('198.18.0.21', 'AF', 3 * 86400);
  const africa = inNew('198.18.0.22', 'AF');
  inNew('198.18.0.23', 'EU');

  await step(setPeers([coreOut()]), Date.now());

  assert.equal(fill.currentTrial().address, africa, 'the fresh one, not the one passed on three days ago, and before a region already held');
  assert.equal(fill.currentTrial().fromNew, true);
});

test('slot fill: with every slot in use it adds nobody, but counts what there is to pick from, per region', async () => {
  for (let i = 0; i < 8; i += 1) at(seedLivePeer({ eligible: 144, first: 10, trusted: true }), 'EU');
  inBook('198.18.0.20', 'EU');
  inBook('198.18.0.21', 'AS');
  inBook('198.18.0.22', 'AS');
  const peers = setPeers([coreOut()]);

  const result = await step(peers, Date.now());

  assert.equal(result.started, 0, 'nobody is added to a full set');
  const book = fill.lastBook();
  assert.equal(book.total, 3);
  assert.equal(book.regions.AS, 2);
  assert.equal(book.regions.EU, 1);
  assert.equal(book.regions.AF, 0, 'a continent nobody in the book sits in is named, with 0');
  assert.equal('TOR' in book.regions, false, 'Tor only where Core may use it');

  // A look that cannot read the book shows no count, not the old one.
  rpc.call.mock.mockImplementation(async () => { throw new Error('down'); });
  require('../src/lib/peer-rotation/addrbook').resetForTests();
  await step(peers, Date.now());
  assert.equal(fill.lastBook(), null);
});

test('slot fill: Core\'s own outbound peers count too - a region they crowd waits behind a thin one', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'AS');
  for (let i = 0; i < 3; i++) at(seedLivePeer({ eligible: 144 }), 'EU');
  inBook('198.18.0.50', 'EU');
  // Another country than the manual peer's in Asia: both are new countries.
  const asia = inBook('198.18.0.51', 'AS', { country: 'SG' });

  await step(setPeers([coreOut()]), Date.now());

  assert.equal(fill.currentTrial().address, asia, 'Asia has one connection, Europe three of Core\'s own');
});


test('slot fill: with clearnet, no second I2P connection - Core\'s own counts - and the note says how few', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  at(seedLivePeer({ eligible: 144 }), 'AS');
  seedLivePeer({ address: `${'k'.repeat(52)}.b32.i2p:0`, eligible: 144 });
  inBook(`${'j'.repeat(52)}.b32.i2p`, null, { port: 0, network: 'i2p' });
  const asia = inBook('198.18.0.80', 'AS');
  const peers = setPeers([coreOut(), coreOut('ipv4', { network: 'i2p' })]);
  rpc.getNetworkInfo.mock.mockImplementation(async () => ({ networks: ['ipv4', 'i2p'].map((name) => ({ name, reachable: true, proxy: '' })) }));

  await step(peers, Date.now());

  assert.equal(fill.currentTrial().address, asia, 'Asia and I2P have one connection each; I2P is full');
  assert.equal(fill.currentTrial().note, 'Japan, a new country');
});

test('slot fill: with clearnet and an I2P connection already, an I2P candidate alone is not taken', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  seedLivePeer({ address: `${'k'.repeat(52)}.b32.i2p:0`, eligible: 144 });
  inBook(`${'j'.repeat(52)}.b32.i2p`, null, { port: 0, network: 'i2p' });
  const peers = setPeers([coreOut(), coreOut('ipv4', { network: 'i2p' })]);
  rpc.getNetworkInfo.mock.mockImplementation(async () => ({ networks: ['ipv4', 'i2p'].map((name) => ({ name, reachable: true, proxy: '' })) }));

  const result = await step(peers, Date.now());

  assert.equal(result.started, 0);
  assert.equal(fill.currentTrial(), null);
});

test('slot fill: a node on Tor alone takes Tor peers for every slot', async () => {
  at(seedLivePeer({ address: `${'t'.repeat(56)}.onion:8333`, eligible: 144, first: 50, trusted: true }), null);
  const tor = inBook(`${'u'.repeat(56)}.onion`, null, { network: 'onion' });
  const peers = setPeers([coreOut('onion')]);
  rpc.getNetworkInfo.mock.mockImplementation(async () => ({ networks: [{ name: 'onion', reachable: true, proxy: '' }] }));

  await step(peers, Date.now());

  assert.equal(fill.currentTrial().address, tor);
});

test('slot fill: no provider Core\'s own outbound peers already use', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  at(seedLivePeer({ eligible: 144 }), 'NA', 'op-shared');
  inBook('198.18.0.60', 'OC', { operator: 'op-shared' });
  const other = inBook('198.18.0.61', 'OC');

  await step(setPeers([coreOut()]), Date.now());

  assert.equal(fill.currentTrial().address, other);
});

test('slot fill: a region whose tried candidates all share a provider in use still looks in "new"', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU', 'op-busy');
  inBook('198.18.0.70', 'AF', { operator: 'op-busy' });
  const africa = inNew('198.18.0.71', 'AF');

  await step(setPeers([coreOut()]), Date.now());

  assert.equal(fill.currentTrial().address, africa);
});

test('slot fill: a region "tried" can fill does not look in "new"', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.30', 'AS');
  inNew('198.18.0.31', 'AS');

  await step(setPeers([coreOut()]), Date.now());

  assert.equal(fill.currentTrial().address, asia);
});

test('slot fill: an address from "new" Core cannot reach is given up at the next pass', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const africa = inNew('198.18.0.40', 'AF');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);

  const result = await step(setPeers([coreOut()]), t0 + 10 * MIN);

  assert.equal(result.reverted, 1, 'out after one pass, not after a quarter of an hour');
  assert.ok(!isManual(africa));
});

test('slot fill: while Core has not connected yet, nothing else moves', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.10', 'AS');
  inBook('198.18.0.12', 'OC');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);

  const result = await step(setPeers([coreOut()]), t0 + MIN);

  assert.deepEqual(result, { started: 0, confirmed: 0, reverted: 0 });
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer').get().n, 2, 'no more candidates than free slots');
});

test('slot fill: a candidate Core cannot connect to goes again, and is not tried again for a week', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);

  const sent = [];
  rpc.addNode.mock.mockImplementation(async (a, c) => { sent.push(`${c} ${a}`); });
  const result = await step(setPeers([coreOut()]), t0 + 16 * MIN);

  assert.equal(result.reverted, 1);
  assert.ok(!isManual(asia));
  assert.ok(sent.includes(`remove ${asia}`), `Core is told to drop it too: ${sent.join(', ')}`);
  assert.deepEqual(logRows(), [], 'a candidate that did not work is not news');
  assert.equal((await step(setPeers([coreOut()]), t0 + 17 * MIN)).started, 0, 'the only candidate failed');
});

test('slot fill: a candidate that goes again is remembered with the reason, for the top row of the page', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  assert.equal(fill.lastTry(), null, 'nothing has gone yet');

  await step(setPeers([coreOut()]), t0 + 16 * MIN);

  const last = fill.lastTry();
  assert.equal(last.reason, 'no_connection');
  assert.equal(last.at, t0 + 16 * MIN);
  assert.equal(last.region, 'Asia');
  assert.ok(!JSON.stringify(last).includes(asia.split(':')[0]), 'where it was, not its address');
  assert.deepEqual(logRows(), [], 'and still no log entry');
});

test('slot fill: a candidate that keeps its slot clears the one before from the top row', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const two = [inBook('198.18.0.10', 'AS'), inBook('198.18.0.12', 'AF')];
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  const first = fill.currentTrial().address;
  // The pass that lets the first one go puts the other on trial.
  await step(setPeers([coreOut()]), t0 + 16 * MIN);
  assert.ok(fill.lastTry());
  const second = fill.currentTrial().address;
  assert.deepEqual([first, second].sort(), [...two].sort());

  await step(setPeers([coreOut(), manualSession(second)]), t0 + 20 * MIN);

  assert.equal(fill.lastTry(), null);
});

test('slot fill: blocks found during the trial do not fail a candidate that had the tip when it connected', async () => {
  // Core only moves synced_headers when that peer announces a block first, so
  // a good peer can sit a few blocks behind the tip a quarter of an hour on.
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  rpc.getBlockchainInfo.mock.mockImplementation(async () => ({ blocks: TIP + 4, headers: TIP + 4, initialblockdownload: false }));

  const result = await step(setPeers([coreOut(), manualSession(asia, { synced: TIP })]), t0 + 14 * MIN);

  assert.equal(result.confirmed, 1);
});

test('slot fill: a connection that serves no blocks, or is not on our tip, does not count', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  assert.equal((await step(setPeers([coreOut(), manualSession(asia, { synced: TIP - 50 })]), t0 + 2 * MIN)).confirmed, 0);

  const sent = [];
  rpc.addNode.mock.mockImplementation(async (a, c) => { sent.push(`${c} ${a}`); });
  await step(setPeers([coreOut(), manualSession(asia, { services: '0000000000000000' })]), t0 + 16 * MIN);

  assert.ok(!isManual(asia));
  assert.ok(sent.includes(`remove ${asia}`), `Core is told to drop it too: ${sent.join(', ')}`);
  assert.equal(db.instance.prepare('SELECT ok FROM slot_fill_tried WHERE address = ?').get(asia).ok, 0, 'held against it for a week');
});

test('slot fill: a peer removed by hand is not the next candidate, whatever spelling it was stored with', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.60', 'AS');
  const oceania = inBook('198.18.0.61', 'OC');
  // Stored without its port, as an adopted addnode can be.
  peerRotation.freedByHand('198.18.0.60');

  await step(setPeers([coreOut()]), Date.now());

  assert.equal(fill.currentTrial().address, oceania, 'Asia is thinner, but its one candidate was just removed');
});

test('slot fill: one operator, one slot', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU', 'Hetzner Online GmbH');
  inBook('198.18.0.10', 'AS', { operator: 'Hetzner Online GmbH' });
  assert.equal((await step(setPeers([coreOut()]), Date.now())).started, 0, 'not even into a free slot');
});

test('slot fill: an address Core is already connected to is never a candidate', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const disconnects = [];
  rpc.disconnectNode.mock.mockImplementation(async (a) => { disconnects.push(a); });
  const peers = setPeers([coreOut(), { id: 7, addr: '198.18.0.10:51234', network: 'ipv4', connection_type: 'inbound' }]);

  assert.equal((await step(peers, Date.now())).started, 0);
  assert.ok(!isManual(asia));
  assert.deepEqual(disconnects, []);
});

test('slot fill: only networks Core may use and is connected on right now', async () => {
  mock.method(rpc, 'getNetworkInfo', async () => ({
    networks: ['ipv4', 'ipv6', 'onion', 'i2p'].map((name) => ({ name, reachable: true, proxy: name === 'onion' ? '127.0.0.1:9050' : '' })),
  }));
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('2001:db8::10', 'AS', { network: 'ipv6' }); // allowed by onlynet, but no IPv6 route
  const tor = inBook(`${'d'.repeat(56)}.onion`, null, { network: 'onion' });

  assert.equal((await step(setPeers([coreOut('ipv4')]), Date.now())).started, 0, 'no IPv6 or Tor connection of Core\'s own');

  require('../src/lib/peer-rotation/addrbook').resetForTests();
  const result = await step(setPeers([coreOut('ipv4'), coreOut('onion')]), Date.now());
  assert.equal(result.started, 1);
  assert.equal(fill.currentTrial().address, tor);
});

test('slot fill: Tor and I2P are offered wherever Core may use them, and a pick goes there; the usual pick does not', async () => {
  const { setPickedRegions } = require('../src/lib/peer-rotation/picks');
  mock.method(rpc, 'getNetworkInfo', async () => ({
    networks: ['ipv4', 'ipv6', 'onion', 'i2p'].map((name) => ({ name, reachable: true, proxy: name === 'onion' ? '127.0.0.1:9050' : '' })),
  }));
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('2001:db8::10', 'AS', { network: 'ipv6' });
  const tor = inBook(`${'d'.repeat(56)}.onion`, null, { network: 'onion' });
  // Tor inbound only, no outbound there: chance, not a broken network.
  const peers = () => setPeers([coreOut('ipv4'), { id: 9, addr: `${'e'.repeat(56)}.onion:8333`, network: 'onion', connection_type: 'inbound' }]);

  assert.equal((await step(peers(), Date.now())).started, 0, 'unpicked: not where Core is not connected out');
  assert.equal(fill.lastLook().why, 'none_fit');
  const book = fill.lastBook();
  assert.equal(book.regions.TOR, 1, 'Tor has its button, with what there is');
  assert.equal(book.regions.I2P, 0, 'I2P too, Core may use it');
  assert.equal(book.regions.AS, 0, 'IPv6 stays out: it may have no route at all');

  try {
    setPickedRegions(['TOR']);
    require('../src/lib/peer-rotation/addrbook').resetForTests();
    const result = await step(peers(), Date.now());
    assert.equal(result.started, 1, 'picked: the reader decides');
    assert.equal(fill.currentTrial().address, tor);
  } finally {
    setPickedRegions([]);
  }

  // No outbound connection at all: the page says so, not "nothing found".
  require('../src/lib/peer-rotation/addrbook').resetForTests();
  await step(setPeers([{ id: 9, addr: `${'e'.repeat(56)}.onion:8333`, network: 'onion', connection_type: 'inbound' }]), Date.now());
  assert.equal(fill.lastLook().why, 'no_network');
});

test('slot fill: nothing Core has banned', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.10', 'AS');
  BANNED = [{ address: '198.18.0.0/24' }];
  assert.equal((await step(setPeers([coreOut()]), Date.now())).started, 0);
});

test('slot fill: without getrawaddrman it waits, and does not fall back to the mixed table', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asked = [];
  rpc.call.mock.mockImplementation(async (method) => {
    asked.push(method);
    if (method === 'listbanned') return [];
    throw new Error('Method not found');
  });
  assert.equal((await step(setPeers([coreOut()]), Date.now())).started, 0);
  assert.ok(!asked.includes('getnodeaddresses'));
});

test('slot fill: a node still catching up starts nothing', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.10', 'AS');
  rpc.getBlockchainInfo.mock.mockImplementation(async () => ({ blocks: 10, headers: TIP, initialblockdownload: true }));
  assert.equal((await step(setPeers([coreOut()]), Date.now())).started, 0);
});

test('slot fill: padlocked by hand during the trial, the person\'s choice stands', async () => {
  at(seedLivePeer({ eligible: 144, first: 90, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  peerSync.setKept(asia, true);

  await step(setPeers([coreOut()]), t0 + 16 * MIN);

  assert.equal(fill.currentTrial(), null);
  assert.ok(isManual(asia), 'padlocked: it stays');
  assert.equal(logRows().length, 0);
});

test('slot fill: a free slot no gap can fill still goes to someone', async () => {
  // A node with Europe covered and only European candidates: the slot does
  // not stay empty for want of a perfect one.
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const eu = inBook('198.18.0.10', 'EU', { operator: 'Another' });
  assert.equal((await step(setPeers([coreOut()]), Date.now())).started, 1);
  assert.equal(fill.currentTrial().address, eu);
});

test('slot fill: what it adds carries no padlock; what a person types in does', async () => {
  await peerSync.addTrustedPeer('198.51.100.98:8333', null, { kept: true });
  const asia = inBook('198.18.0.10', 'AS');
  at('198.51.100.98:8333', 'EU');
  await step(setPeers([coreOut()]), Date.now());
  const byAddress = Object.fromEntries(ranking().map((p) => [p.address, p]));
  assert.equal(byAddress['198.51.100.98:8333']?.kept, true);
  assert.equal(byAddress[asia]?.kept, false);
});

test('REGRESSION: a manual peer always has a peer row, so the slot fill can see it', async () => {
  const address = nextAddress();
  await peerSync.addTrustedPeer(address, 'test');
  assert.ok(db.instance.prepare('SELECT 1 FROM peer WHERE address = ?').get(address));
  assert.ok(ranking().some((p) => p.address === address));
});

// --- The pass as a whole ------------------------------------------------------

test('tick is a complete no-op when the toggle is off', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.10', 'AS');
  setPeers([coreOut()]);
  const result = await peerRotation.tick();
  assert.deepEqual(result, { enabled: false, retired: 0, started: 0, confirmed: 0, reverted: 0 });
  assert.equal(fill.currentTrial(), null);
});

test('tick runs the slot fill once the toggle is on', async () => {
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.10', 'AS');
  setPeers([coreOut()]);
  const result = await peerRotation.tick();
  assert.equal(result.enabled, true);
  assert.equal(result.started, 1);
});

test('tick does nothing at all while Core does not answer', async () => {
  peerRotation.setEnabled(true);
  seedOfflineTrustedPeer({ offlineHours: 500, eligible: 500, first: 1 });
  rpc.getPeerInfo.mock.mockImplementation(async () => { throw new Error('connect ECONNREFUSED'); });
  const result = await peerRotation.tick();
  assert.equal(result.retired, 0, 'Core being down is no evidence about any peer');
});

test('a kept peer that has really been connected keeps its slot when it goes offline', async () => {
  peerRotation.setEnabled(true);
  const address = seedOfflineTrustedPeer({ address: '198.51.100.96:8333', offlineHours: 500, eligible: 500, first: 5, kept: true });
  await peerRotation.tick();
  assert.ok(ranking().find((p) => p.address === address)?.trusted, 'still manual');
});

test('a kept peer Core never managed to connect loses its slot like any other', async () => {
  // An address that never stood up as an outbound connection is not a peer
  // anyone is keeping; protecting it would let one bad address hold one of
  // eight slots forever.
  peerRotation.setEnabled(true);
  const address = seedOfflineTrustedPeer({
    address: '198.51.100.97:8333', offlineHours: 500, eligible: 500, first: 5, kept: true, everManual: false,
  });
  setPeers([coreOut()]);
  await peerRotation.tick();
  assert.ok(!ranking().find((p) => p.address === address)?.trusted, 'the slot is freed');
});

test('after a reset, a protected manual peer that is offline keeps its slot', async () => {
  peerRotation.setEnabled(true);
  const address = seedOfflineTrustedPeer({ offlineHours: 500, eligible: 500, first: 25, kept: true });
  db.resetPeerData();
  await peerRotation.tick();
  assert.ok(ranking().find((p) => p.address === address)?.trusted, 'still manual');
});

test('after a reset, an offline manual peer gets a fresh offline grace instead of losing its slot at once', async () => {
  peerRotation.setEnabled(true);
  const address = seedOfflineTrustedPeer({ offlineHours: 500, eligible: 500, first: 25 });
  db.resetPeerData();
  await peerRotation.tick();
  assert.ok(ranking().find((p) => p.address === address)?.trusted, 'not retired on the first tick after the reset');
});

test('slot fill: switched off during a trial, nothing is left half done', async () => {
  at(seedLivePeer({ eligible: 144, first: 90, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  await step(setPeers([coreOut()]), Date.now());

  peerRotation.setEnabled(false);
  await peerRotation.settleOnSwitchOff();

  assert.equal(fill.currentTrial(), null);
  assert.ok(!isManual(asia), 'Core had not connected: taken out again');
  assert.deepEqual(logRows(), []);
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM slot_fill_tried').get().n, 0, 'and the candidate is not held against');
});

test('slot fill: a trial that outlived a long pause is undone, not retired', async () => {
  // Core down, or the app stopped, for longer than the shortest offline
  // grace: the candidate reads as an hour offline. Retiring it first lost the
  // peer it had replaced for good.
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 90, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  setPeers([coreOut()]);
  await peerRotation.tick();
  assert.equal(fill.currentTrial().address, asia);
  // Two hours later, as far as the trial knows.
  const trial = fill.currentTrial();
  db.instance.prepare("UPDATE meta SET value = ? WHERE key = 'slot_fill_trial'").run(JSON.stringify({ ...trial, startedAt: trial.startedAt - 2 * HOUR }));
  db.instance.prepare('UPDATE trusted_peer SET created_at = ? WHERE address = ?').run(Date.now() - 2 * HOUR, asia);

  const result = await peerRotation.tick();

  assert.equal(result.reverted, 1);
  assert.equal(result.retired, 0);
  assert.ok(!isManual(asia));
});

test('slot fill: never this node\'s own address', async () => {
  mock.method(rpc, 'getNetworkInfo', async () => ({
    networks: [{ name: 'ipv4', reachable: true, proxy: '' }],
    localaddresses: [{ address: '198.18.0.10', port: 8333, score: 4 }],
  }));
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.10', 'AS');
  assert.equal((await step(setPeers([coreOut()]), Date.now())).started, 0);
});

test('a peer-data reset forgets which candidates failed', () => {
  db.instance.prepare('INSERT INTO slot_fill_tried (address, tried_at, ok) VALUES (?, ?, 0)').run('198.18.0.99:8333', Date.now());
  db.resetPeerData();
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM slot_fill_tried').get().n, 0);
});

test('REGRESSION: two sessions started in the same second - the live one is what the row shows', () => {
  // Core opened two connections to a manual peer in one second: one that
  // never finished its handshake (no client, no services) and the one that
  // did. The tie picked the failed one, and a working peer read "offers no
  // services" for hours.
  const address = nextAddress();
  const peer = db.getOrCreatePeer(address);
  const at0 = Date.now() - HOUR;
  const insert = db.instance.prepare(
    'INSERT INTO peer_session (peer_id, direction, connection_type, started_at, ended_at, subver, services) VALUES (?, ?, ?, ?, ?, ?, ?)');
  // In the order Core reported them: the failed one first.
  insert.run(peer.id, 'outbound', 'manual', at0, at0 + 1000, null, '');
  insert.run(peer.id, 'outbound', 'manual', at0, null, '/Satoshi:0.18.0/', 'NETWORK,WITNESS');
  db.instance.prepare('INSERT INTO trusted_peer (address, label, kept, created_at) VALUES (?, NULL, 0, ?)').run(address, at0);
  const row = ranking().find((p) => p.address === address);
  assert.equal(row.client, '/Satoshi:0.18.0/');
  assert.equal(row.offersNothing, false);
});

test('slot fill: switched off while a pass is adding, the candidate is taken out, not left unjudged', async () => {
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  setPeers([coreOut()]);
  // The switch goes off in the dashboard while this pass is inside its add.
  rpc.addNode.mock.mockImplementation(async (addr, cmd) => {
    if (cmd === 'add' && addr === asia) {
      peerRotation.setEnabled(false);
      await peerRotation.settleOnSwitchOff(); // sees the trial, but no row yet
    }
  });
  const result = await peerRotation.tick();
  assert.equal(result.started, 0);
  assert.ok(!isManual(asia));
  assert.equal(fill.currentTrial(), null);
});

test('slot fill: the sync never adopts the candidate between its addnode and its row', async () => {
  const asia = '198.18.0.10:8333';
  db.instance.prepare("INSERT INTO meta (key, value) VALUES ('slot_fill_trial', ?)").run(JSON.stringify({ address: asia, startedAt: Date.now() }));
  mock.method(rpc, 'getAddedNodeInfo', async () => [{ addednode: asia }]);
  await peerSync.adoptExternalManualPeers();
  assert.ok(!isManual(asia), 'not taken in as somebody else\'s addnode, padlocked');
});

test('slot fill: a trial whose candidate never got its row is cleared, and Core told to drop it', async () => {
  const asia = '198.18.0.10:8333';
  const t0 = Date.now() - 5 * MIN;
  db.instance.prepare("INSERT INTO meta (key, value) VALUES ('slot_fill_trial', ?)").run(JSON.stringify({ address: asia, startedAt: t0 }));
  const calls = [];
  rpc.addNode.mock.mockImplementation(async (addr, cmd) => { calls.push(`${cmd} ${addr}`); });
  assert.equal((await fill.settle([], { headers: TIP }, Date.now())).left, 1);
  assert.equal(fill.currentTrial(), null);
  assert.deepEqual(calls, [`remove ${asia}`]);
});

test('REGRESSION: a cleared trial whose remove Core did not take is removed again, never adopted', async () => {
  // Core timed out on the remove: the trial is gone, Core still lists the
  // candidate, and the next sync used to take it in as somebody else's
  // addnode - padlocked, for good.
  const asia = '198.18.0.10:8333';
  db.instance.prepare("INSERT INTO meta (key, value) VALUES ('slot_fill_trial', ?)").run(JSON.stringify({ address: asia, startedAt: Date.now() - 5 * MIN }));
  const calls = [];
  rpc.addNode.mock.mockImplementation(async (addr, cmd) => {
    calls.push(`${cmd} ${addr}`);
    if (calls.length === 1) throw new Error('timeout');
  });
  assert.equal((await fill.settle([], { headers: TIP }, Date.now())).left, 1);
  assert.equal(fill.currentTrial(), null);
  mock.method(rpc, 'getAddedNodeInfo', async () => [{ addednode: asia }]);
  await peerSync.adoptExternalManualPeers();
  assert.ok(!isManual(asia), 'not adopted');
  assert.deepEqual(calls, [`remove ${asia}`, `remove ${asia}`], 'the sync told Core again');
});

test('a peer whose last connection never finished its handshake is not "offers nothing"', () => {
  const at0 = Date.now() - 3 * HOUR;
  const insert = db.instance.prepare(`INSERT INTO peer_session
    (peer_id, direction, connection_type, started_at, ended_at, subver, services, min_ping_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const seed = (sessions) => {
    const address = nextAddress();
    const peer = db.getOrCreatePeer(address);
    for (const s of sessions) insert.run(peer.id, 'outbound', 'manual', ...s);
    db.instance.prepare('INSERT INTO trusted_peer (address, label, kept, created_at) VALUES (?, NULL, 0, ?)').run(address, at0);
    return ranking().find((p) => p.address === address);
  };
  // A working node, then a retry that failed: offline now.
  let row = seed([[at0, at0 + HOUR, '/Satoshi:0.18.0/', 'NETWORK,WITNESS', 180], [at0 + 2 * HOUR, at0 + 2 * HOUR + 1000, null, '', null]]);
  assert.equal(row.offersNothing, false);
  assert.equal(row.client, '/Satoshi:0.18.0/');
  // Connected right now, handshake not finished, nothing known before: unknown.
  row = seed([[Date.now() - 2000, null, null, '', null]]);
  assert.equal(row.offersNothing, false);
  // A peer that did finish its handshake - empty user agent, but a ping - and
  // announces no services really does offer nothing.
  row = seed([[at0, null, null, '', 50]]);
  assert.equal(row.offersNothing, true);
});

test('slot fill: an address already in Core\'s addnode list is somebody else\'s, and skipped', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  rpc.addNode.mock.mockImplementation(async (addr, cmd) => {
    if (cmd === 'add' && addr === asia) throw new Error('Error: Node already added');
  });
  assert.equal((await step(setPeers([coreOut()]), Date.now())).started, 0);
  assert.ok(!isManual(asia), 'no row, so no failed trial can later remove that entry');
});

test('a manual peer Core has just reconnected is not retired on an old picture', async () => {
  peerRotation.setEnabled(true);
  const address = seedOfflineTrustedPeer({ offlineHours: 500, eligible: 500, first: 1 });
  setPeers([{ id: 4, addr: address, network: 'ipv4', connection_type: 'manual' }]);
  const result = await peerRotation.tick();
  assert.equal(result.retired, 0);
  assert.ok(isManual(address));
});

test('REGRESSION: a manual peer Core reconnects during the pass is not retired', async () => {
  // Absent from the pass's getpeerinfo, back by the time it would go: the
  // remove would have cut the new connection.
  const address = seedOfflineTrustedPeer({ offlineHours: 500, eligible: 500, first: 0 });
  rpc.getPeerInfo.mock.mockImplementation(async () => [{ id: 4, addr: address, network: 'ipv4', connection_type: 'manual' }]);
  const disconnects = [];
  rpc.disconnectNode.mock.mockImplementation(async (id) => { disconnects.push(id); });
  assert.equal(await peerRotation.retireOfflineManualPeers(ranking(), null, []), 0);
  assert.ok(isManual(address));
  assert.deepEqual(disconnects, []);
});

test('a manual peer is not retired while Core does not answer the check before', async () => {
  const address = seedOfflineTrustedPeer({ offlineHours: 500, eligible: 500, first: 0 });
  rpc.getPeerInfo.mock.mockImplementation(async () => { throw new Error('timeout'); });
  assert.equal(await peerRotation.retireOfflineManualPeers(ranking(), null, []), 0);
  assert.ok(isManual(address));
});

test('switched off while Core did not answer, the trial is settled on a later pass', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  await step(setPeers([coreOut()]), Date.now() - 5 * MIN);
  peerRotation.setEnabled(false);
  rpc.getPeerInfo.mock.mockImplementation(async () => { throw new Error('timeout'); });
  await peerRotation.settleOnSwitchOff();
  assert.ok(fill.currentTrial(), 'still open');
  setPeers([coreOut()]);
  await peerRotation.tick();
  assert.equal(fill.currentTrial(), null);
  assert.ok(!isManual(asia));
});

// --- Deadlines by network, and the next candidate at once ---------------------

test('slot fill: no connection to a clearnet candidate by 2 minutes - out, and the next goes in that pass', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const oceania = inBook('198.18.0.12', 'OC');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  const first = fill.currentTrial().address;
  const second = first === asia ? oceania : asia;

  assert.equal((await step(setPeers([coreOut()]), t0 + MIN)).reverted, 0, 'still waiting at 1 minute');
  const result = await step(setPeers([coreOut()]), t0 + 2 * MIN);

  assert.equal(result.reverted, 1);
  assert.equal(result.started, 1, 'no ten-minute pause behind a candidate that did not answer');
  assert.equal(fill.currentTrial().address, second);
  assert.ok(!isManual(first));
});

test('slot fill: a Tor candidate gets 5 minutes to connect', async () => {
  at(seedLivePeer({ address: `${'t'.repeat(56)}.onion:8333`, eligible: 144, first: 50, trusted: true }), null);
  const tor = inBook(`${'u'.repeat(56)}.onion`, null, { network: 'onion' });
  rpc.getNetworkInfo.mock.mockImplementation(async () => ({ networks: [{ name: 'onion', reachable: true, proxy: '' }] }));
  const t0 = Date.now();
  await step(setPeers([coreOut('onion')]), t0);

  assert.equal((await step(setPeers([coreOut('onion')]), t0 + 4 * MIN)).reverted, 0);
  assert.equal((await step(setPeers([coreOut('onion')]), t0 + 5 * MIN)).reverted, 1);
  assert.ok(!isManual(tor));
});

test('slot fill: an I2P candidate gets 8 minutes to connect', async () => {
  at(seedLivePeer({ address: `${'t'.repeat(52)}.b32.i2p:0`, eligible: 144, first: 50, trusted: true }), null);
  const i2p = inBook(`${'v'.repeat(52)}.b32.i2p`, null, { network: 'i2p', port: 0 });
  rpc.getNetworkInfo.mock.mockImplementation(async () => ({ networks: [{ name: 'i2p', reachable: true, proxy: '' }] }));
  const t0 = Date.now();
  await step(setPeers([coreOut('i2p')]), t0);
  assert.equal(fill.currentTrial().address, i2p);

  assert.equal((await step(setPeers([coreOut('i2p')]), t0 + 7 * MIN)).reverted, 0);
  assert.equal((await step(setPeers([coreOut('i2p')]), t0 + 8 * MIN)).reverted, 1);
});

test('slot fill: connected but with no header height yet - no verdict for 30 minutes, and it keeps the slot once the height comes', async () => {
  // A peer a block or two behind answers the first headers request with
  // nothing, and Core shows -1 until that peer announces a block.
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);

  assert.equal((await step(setPeers([coreOut(), manualSession(asia, { synced: -1 })]), t0 + 20 * MIN)).reverted, 0, 'not yet a verdict');
  assert.ok(isManual(asia));
  assert.equal((await step(setPeers([coreOut(), manualSession(asia, { synced: TIP + 1 })]), t0 + 25 * MIN)).confirmed, 1);
});

test('slot fill: still no header height after 30 minutes - out', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);

  assert.equal((await step(setPeers([coreOut(), manualSession(asia, { synced: -1 })]), t0 + 30 * MIN)).reverted, 1);
  assert.ok(!isManual(asia));
});

// 14.11.2026: a candidate connected a minute in, stayed below our tip and
// held the slot fourteen minutes more. Three minutes from the connection: a
// peer on our chain shows the tip within seconds.
test('slot fill: a height that is not ours is out three minutes after the connection', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  const behind = manualSession(asia, { synced: TIP - 50, conntime: Math.floor((t0 + 2 * MIN) / 1000) });

  assert.equal((await step(setPeers([coreOut(), behind]), t0 + 4 * MIN)).reverted, 0, 'two minutes after it connected');
  assert.equal((await step(setPeers([coreOut(), behind]), t0 + 5 * MIN)).reverted, 1);
  assert.equal(fill.lastTry().reason, 'height_wrong');
});

test('slot fill: the three minutes count from the trial when the connection is older, and never from far ahead', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  // A session that was there before the trial began: timed from the trial.
  const old = manualSession(asia, { synced: TIP - 50, conntime: Math.floor((t0 - 60 * MIN) / 1000) });
  assert.equal((await step(setPeers([coreOut(), old]), t0 + 2 * MIN)).reverted, 0);
  assert.equal((await step(setPeers([coreOut(), old]), t0 + 3 * MIN)).reverted, 1);
});

test('slot fill: a connection time from a clock far ahead does not hold the slot longer', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  const ahead = manualSession(asia, { synced: TIP - 50, conntime: Math.floor((t0 + 600 * MIN) / 1000) });
  // At most the two minutes a clearnet connection had, then three.
  assert.equal((await step(setPeers([coreOut(), ahead]), t0 + 8 * MIN)).reverted, 1);
});

test('slot fill: a peer on our tip is kept at the first check after it connected', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  const fresh = manualSession(asia, { conntime: Math.floor((t0 + 30 * 1000) / 1000) });

  assert.equal((await step(setPeers([coreOut(), fresh]), t0 + MIN)).confirmed, 1);
});

// Moves the open trials back in time, as if they had been running that long.
function ageTrial(ms) {
  const row = db.instance.prepare(`SELECT value FROM meta WHERE key = 'slot_fill_trial'`).get();
  const list = [].concat(JSON.parse(row.value));
  for (const t of list) t.startedAt -= ms;
  db.instance.prepare(`UPDATE meta SET value = ? WHERE key = 'slot_fill_trial'`).run(JSON.stringify(list));
}

test('slot fill: a candidate that is not the Core it names is out at once, even on our tip', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.70', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  assert.equal(fill.currentTrial().address, asia);
  const real = coreOut('ipv4', { bytesrecv_per_msg: { verack: 24, wtxidrelay: 24 } });
  const fake = manualSession(asia, { subver: '/Satoshi:25.1.0/', version: 70016, bytesrecv_per_msg: { version: 126, verack: 24 } });

  const result = await step(setPeers([real, fake]), t0 + 2 * MIN);

  assert.equal(result.confirmed, 0);
  assert.equal(result.reverted, 1, 'out now, not after the trial');
  assert.ok(!isManual(asia));
  assert.equal(db.instance.prepare('SELECT ok, reason FROM slot_fill_tried WHERE address = ?').get(asia).reason, 'disguised');
});

test('slot fill: a real Core candidate that sent wtxidrelay is kept', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.71', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  const real = manualSession(asia, { subver: '/Satoshi:25.1.0/', version: 70016, bytesrecv_per_msg: { verack: 24, wtxidrelay: 24, sendaddrv2: 24 } });

  assert.equal((await step(setPeers([coreOut(), real]), t0 + 2 * MIN)).confirmed, 1);
});

test('tick: a candidate taken out is followed by the next in the same pass', async () => {
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.10', 'AS');
  inBook('198.18.0.12', 'OC');
  setPeers([coreOut()]);
  await peerRotation.tick();
  const first = fill.currentTrial().address;

  ageTrial(6 * MIN);
  const result = await peerRotation.tick();

  assert.equal(result.reverted, 1);
  assert.equal(result.started, 1);
  assert.notEqual(fill.currentTrial().address, first);
});

test('tick: Core not answering right after a candidate went - the next pass starts the next one', async () => {
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.10', 'AS');
  inBook('198.18.0.12', 'OC');
  setPeers([coreOut()]);
  await peerRotation.tick();
  ageTrial(6 * MIN);
  let calls = 0;
  rpc.getPeerInfo.mock.mockImplementation(async () => {
    calls += 1;
    if (calls > 1) throw new Error('connect ECONNREFUSED');
    return [coreOut()];
  });

  const result = await peerRotation.tick();

  assert.ok(calls >= 3, 'asked again after the candidate went (the old code stopped at two), and that failed');
  assert.equal(result.reverted, 1);
  assert.equal(result.started, 0);
  assert.equal(fill.currentTrial(), null);
});

test('watchTrial: nothing without a trial, a verdict with one', async () => {
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.10', 'AS');
  setPeers([coreOut()]);
  const calls = rpc.getPeerInfo.mock.callCount();

  assert.equal(await peerRotation.watchTrial(), null);
  assert.equal(rpc.getPeerInfo.mock.callCount(), calls, 'not even a getpeerinfo');

  await peerRotation.tick();
  ageTrial(6 * MIN);
  const result = await peerRotation.watchTrial();

  assert.equal(result.reverted, 1);
});

test('watchTrial: switched off, nothing happens', async () => {
  peerRotation.setEnabled(false);
  assert.equal(await peerRotation.watchTrial(), null);
});

test('tick: two passes at once - the second does nothing, so no second candidate goes in', async () => {
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.0.10', 'AS');
  inBook('198.18.0.12', 'OC');
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  rpc.getPeerInfo.mock.mockImplementation(async () => { await held; return [coreOut()]; });

  const first = peerRotation.tick();
  const second = await peerRotation.tick();
  release();
  const done = await first;

  assert.deepEqual([second.started, second.reverted, second.confirmed], [0, 0, 0]);
  assert.equal(done.started, 1);
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM trusted_peer').get().n, 2, 'one candidate only');
});

// --- Why a trial ended, kept in the database -----------------------------------

const triedRow = (address) => db.instance.prepare('SELECT ok, reason, started_at, network FROM slot_fill_tried WHERE address = ?').get(address);

test('slot fill: a trial that ended without a connection keeps its reason, start and network', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  await step(setPeers([coreOut()]), t0 + 5 * MIN);

  assert.deepEqual(triedRow(asia), { ok: 0, reason: 'no_connection', started_at: t0, network: 'clearnet' });
});

async function endTrialWith(session, waitedMin) {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  await step(setPeers([coreOut(), manualSession(asia, session)]), t0 + waitedMin * MIN);
  return triedRow(asia);
}

test('slot fill: the reason tells serves-no-blocks from a wrong height', async () => {
  assert.equal((await endTrialWith({ services: '0000000000000000' }, 15)).reason, 'no_services');
});

test('slot fill: a height that is not ours is recorded as such', async () => {
  assert.equal((await endTrialWith({ synced: TIP - 50 }, 15)).reason, 'height_wrong');
});

test('slot fill: no header height after the long wait is recorded as unknown, not as wrong', async () => {
  assert.equal((await endTrialWith({ synced: -1 }, 30)).reason, 'height_unknown');
});

test('slot fill: a candidate that was kept is recorded as ok, with how long it took', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  await step(setPeers([coreOut(), manualSession(asia)]), t0 + 2 * MIN);

  assert.deepEqual(triedRow(asia), { ok: 1, reason: 'ok', started_at: t0, network: 'clearnet' });
});

test('slot fill: a Tor candidate is recorded as tor', async () => {
  at(seedLivePeer({ address: `${'t'.repeat(56)}.onion:8333`, eligible: 144, first: 50, trusted: true }), null);
  const tor = inBook(`${'u'.repeat(56)}.onion`, null, { network: 'onion' });
  rpc.getNetworkInfo.mock.mockImplementation(async () => ({ networks: [{ name: 'onion', reachable: true, proxy: '' }] }));
  const t0 = Date.now();
  await step(setPeers([coreOut('onion')]), t0);
  await step(setPeers([coreOut('onion')]), t0 + 10 * MIN);

  assert.equal(triedRow(tor).network, 'tor');
});

// --- What the page says Slot Fill is doing ----------------------------------

test('a pass with every slot taken says so, and when an offline peer frees its slot', async () => {
  for (let i = 0; i < 7; i += 1) seedLivePeer({ connectionType: 'manual', trusted: true });
  seedOfflineTrustedPeer({ eligible: 10, first: 0, offlineHours: 0.5 });
  peerRotation.setEnabled(true);
  assert.equal(peerRotation.readStatus(), null, 'switching on clears what an older pass saw');

  await peerRotation.tick();

  const st = peerRotation.readStatus();
  assert.equal(st.state, 'full');
  assert.equal(st.slots.used, 8);
  assert.equal(st.slots.offline.length, 1);
  const left = st.slots.offline[0].freesInMs;
  assert.ok(left > 20 * 60 * 1000 && left <= 30 * 60 * 1000, `about half an hour of its hour left, got ${left} ms`);
  assert.ok(st.nextAt - st.at === peerRotation.PASS_EVERY_MS, 'the next check is the next pass');
  peerRotation.setEnabled(false);
});

test('a pass with a free slot and nothing to try says why', async () => {
  peerRotation.setEnabled(true);
  // getpeerinfo empty (the default here): no outbound connection, so no
  // network a candidate could come from.
  await peerRotation.tick();
  const st = peerRotation.readStatus();
  assert.equal(st.state, 'looking');
  assert.equal(st.look.why, 'no_network');
  peerRotation.setEnabled(false);
});

test('Core not answering is said, not left as an old status', async () => {
  peerRotation.setEnabled(true);
  mock.method(rpc, 'getPeerInfo', async () => { throw new Error('connection refused'); });
  await peerRotation.tick();
  assert.equal(peerRotation.readStatus().state, 'core');
  peerRotation.setEnabled(false);
});

test('switched on, Slot Fill waits for its first pass only until that ran', async () => {
  assert.equal(peerRotation.waitsForFirstPass(), false, 'off: nothing to wait for');
  peerRotation.setEnabled(true);
  assert.equal(peerRotation.waitsForFirstPass(), true, 'the profiler runs it at its next poll');
  assert.equal(peerRotation.waitsForFirstPass(), false, 'once: a pass that wrote nothing is not run again every poll');
  await peerRotation.tick();
  assert.equal(peerRotation.waitsForFirstPass(), false);
  peerRotation.setEnabled(false);
  peerRotation.setEnabled(true);
  assert.equal(peerRotation.waitsForFirstPass(), true, 'switched on again: a first pass again');
  peerRotation.setEnabled(false);
});

test('the next check on the page is when the timer really fires', () => {
  const now = Date.now();
  peerRotation.scheduled({ passAt: now + 2 * 60 * 1000 });
  peerRotation.setEnabled(true);
  peerRotation.reportPassForTest([], { initialblockdownload: false });
  const st = peerRotation.readStatus();
  assert.ok(Math.abs(st.nextAt - (now + 2 * 60 * 1000)) < 50, `nextAt ${st.nextAt - now} ms from now`);
  peerRotation.setEnabled(false);
  peerRotation.scheduled({ passAt: 1 });
});

// --- Core down, or the clock stepping: time the slot fill could not see ---

const clock = require('../src/lib/peer-rotation/clock');

test('slot fill: a Core restart during the trial starts it over, no "no connection" and no week\'s ban', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 90, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  setPeers([coreOut()]);
  await peerRotation.tick();
  const startedAt = fill.currentTrial().startedAt;
  // Core restarts: no answer at the checks a minute apart for three minutes,
  // then back, with no connection to the candidate yet - past the five
  // minutes a clearnet one gets.
  rpc.getPeerInfo.mock.mockImplementation(async () => { throw new Error('connect ECONNREFUSED'); });
  for (let i = 0; i < 4; i += 1) {
    t.mock.timers.tick(MIN);
    await peerRotation.tick();
  }
  t.mock.timers.tick(2 * MIN);
  setPeers([coreOut()]);
  const result = await peerRotation.tick();

  assert.equal(result.reverted, 0);
  assert.ok(isManual(asia), 'still on trial');
  assert.ok(fill.currentTrial().startedAt > startedAt, 'its trial began again');
  assert.equal(db.instance.prepare('SELECT COUNT(*) AS n FROM slot_fill_tried WHERE address = ?').get(asia).n, 0, 'no ban');
  // Its own five minutes from the restart, and then it is judged as usual.
  t.mock.timers.tick(6 * MIN);
  assert.equal((await peerRotation.tick()).reverted, 1);
  peerRotation.setEnabled(false);
});

test('slot fill: a clock stepping back does not leave the trial waiting', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 90, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  setPeers([coreOut()]);
  await peerRotation.tick();
  t.mock.timers.setTime(Date.now() - 3 * HOUR);
  await peerRotation.tick();
  t.mock.timers.tick(6 * MIN);

  const result = await peerRotation.tick();

  assert.equal(result.reverted, 1, 'judged five minutes on, not three hours and five minutes');
  assert.ok(!isManual(asia));
  peerRotation.setEnabled(false);
});

test('a clock stepping forward a day retires nobody who was only briefly offline', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (let i = 0; i < 7; i += 1) seedLivePeer({ connectionType: 'manual', trusted: true });
  const brief = seedOfflineTrustedPeer({ eligible: 10, first: 0, offlineHours: 0.25 });
  setPeers([coreOut()]);
  peerRotation.setEnabled(true);
  await peerRotation.tick();
  t.mock.timers.setTime(Date.now() + 24 * HOUR);

  const jumped = await peerRotation.tick();
  t.mock.timers.tick(10 * MIN);
  const next = await peerRotation.tick();

  assert.equal(jumped.retired, 0, 'the pass after the step retires nobody');
  assert.equal(next.retired, 0, 'and the day it skipped is not offline time');
  assert.ok(isManual(brief));
  // The hour runs on from where it was: 15 minutes before, 10 since.
  const left = peerRotation.readStatus().slots.offline[0].freesInMs;
  assert.ok(left > 30 * MIN && left <= 36 * MIN, `about 35 minutes left, got ${Math.round(left / MIN)} min`);
  peerRotation.setEnabled(false);
});

test('a peer offline for hours before Core went down still goes once Core is back', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  peerRotation.setEnabled(true);
  await peerRotation.tick();
  rpc.getPeerInfo.mock.mockImplementation(async () => { throw new Error('connect ECONNREFUSED'); });
  t.mock.timers.tick(MIN);
  await peerRotation.tick();
  t.mock.timers.tick(10 * MIN);
  await peerRotation.tick();
  // Five hours offline, the last half hour of it with Core down.
  t.mock.timers.tick(20 * MIN);
  const gone = seedOfflineTrustedPeer({ eligible: 10, first: 0, offlineHours: 5 });
  setPeers([coreOut()]);

  assert.equal((await peerRotation.tick()).retired, 0, 'not in the pass right after the gap');
  t.mock.timers.tick(10 * MIN);
  assert.equal((await peerRotation.tick()).retired, 1, 'but at the next one');
  assert.ok(!isManual(gone));
  peerRotation.setEnabled(false);
});

test('the internet away for hours costs no manual peer its slot, one gone by itself still goes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  peerRotation.setEnabled(true);
  setPeers([coreOut()]);
  await peerRotation.tick();
  const peer = seedOfflineTrustedPeer({ eligible: 10, first: 0, offlineHours: 0 });
  // A second node at home stays connected throughout.
  setPeers([manualSession('192.168.0.2:8333', { network: 'not_publicly_routable' })]);
  for (let i = 0; i < 30; i += 1) {
    t.mock.timers.tick(10 * MIN);
    assert.equal((await peerRotation.tick()).retired, 0, `away for ${(i + 1) * 10} minutes`);
  }
  // Core has its own peers back first; the manual one is dialled later.
  setPeers([coreOut()]);
  t.mock.timers.tick(10 * MIN);
  assert.equal((await peerRotation.tick()).retired, 0, 'nor right after');
  assert.ok(isManual(peer));
  // Now its own fault: the hour runs from here.
  let retired = 0;
  for (let i = 0; i < 7; i += 1) { t.mock.timers.tick(10 * MIN); retired += (await peerRotation.tick()).retired; }
  assert.equal(retired, 1);
  peerRotation.setEnabled(false);
});

test('slot fill: started again in the middle of an outage, it still judges nobody', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 90, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  setPeers([coreOut()]);
  assert.equal((await peerRotation.tick()).started, 1);
  setPeers([]);
  t.mock.timers.tick(MIN);
  await peerRotation.tick();
  assert.equal(peerRotation.readStatus().state, 'offline');
  peerRotation._resetAwayForTest();
  for (let i = 0; i < 3; i += 1) {
    t.mock.timers.tick(10 * MIN);
    const r = await peerRotation.tick();
    assert.deepEqual([r.started, r.reverted, r.retired], [0, 0, 0], `away, pass ${i}`);
  }
  assert.ok(isManual(asia), 'still on trial');
  setPeers([coreOut('ipv4', { lastrecv: Math.floor(Date.now() / 1000) })]);
  assert.equal((await peerRotation.tick()).reverted, 0, 'back: the trial starts over');
  // A start after the outage finds nothing left of it.
  assert.equal(db.instance.prepare("SELECT 1 FROM meta WHERE key = 'slot_fill_away'").get(), undefined);
  peerRotation.setEnabled(false);
});

test('slot fill: with the internet away nobody is judged and nobody new goes in', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 90, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const heard = Math.floor(Date.now() / 1000);
  // Core still holds its connection, but nothing comes in over it any more.
  const silent = coreOut('ipv4', { lastrecv: heard, conntime: heard - 3600 });
  setPeers([silent]);
  assert.equal((await peerRotation.tick()).started, 1);
  inBook('198.18.0.11', 'OC');
  t.mock.timers.tick(4 * MIN);
  await peerRotation.tick();
  // Past the candidate's five minutes, then Core drops the dead connection.
  for (let i = 0; i < 6; i += 1) {
    t.mock.timers.tick(10 * MIN);
    if (i === 2) setPeers([]);
    const r = await peerRotation.tick();
    assert.deepEqual([r.started, r.reverted, r.retired], [0, 0, 0], `away, pass ${i}`);
  }
  assert.equal(peerRotation.readStatus().state, 'offline');
  assert.ok(isManual(asia), 'still on trial');
  // Back: the candidate gets its full time again, and is judged by it.
  const back = () => setPeers([coreOut('ipv4', { lastrecv: Math.floor(Date.now() / 1000) })]);
  t.mock.timers.tick(MIN);
  back();
  assert.equal((await peerRotation.tick()).reverted, 0, 'not judged by the outage');
  t.mock.timers.tick(6 * MIN);
  back();
  assert.ok((await peerRotation.tick()).reverted >= 1, 'judged by its own five minutes');
  assert.ok(!isManual(asia));
  peerRotation.setEnabled(false);
});

test('slot fill: a candidate does not fail for an outage too young to be seen', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 90, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  const heard = () => coreOut('ipv4', { lastrecv: Math.floor(Date.now() / 1000), conntime: Math.floor(Date.now() / 1000) - 3600 });
  setPeers([heard()]);
  assert.equal((await peerRotation.tick()).started, 1);
  // The internet goes ten seconds in: at the candidate's two minutes the
  // others have been silent for less than three.
  t.mock.timers.tick(10 * 1000);
  setPeers([heard()]);
  t.mock.timers.tick(2 * MIN);
  assert.equal((await peerRotation.tick()).reverted, 0, 'nobody was heard: no verdict');
  assert.ok(isManual(asia));
  // It was only a quiet moment: the next word from anyone, and it is judged.
  setPeers([heard()]);
  assert.equal((await peerRotation.tick()).reverted, 1);
  assert.ok(!isManual(asia));
  peerRotation.setEnabled(false);
});

test('the gap clock: only the part of a gap after a peer went offline is taken off', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10 * HOUR });
  clock.passed(10 * HOUR);
  assert.equal(clock.passed(10 * HOUR + 5 * MIN), false, 'a normal step');
  clock.coreDown(10 * HOUR + 6 * MIN);
  assert.equal(clock.passed(10 * HOUR + 16 * MIN), false, 'one pass Core missed is no gap, even ten minutes before the next');
  clock.coreDown(10 * HOUR + 26 * MIN);
  clock.coreDown(10 * HOUR + 36 * MIN);
  assert.equal(clock.passed(10 * HOUR + 46 * MIN), true, 'Core missed passes ten minutes apart');
  assert.equal(clock.lostBetween(10 * HOUR + 36 * MIN, 12 * HOUR), 10 * MIN, 'only from when it was first missed');
  assert.equal(clock.lostBetween(9 * HOUR, 12 * HOUR), 20 * MIN);
  assert.equal(clock.passed(10 * HOUR), true, 'a clock that went back');
  assert.equal(clock.lostBetween(9 * HOUR, 12 * HOUR), 20 * MIN, 'which adds nothing');
});

test('slot fill: a Core that misses a call now and then holds nothing up', async (t) => {
  // A busy Core (electrs, mempool on the same node) misses a check here and
  // there: each was a gap, the trial started over every time and never ended.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 90, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  setPeers([coreOut()]);
  await peerRotation.tick();
  let reverted = 0;
  for (let m = 1; m <= 8 && !reverted; m += 1) {
    t.mock.timers.tick(MIN);
    if (m % 3 === 0) rpc.getPeerInfo.mock.mockImplementation(async () => { throw new Error('work queue depth exceeded'); });
    else setPeers([coreOut()]);
    reverted = (await peerRotation.tick()).reverted;
  }
  assert.equal(reverted, 1, 'judged at its five minutes, not started over');
  assert.ok(!isManual(asia));
  peerRotation.setEnabled(false);
});

test('slot fill: a trial starts over three times at most', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 90, trusted: true }), 'EU');
  inBook('198.18.0.10', 'AS');
  setPeers([coreOut()]);
  await peerRotation.tick();
  for (let i = 0; i < fill.MAX_RESTARTS; i += 1) assert.equal(fill.restart({ headers: TIP }), true);
  assert.equal(fill.restart({ headers: TIP }), false, 'the fourth gap leaves it as it stands');
  assert.equal(fill.currentTrial().restarts, fill.MAX_RESTARTS);
  peerRotation.setEnabled(false);
});

test('slot fill: after three restarts a Core that keeps going away no longer holds the trial open', async (t) => {
  // Each outage (Core missing the checks for three minutes) starts the trial
  // over, three times; at the fourth the trial is judged as it stands, and a
  // candidate Core never connected to is out.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  peerRotation.setEnabled(true);
  at(seedLivePeer({ eligible: 144, first: 90, trusted: true }), 'EU');
  const asia = inBook('198.18.0.10', 'AS');
  setPeers([coreOut()]);
  await peerRotation.tick();
  const outage = async () => {
    rpc.getPeerInfo.mock.mockImplementation(async () => { throw new Error('connect ECONNREFUSED'); });
    for (let i = 0; i < 4; i += 1) {
      t.mock.timers.tick(MIN);
      await peerRotation.tick();
    }
    t.mock.timers.tick(MIN);
    setPeers([coreOut()]);
    return peerRotation.tick();
  };
  for (let n = 1; n <= fill.MAX_RESTARTS; n += 1) {
    const r = await outage();
    assert.equal(r.reverted, 0, `outage ${n}: started over`);
    assert.equal(fill.currentTrial().restarts, n);
  }
  const last = await outage();
  assert.equal(last.reverted, 1, 'the fourth outage: judged, out');
  assert.ok(!isManual(asia));
  peerRotation.setEnabled(false);
});

// 15.11.2026: five candidates in Africa failed in half an hour after a peer
// was removed by hand, and the page named only the last. The status carries
// every one since the slot came free, and nothing once it is filled again.
test('the status lists every candidate tried since a slot came free', () => {
  const { triesSinceFree } = require('../src/lib/peer-rotation/log');
  db.instance.prepare("DELETE FROM meta WHERE key = 'slot_fill_on_at'").run();
  db.instance.prepare('DELETE FROM rotation_log').run();
  db.instance.prepare('DELETE FROM slot_fill_tried').run();
  const t0 = Date.now() - 30 * 60 * 1000;
  const log = db.instance.prepare('INSERT INTO rotation_log (at, action, address) VALUES (?, ?, ?)');
  const tried = db.instance.prepare('INSERT INTO slot_fill_tried (address, tried_at, ok, reason, started_at, network) VALUES (?, ?, ?, ?, ?, ?)');
  log.run(t0 - 60 * 60 * 1000, 'promote', '203.0.113.1:8333');
  tried.run('203.0.113.9:8333', t0 - 50 * 60 * 1000, 0, 'no_connection', t0 - 56 * 60 * 1000, 'clearnet'); // before: not shown
  log.run(t0, 'unmanual', '203.0.113.2:8333');
  tried.run('203.0.113.2:8333', t0, 0, 'removed', null, 'clearnet'); // the removal itself: not a try
  tried.run('198.51.100.1:8333', t0 + 6 * 60000, 0, 'no_connection', t0 + 7000, 'clearnet');
  tried.run('198.51.100.2:8333', t0 + 20 * 60000, 0, 'disguised', t0 + 18 * 60000, 'clearnet');

  const got = triesSinceFree();
  assert.equal(got.since, t0);
  assert.deepEqual(got.tries.map((x) => [x.address, x.reason]), [['198.51.100.2:8333', 'disguised'], ['198.51.100.1:8333', 'no_connection']]);
  assert.deepEqual(got.freed.map((f) => [f.action, f.address]), [['unmanual', '203.0.113.2:8333']]);

  log.run(t0 + 25 * 60000, 'promote', '198.51.100.3:8333');
  assert.equal(triesSinceFree(), null, 'filled again: no list');
  db.instance.prepare('DELETE FROM rotation_log').run();
  db.instance.prepare('DELETE FROM slot_fill_tried').run();
});

test('with two slots free and one filled since, the other one\'s tries still show, counted in full', () => {
  db.instance.prepare("DELETE FROM meta WHERE key = 'slot_fill_on_at'").run();
  const { triesSinceFree } = require('../src/lib/peer-rotation/log');
  db.instance.prepare('DELETE FROM rotation_log').run();
  db.instance.prepare('DELETE FROM slot_fill_tried').run();
  const t0 = Date.now() - 60 * 60 * 1000;
  const log = db.instance.prepare('INSERT INTO rotation_log (at, action, address) VALUES (?, ?, ?)');
  const tried = db.instance.prepare('INSERT INTO slot_fill_tried (address, tried_at, ok, reason, started_at, network) VALUES (?, ?, ?, ?, ?, ?)');
  log.run(t0, 'retire', '203.0.113.2:8333');
  log.run(t0 + 1000, 'retire', '203.0.113.3:8333');
  log.run(t0 + 10 * 60000, 'promote', '198.51.100.1:8333');
  for (let i = 0; i < 12; i++) tried.run(`198.51.100.${10 + i}:8333`, t0 + (12 + 3 * i) * 60000, 0, 'no_connection', t0 + (11 + 3 * i) * 60000, 'clearnet');
  const got = triesSinceFree();
  assert.equal(got.since, t0 + 10 * 60000, 'from the slot filled');
  assert.equal(got.total, 12);
  assert.equal(got.tries.length, 10, 'ten shown');
  db.instance.prepare('DELETE FROM rotation_log').run();
  db.instance.prepare('DELETE FROM slot_fill_tried').run();
});

// 15.11.2026: regions picked on the page take the next free slot, spread
// among them; with none left there, the usual pick takes over and says so.
test('slot fill: a picked region takes the free slot, and with none left the usual pick does', async () => {
  const { setPickedRegions } = require('../src/lib/peer-rotation/picks');
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.0.90', 'AS');
  const oceania = inBook('198.18.0.91', 'OC');
  const peers = setPeers([coreOut()]);
  // Without a pick, either missing region; with Oceania picked, Oceania.
  assert.deepEqual(setPickedRegions(['OC', 'nowhere']), ['OC'], 'only regions are kept');
  await step(peers, Date.now());
  assert.equal(fill.currentTrial().address, oceania);
  assert.equal(fill.currentTrial().note, 'Oceania picked by you');
  assert.deepEqual(fill.lastPicks(), { regions: ['OC'], empty: false });
  await fill.abandon(fill.currentTrial().address);

  // Picked South America, which has no candidate: the usual pick, said so.
  setPickedRegions(['SA']);
  fill.markTried(oceania, false, Date.now(), { reason: 'no_connection', startedAt: Date.now() });
  await step(peers, Date.now());
  assert.equal(fill.currentTrial().address, asia);
  assert.equal(fill.currentTrial().note, 'Asia had none');
  assert.deepEqual(fill.lastPicks(), { regions: ['SA'], empty: true });
  setPickedRegions([]);
});

// 16.11.2026: three in Australia and two in Brazil. Wide instead: a country
// no manual peer is in comes first, a second from one only when none is left.
test('slot fill: a new country before the emptiest region, a repeat only when nothing else is left', () => {
  const spread = require('../src/lib/peer-rotation/spread');
  const held = [{ address: at('198.18.1.10:8333', 'OC', 'X1', 'AU'), trusted: true }];
  const au = at('198.18.1.11:8333', 'OC', 'X2', 'AU');
  const jp = at('198.18.1.12:8333', 'AS', 'X3', 'JP');
  // Oceania has one, Asia two (Core's own): Asia's Japan still goes before a second Australian.
  const ranked = spread.rankForGap([{ address: au }, { address: jp }], held, { AS: 2 });
  assert.deepEqual(ranked.map((c) => c.address), [jp, au]);
  assert.deepEqual(spread.rankForGap([{ address: au }], held, {}).map((c) => c.address), [au], 'alone, it still goes in');
  assert.deepEqual(spread.totalCounts([], { EU: 1 }), { EU: 1 }, 'inbound peers count for nothing');
});

// Review 15.11.2026: Europe and Africa picked, Africa only in "new" - Africa,
// the gap, goes first; Europe's "tried" addresses do not shut it out.
test('slot fill: among picked regions the spread holds, a "new"-only one included', async () => {
  const { setPickedRegions } = require('../src/lib/peer-rotation/picks');
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.2.1', 'EU');
  inBook('198.18.2.2', 'EU');
  const africa = inNew('198.18.2.9', 'AF');
  setPickedRegions(['EU', 'AF']);
  await step(setPeers([coreOut()]), Date.now());
  assert.equal(fill.currentTrial().address, africa);
  assert.equal(fill.currentTrial().note, 'Africa picked by you');
  setPickedRegions([]);
});

// 15.11.2026: in a picked region, an operator Core's own outbound peers use
// may come in once nobody else there can; one a manual peer has, never.
test('slot fill: a picked region lets in an operator Core uses, only when nobody else there fits, never one a manual peer has', async () => {
  const { setPickedRegions } = require('../src/lib/peer-rotation/picks');
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU', 'Hetzner');
  at(seedLivePeer({ eligible: 144 }), 'NA', 'Amazon');
  const amazon = inBook('198.18.3.1', 'AF', { operator: 'Amazon', country: 'ZA' });
  inBook('198.18.3.2', 'AF', { operator: 'Hetzner', country: 'ZA' });
  const asia = inBook('198.18.3.3', 'AS', { operator: 'Sakura' });
  const peers = setPeers([coreOut()]);
  setPickedRegions(['AF']);
  await step(peers, Date.now());
  assert.equal(fill.currentTrial().address, amazon, 'Amazon, which Core uses; never Hetzner, a manual peer\'s');
  await fill.abandon(fill.currentTrial().address);
  // Without a pick the rule holds whole: no Amazon in Africa, someone else.
  setPickedRegions([]);
  fill.markTried(amazon, false, Date.now() - 2 * 86400000, { reason: 'no_connection', startedAt: Date.now() - 2 * 86400000 });
  await step(peers, Date.now());
  assert.equal(fill.currentTrial().address, asia);
});

test('slot fill: an address not reached is tried again after a day, a wrong one after a week', () => {
  db.instance.prepare('DELETE FROM slot_fill_tried').run();
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  fill.markTried('203.0.113.50:8333', false, now - 2 * day, { reason: 'no_connection', startedAt: now - 2 * day });
  fill.markTried('203.0.113.51:8333', false, now - 2 * day, { reason: 'disguised', startedAt: now - 2 * day });
  fill.markTried('203.0.113.52:8333', false, now - 3600000, { reason: 'no_connection', startedAt: now - 3600000 });
  const { recentlyFailedForTest } = fill;
  const failed = recentlyFailedForTest(now);
  assert.equal(failed.has('203.0.113.50:8333'), false, 'not reached two days ago: tried again');
  assert.equal(failed.has('203.0.113.51:8333'), true, 'not the Core it names: a week');
  assert.equal(failed.has('203.0.113.52:8333'), true, 'not reached an hour ago: not yet');
  db.instance.prepare('DELETE FROM slot_fill_tried').run();
});

// 15.11.2026: a manual peer removed by hand still had its live session in the
// last snapshot, the pass the removal asked for counted eight, and the slot
// stayed empty ten minutes. That session no longer holds a slot.
test('slot fill: right after a removal by hand, the freed slot is filled in the same pass', async () => {
  const regions = ['EU', 'NA', 'OC', 'SA', 'AF', 'EU', 'NA', 'OC'].slice(0, config.maxManualPeers);
  const live = regions.map((r, i) => at(seedLivePeer({ eligible: 144, first: 5, trusted: true, connectionType: 'manual', address: `198.51.100.${120 + i}:8333` }), r, `op-r${i}`));
  const asia = inBook('198.18.4.1', 'AS', { operator: 'Sakura' });
  const peers = setPeers([coreOut()]);
  // Removed by hand: the row goes, the session in the last snapshot stays.
  await peerSync.removeTrustedPeer(live[live.length - 1]);
  peerRotation.setEnabled(true);
  await peerRotation.tick();
  assert.ok(fill.currentTrial(), 'a candidate went in at once');
  assert.equal(peerRotation.readStatus().state, 'trial');
  await fill.abandon(fill.currentTrial().address);
  peerRotation.setEnabled(false);
  assert.ok(asia && peers);
});

// 15.11.2026: one candidate at a time, eight free slots took over an hour.
// Up to three at once now, each from another region and provider.
test('slot fill: several candidates at once, each in another region, never more than MAX_TRIALS', async () => {
  const before = config.maxManualPeers;
  config.maxManualPeers = 8;
  try {
    at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
    const asia = [inBook('198.18.1.10', 'AS'), inBook('198.18.1.11', 'AS')];
    const oceania = inBook('198.18.1.12', 'OC');
    const na = inBook('198.18.1.13', 'NA');
    inBook('198.18.1.14', 'SA');

    const result = await step(setPeers([coreOut()]), Date.now());

    assert.equal(result.started, fill.MAX_TRIALS);
    const onTrial = fill.trials().map((t) => t.address);
    assert.equal(onTrial.length, fill.MAX_TRIALS);
    assert.equal(onTrial.filter((a) => asia.includes(a)).length <= 1, true, 'not two from one region while others are missing');
    for (const a of onTrial) assert.ok(isManual(a));
    assert.ok(ranking().filter((p) => p.status === 'TESTING').length === fill.MAX_TRIALS, 'each shows as on trial');
    void oceania; void na;

    // Nothing more while three are on trial, though slots are free.
    assert.equal((await step(setPeers([coreOut()]), Date.now() + 30 * 1000)).started, 0);
  } finally {
    config.maxManualPeers = before;
  }
});

test('slot fill: one candidate kept, one out - the next goes in beside the one still on trial', async () => {
  const before = config.maxManualPeers;
  config.maxManualPeers = 8;
  try {
    at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
    inBook('198.18.2.10', 'AS');
    inBook('198.18.2.11', 'OC');
    inBook('198.18.2.12', 'NA');
    inBook('198.18.2.13', 'SA');
    const t0 = Date.now();
    await step(setPeers([coreOut()]), t0);
    const [a, b, c] = fill.trials().map((t) => t.address);
    // a connected and is on our tip, c too late: b still waits on its own clock.
    db.instance.prepare("UPDATE meta SET value = ? WHERE key = 'slot_fill_trial'").run(JSON.stringify(
      fill.trials().map((t) => (t.address === b ? { ...t, startedAt: t0 + MIN } : t))));
    const result = await step(setPeers([coreOut(), manualSession(a)]), t0 + 2 * MIN);

    assert.equal(result.confirmed, 1);
    assert.equal(result.reverted, 1, 'c had its two minutes');
    assert.equal(result.started, 1, 'its slot goes to the next at once');
    const now = fill.trials().map((t) => t.address);
    assert.ok(now.includes(b) && !now.includes(a) && !now.includes(c));
    assert.equal(now.length, 2);
  } finally {
    config.maxManualPeers = before;
  }
});

test('slot fill: an address Core heard of lately goes before one not heard of for weeks', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  inBook('198.18.3.10', 'AS', { operator: 'Old', ago: 30 * 24 * 3600 });
  inBook('198.18.3.11', 'AS', { operator: 'Older', ago: 10 * 24 * 3600 });
  const fresh = inBook('198.18.3.12', 'AS', { operator: 'Fresh', ago: 3600 });
  inBook('198.18.3.13', 'AS', { operator: 'Oldest', ago: 60 * 24 * 3600 });

  await step(setPeers([coreOut()]), Date.now());

  assert.equal(fill.currentTrial().address, fresh);
});

// Review 15.11.2026: the 15-second check judges the trials; a new candidate
// goes in only when one of them ended, not at every check.
test('watchTrial: no new candidate while the trials run on, the next one as soon as one ended', async () => {
  const before = config.maxManualPeers;
  config.maxManualPeers = 8;
  try {
    peerRotation.setEnabled(true);
    at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
    inBook('198.18.4.10', 'AS');
    setPeers([coreOut()]);
    await peerRotation.tick();
    assert.equal(fill.trials().length, 1);
    inBook('198.18.4.11', 'OC');
    inBook('198.18.4.12', 'NA');
    require('../src/lib/peer-rotation/addrbook').resetForTests();

    const quiet = await peerRotation.watchTrial();
    assert.equal(quiet.started, 0, 'nothing ended, nothing new');
    assert.equal(fill.trials().length, 1);

    ageTrial(3 * MIN);
    const next = await peerRotation.watchTrial();
    assert.equal(next.reverted, 1);
    assert.ok(next.started >= 1, 'the freed room is used at once');
  } finally {
    config.maxManualPeers = before;
    peerRotation.setEnabled(false);
  }
});

// 15.11.2026: a Knots node on the BLAKE2b fork held a slot three minutes.
test('slot fill: a candidate on another chain is out at once', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.5.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  // A named node: a peer with no name is never judged by its bits.
  const fork = manualSession(asia, { synced: TIP - 50000, subver: '/Satoshi:29.4.1/Knots:20260508/', servicesnames: ['NETWORK', 'WITNESS', 'UNKNOWN[2^28]'] });

  const result = await step(setPeers([coreOut(), fork]), t0 + 30 * 1000);

  assert.equal(result.reverted, 1, 'not three minutes later');
  assert.ok(!isManual(asia));
  assert.equal(db.instance.prepare('SELECT reason FROM slot_fill_tried WHERE address = ?').get(asia).reason, 'other_chain:BLAKE2b fork');
  const row = logRows().find((r) => r.address === asia);
  assert.equal(row && row.action, 'rejected', 'in the log, as worth seeing');
  assert.equal(row.note, 'Follows another chain (BLAKE2b fork)');
});

test('slot fill: one that just did not answer stays out of the log', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.5.40', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  assert.equal((await step(setPeers([coreOut()]), t0 + 2 * MIN)).reverted, 1);
  assert.ok(!logRows().some((r) => r.address === asia));
});

test('the newest Slot Fill add carries the candidates tried before it', () => {
  const { recentLogWithTries } = require('../src/lib/peer-rotation/log');
  db.instance.prepare('DELETE FROM rotation_log').run();
  db.instance.prepare('DELETE FROM slot_fill_tried').run();
  db.instance.prepare("DELETE FROM meta WHERE key = 'slot_fill_on_at'").run();
  const t0 = Date.now() - 60 * MIN;
  const log = db.instance.prepare('INSERT INTO rotation_log (at, action, address) VALUES (?, ?, ?)');
  const tried = db.instance.prepare('INSERT INTO slot_fill_tried (address, tried_at, ok, reason, started_at, network) VALUES (?, ?, ?, ?, ?, ?)');
  log.run(t0, 'promote', '203.0.113.1:8333');
  tried.run('198.51.100.1:8333', t0 + 5 * MIN, 0, 'no_connection', t0 + 3 * MIN, 'clearnet');
  tried.run('198.51.100.2:8333', t0 + 9 * MIN, 0, 'other_chain:BLAKE2b fork', t0 + 6 * MIN, 'clearnet');
  log.run(t0 + 10 * MIN, 'promote', '203.0.113.2:8333');

  const entries = recentLogWithTries();
  const newest = entries.find((e) => e.action === 'promote');
  assert.equal(newest.address, '203.0.113.2:8333');
  assert.deepEqual(newest.tried.tries.map((x) => x.reason), ['other_chain:BLAKE2b fork', 'no_connection']);
  assert.equal(entries.filter((e) => e.tried).length, 1, 'only the newest');
  db.instance.prepare('DELETE FROM rotation_log').run();
  db.instance.prepare('DELETE FROM slot_fill_tried').run();
});

test('slot fill: the list of tries starts at the last switching on', async () => {
  const { triesSinceFree } = require('../src/lib/peer-rotation/log');
  const now = Date.now();
  fill.markTried('198.18.6.1:8333', false, now - 30 * MIN, { reason: 'no_connection', startedAt: now - 32 * MIN });
  db.instance.prepare("INSERT INTO meta (key, value) VALUES ('slot_fill_on_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(`${now - 10 * MIN}-x`);
  fill.markTried('198.18.6.2:8333', false, now - MIN, { reason: 'no_connection', startedAt: now - 3 * MIN });

  const t = triesSinceFree();

  assert.deepEqual(t.tries.map((x) => x.address), ['198.18.6.2:8333'], 'nothing from before the switch');
  assert.equal(t.since, now - 10 * MIN);
  db.instance.prepare("DELETE FROM meta WHERE key = 'slot_fill_on_at'").run();
});

test('slot fill: the fork bit alone does not throw out a candidate on our tip', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.5.20', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  const onTip = manualSession(asia, { synced: TIP, servicesnames: ['NETWORK', 'WITNESS', 'UNKNOWN[2^27]'] });

  assert.equal((await step(setPeers([coreOut(), onTip]), t0 + 30 * 1000)).confirmed, 1);
});

test('slot fill: the fork bits with no height yet are not a verdict', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.5.30', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  const early = manualSession(asia, { synced: -1, servicesnames: ['NETWORK', 'WITNESS', 'UNKNOWN[2^27]'] });

  assert.equal((await step(setPeers([coreOut(), early]), t0 + 10 * 1000)).reverted, 0, 'its first headers may still put it on our tip');
});

test('a run of "Not kept" rows does not push the adds out of the log', () => {
  const { logAction, recentLog, LOG_ENTRIES } = require('../src/lib/peer-rotation/log');
  db.instance.prepare('DELETE FROM rotation_log').run();
  logAction({ action: 'promote', address: '203.0.113.50:8333' });
  for (let i = 0; i < LOG_ENTRIES + 5; i++) logAction({ action: 'rejected', address: `198.51.100.${i}:8333`, note: 'Follows another chain (BIP110 fork)' });

  const rows = db.instance.prepare('SELECT action FROM rotation_log').all();
  assert.equal(rows.filter((r) => r.action === 'promote').length, 1, 'the add is still there');
  assert.equal(rows.filter((r) => r.action === 'rejected').length, LOG_ENTRIES);
  assert.equal(recentLog().length, LOG_ENTRIES, 'the page shows the newest as before');
  db.instance.prepare('DELETE FROM rotation_log').run();
});

// 15.11.2026: a peer the peer list called Disguised had passed its trial and
// sat in a manual slot - the trial checked one of the list's rules only.
test('slot fill: a candidate the peer list calls Disguised is out at once', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.7.10', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  const peers = setPeers([coreOut(), manualSession(asia)]);
  const chain = await rpc.getBlockchainInfo();

  const why = 'claims Bitcoin Core 27.1, but it lacks NETWORK_LIMITED, which every Core since 0.16 offers';
  const settled = await fill.settle(peers, chain, t0 + 30 * 1000, { kinds: new Map([[asia, { kind: 'Disguised', why }]]) });

  assert.equal(settled.reverted, 1, 'not kept, though Core holds a working connection');
  assert.ok(!isManual(asia));
  assert.equal(db.instance.prepare('SELECT reason FROM slot_fill_tried WHERE address = ?').get(asia).reason, 'disguised');
  const row = logRows().find((r) => r.address === asia);
  assert.equal(row && row.action, 'rejected');
  assert.equal(row.note, `Disguised: ${why}`, 'what gave it away, for those who never see such a peer inbound');
});

test('slot fill: the peer list\'s fork mark alone does not throw out a candidate on our tip', async () => {
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'EU');
  const asia = inBook('198.18.7.20', 'AS');
  const t0 = Date.now();
  await step(setPeers([coreOut()]), t0);
  const peers = setPeers([coreOut(), manualSession(asia)]);
  const chain = await rpc.getBlockchainInfo();

  const settled = await fill.settle(peers, chain, t0 + 30 * 1000, { kinds: new Map([[asia, { kind: 'Knots', fork: 'BIP110 fork' }]]) });

  assert.equal(settled.confirmed, 1, 'forks are judged on Core\'s header height, as before');
});

test('slot fill: a peer it added and the list later calls Disguised goes; locked and hand-added ones stay', async () => {
  const insert = db.instance.prepare('INSERT INTO trusted_peer (address, label, kept, created_at) VALUES (?, ?, ?, ?)');
  const added = '198.18.7.30:8333';
  const locked = '198.18.7.31:8333';
  const byHand = '198.18.7.32:8333';
  const fine = '198.18.7.33:8333';
  insert.run(added, 'slot fill: Asia', 0, Date.now());
  insert.run(locked, 'slot fill: Asia', 1, Date.now());
  insert.run(byHand, null, 0, Date.now());
  insert.run(fine, 'slot fill: Asia', 0, Date.now());
  const kinds = new Map([[added, { kind: 'Disguised' }], [locked, { kind: 'Disguised' }], [byHand, { kind: 'Disguised' }], [fine, { kind: 'Core' }]]);

  const peers = [added, locked, byHand, fine].map((a) => manualSession(a));
  assert.deepEqual(await fill.dropUnmasked(kinds, [], () => true), [], 'no session now, no verdict on it');
  assert.deepEqual(await fill.dropUnmasked(kinds, peers, () => false), [], 'switched off meanwhile');

  const gone = await fill.dropUnmasked(kinds, peers);

  assert.deepEqual(gone, [added]);
  assert.ok(!isManual(added));
  assert.ok(isManual(locked) && isManual(byHand) && isManual(fine));
  assert.equal(db.instance.prepare('SELECT reason FROM slot_fill_tried WHERE address = ?').get(added).reason, 'disguised');
  assert.equal(logRows().find((r) => r.address === added).action, 'rejected');
  assert.deepEqual(await fill.dropUnmasked(new Map(), peers), [], 'no word from the peer list, nothing done');
  for (const a of [locked, byHand, fine]) db.instance.prepare('DELETE FROM trusted_peer WHERE address = ?').run(a);
});

test('slot fill: a verdict about an earlier session, or from a stale list, removes nothing (review R-1212-05 #3)', async () => {
  const insert = db.instance.prepare('INSERT INTO trusted_peer (address, label, kept, created_at) VALUES (?, ?, ?, ?)');
  const back = '198.18.7.40:8333';
  insert.run(back, 'slot fill: Asia', 0, Date.now());
  const session = { ...manualSession(back), conntime: 2000 };
  // Judged on the session before the reconnect (conntime 1000): not this one.
  assert.deepEqual(await fill.dropUnmasked(new Map([[back, { kind: 'Disguised', conntime: 1000 }]]), [session]), []);
  // The peers service kept its last good list while Core did not answer.
  const stale = new Map([[back, { kind: 'Disguised', conntime: 2000 }]]);
  stale.stale = true;
  assert.deepEqual(await fill.dropUnmasked(stale, [session]), []);
  assert.ok(isManual(back));
  // About this very session: it goes.
  assert.deepEqual(await fill.dropUnmasked(new Map([[back, { kind: 'Disguised', conntime: 2000 }]]), [session]), [back]);
});

test('slot fill: switched off, its log stays, and what it holds against', () => {
  const { logAction } = require('../src/lib/peer-rotation/log');
  logAction({ action: 'promote', address: '203.0.113.60:8333' });
  fill.markTried('198.18.7.40:8333', false, Date.now(), { reason: 'disguised' });
  peerRotation.setEnabled(true);
  assert.ok(logRows().length > 0, 'switching on keeps it');

  const before = logRows().length;
  peerRotation.setEnabled(false);

  assert.equal(logRows().length, before);
  assert.ok(db.instance.prepare('SELECT 1 FROM slot_fill_tried WHERE address = ?').get('198.18.7.40:8333'));
});

test('slot fill: a fresh add is checked once a minute, not every 15 seconds', async () => {
  peerRotation.setEnabled(true);
  try {
    const now = Date.now();
    fill.markTried('198.18.7.50:8333', true, now - 5 * MIN, { reason: 'ok' });
    assert.ok(fill.recentlyAdded(now));
    assert.ok(!fill.recentlyAdded(now + fill.WATCH_ADDED_MS));
    setPeers([coreOut()]);
    assert.notEqual(await peerRotation.watchTrial(now + 10 * MIN), null, 'the first check runs');
    assert.equal(await peerRotation.watchTrial(now + 10 * MIN + 15 * 1000), null, '15 s later it waits');
    assert.notEqual(await peerRotation.watchTrial(now + 11 * MIN), null, 'a minute later it runs again');
  } finally {
    peerRotation.setEnabled(false);
  }
});

test('with Slot Fill on, the profiler runs a pass at start, once', () => {
  peerRotation.setEnabled(true);
  peerRotation.reportPassForTest([], { initialblockdownload: false }); // a status from before the restart
  peerRotation._resetStartPassForTest();
  assert.equal(peerRotation.waitsForFirstPass(), true, 'after an update, a free slot is filled now');
  assert.equal(peerRotation.waitsForFirstPass(), false, 'once');
  peerRotation.setEnabled(false);
  peerRotation._resetStartPassForTest();
  assert.equal(peerRotation.waitsForFirstPass(), false, 'off: none');
});

// Review 16.11.2026: once no region is missing, a second Australian from
// "tried" came before New Zealand, which was only in "new".
test('slot fill: a new country from "new" goes before a country again from "tried"', async () => {
  for (const r of ['EU', 'NA', 'AS', 'AF', 'SA']) at(seedLivePeer({ eligible: 144 }), r);
  at(seedLivePeer({ eligible: 144, first: 50, trusted: true }), 'OC', 'op-au1', 'AU');
  inBook('198.18.9.1', 'OC', { operator: 'op-au2', country: 'AU' });
  const nz = inNew('198.18.9.2');
  at(nz, 'OC', 'op-nz', 'NZ');
  require('../src/lib/peer-rotation/addrbook').resetForTests();
  await step(setPeers([coreOut()]), Date.now());
  assert.equal(fill.currentTrial().address, nz);
  assert.equal(fill.currentTrial().note, 'New Zealand, a new country');
});

test('after many failed candidates in a row only one is tried at a time; a kept one or switching on starts the count over', async () => {
  peerRotation.setEnabled(true);
  setPeers([coreOut()]);
  const limits = [];
  mock.method(fill, 'settle', async () => ({ confirmed: 0, reverted: 3, left: 0, waiting: 0, gone: [] }));
  mock.method(fill, 'start', async (r, p, c, now, opts) => { limits.push(opts.maxTrials); return []; });
  const rounds = Math.ceil(peerRotation.FAILS_BEFORE_SLOWING / 3);
  for (let i = 0; i < rounds + 1; i += 1) await peerRotation.tick({ quick: true });
  assert.deepEqual(limits, [...Array(rounds - 1).fill(3), 1, 1], 'the next still starts at once, one at a time');

  fill.settle.mock.mockImplementation(async () => ({ confirmed: 1, reverted: 0, left: 0, waiting: 0, gone: [] }));
  await peerRotation.tick({ quick: true });
  assert.equal(limits.at(-1), 3);

  fill.settle.mock.mockImplementation(async () => ({ confirmed: 0, reverted: 3, left: 0, waiting: 0, gone: [] }));
  for (let i = 0; i < rounds; i += 1) await peerRotation.tick({ quick: true });
  assert.equal(limits.at(-1), 1);
  peerRotation.setEnabled(true);
  fill.settle.mock.mockImplementation(async () => ({ confirmed: 0, reverted: 0, left: 1, waiting: 0, gone: [] }));
  await peerRotation.tick({ quick: true });
  assert.equal(limits.at(-1), 3, 'switched on again');
});

// Outside review, 26.11.2026: networking switched off in Core
// (setnetworkactive false) made every manual peer look offline, and Slot Fill
// retired them.
test('with Core\'s networking switched off, an offline manual peer is not retired', async () => {
  peerRotation.setEnabled(true);
  const address = seedOfflineTrustedPeer({ address: '198.51.100.98:8333', offlineHours: 500, eligible: 500, first: 0 });
  const restore = rpc.getNetworkInfo;
  mock.method(rpc, 'getNetworkInfo', async () => ({ networkactive: false, networks: [{ name: 'ipv4', reachable: true, proxy: '' }] }));
  try {
    await peerRotation.tick();
    assert.ok(ranking().find((p) => p.address === address)?.trusted, 'still manual');
    assert.equal(peerRotation.readStatus().state, 'offline');
  } finally {
    rpc.getNetworkInfo = restore;
    peerRotation.setEnabled(false);
  }
});

test('a candidate padlocked while the pass was adding stays when the pass takes it out', async () => {
  const address = '198.51.100.99:8333';
  db.instance.prepare('INSERT INTO trusted_peer (address, label, kept, created_at) VALUES (?, NULL, 1, ?)').run(address, Date.now());
  const removed = [];
  const restore = rpc.addNode;
  mock.method(rpc, 'addNode', async (a, c) => { removed.push(`${c} ${a}`); });
  try {
    await fill.abandon(address);
    assert.ok(isManual(address), 'the padlock stands');
    assert.deepEqual(removed, []);
  } finally {
    rpc.addNode = restore;
    db.instance.prepare('DELETE FROM trusted_peer WHERE address = ?').run(address);
  }
});

// The profiler's 15-second poll read the peers a moment ago, in the same
// process: a pass starts from that list, not from a second getpeerinfo - but
// never from one read before the last pass ended (R-0312-02).
test('a pass starts from the poll\'s fresh peer list, never from one older than the last pass', async () => {
  peerRotation.setEnabled(true);
  await peerRotation.tick(); // a pass ends now: lists from before are spent
  rpc.getPeerInfo.mock.resetCalls();
  peerRotation.notePeers([], Date.now() - 60_000);
  await peerRotation.tick();
  assert.equal(rpc.getPeerInfo.mock.callCount(), 1, 'a list from before the last pass: Core is asked');
  await new Promise((r) => setTimeout(r, 5));
  rpc.getPeerInfo.mock.resetCalls();
  // Answered well after the last pass ended (past the margin).
  peerRotation.notePeers([], Date.now() + 5_000);
  await peerRotation.tick();
  assert.equal(rpc.getPeerInfo.mock.callCount(), 0, 'the poll\'s list, read after it: not asked again');
  peerRotation.setEnabled(false);
});

test('tries older than a month go in the daily maintenance too, with Slot Fill off (R-0512-04)', () => {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  db.instance.exec('DELETE FROM slot_fill_tried');
  const ins = db.instance.prepare('INSERT INTO slot_fill_tried (address, tried_at, ok) VALUES (?, ?, 0)');
  ins.run('203.0.113.120:8333', now - 31 * day);
  ins.run('203.0.113.121:8333', now - 29 * day);
  assert.equal(peerRotation.pruneTried(now), 1);
  assert.deepEqual(db.instance.prepare('SELECT address FROM slot_fill_tried').all().map((r) => r.address), ['203.0.113.121:8333']);
  db.instance.exec('DELETE FROM slot_fill_tried');
});
