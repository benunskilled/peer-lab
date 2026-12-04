'use strict';

/**
 * Central configuration. Reads the Umbrel `bitcoin` app dependency contract
 * (APP_BITCOIN_*) when present, falls back to plain env vars for local /
 * non-Umbrel development, and finally to sane localhost defaults so the
 * app also runs as an ordinary docker-compose stack outside Umbrel.
 *
 * No hardcoded container names or IPs anywhere - everything comes from env.
 */

function pick(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

const bitcoinHost = pick(process.env.BITCOIN_RPC_HOST, process.env.APP_BITCOIN_NODE_IP, '127.0.0.1');
const bitcoinRpcPort = pick(process.env.BITCOIN_RPC_PORT, process.env.APP_BITCOIN_RPC_PORT, '8332');
const bitcoinRpcUser = pick(process.env.BITCOIN_RPC_USER, process.env.APP_BITCOIN_RPC_USER, '');
const bitcoinRpcPass = pick(process.env.BITCOIN_RPC_PASS, process.env.APP_BITCOIN_RPC_PASS, '');

const zmqExplicit = process.env.BITCOIN_ZMQ_HASHBLOCK_URL;
const zmqHost = pick(process.env.BITCOIN_ZMQ_HOST, process.env.APP_BITCOIN_NODE_IP, bitcoinHost);
const zmqPort = pick(process.env.BITCOIN_ZMQ_HASHBLOCK_PORT, process.env.APP_BITCOIN_ZMQ_HASHBLOCK_PORT, '28334');

const dataDir = pick(process.env.DATA_DIR, '/data');
const network = pick(process.env.BITCOIN_NETWORK, process.env.APP_BITCOIN_NETWORK, 'mainnet');
// The Bitcoin Node app's IPC switch (its exports.sh), off unless set.
const ipc = /^true$/i.test(pick(process.env.BITCOIN_IPC_ENABLED, process.env.APP_BITCOIN_IPC_ENABLED, 'false'));

/**
 * Which database file this Bitcoin network uses (R-0312-02 0C, 03.12.2026).
 * peerlab.db notes the network it was used with (meta 'network', db.js). It
 * stays that network's: a node that never switches never sees a second file.
 * Switched to another network, Peer Lab uses peerlab-<network>.db, so testnet
 * blocks and manual peers do not mix into mainnet's, and switching back finds
 * the old numbers again. A peerlab.db from before the note counts as the
 * network the node runs now. Only read here, never written: every process,
 * the healthcheck too, comes to the same answer.
 */
function dbName(net) {
  return `peerlab-${/^[a-z0-9]{1,16}$/.test(net) ? net : 'other'}.db`;
}
let resolvedSqlitePath = null;
function resolveSqlitePath() {
  if (process.env.SQLITE_PATH) return process.env.SQLITE_PATH;
  const base = `${dataDir}/sqlite/peerlab.db`;
  let noted = null;
  try {
    const Database = require('better-sqlite3');
    const handle = new Database(base, { readonly: true, fileMustExist: true });
    try {
      const row = handle.prepare(`SELECT value FROM meta WHERE key = 'network'`).get();
      noted = row ? row.value : null;
    } finally {
      handle.close();
    }
  } catch {
    // No file yet, or no meta table yet: a new database, this network's.
  }
  return noted == null || noted === network ? base : `${dataDir}/sqlite/${dbName(network)}`;
}

module.exports = {
  // The app's own app_proxy container on umbrelOS 1.x
  // (<app-id>_app_proxy_1): writes are taken from there and from the
  // Docker gateway, where umbrelOS 2.x's proxy connects from. See
  // lib/write-source.js.
  trustedProxyHost: pick(process.env.TRUSTED_PROXY_HOST, ''),
  bitcoin: {
    // An IPv6 literal goes in brackets, in either spelling it is given.
    rpcUrl: `http://${bitcoinHost.includes(':') && !bitcoinHost.startsWith('[') ? `[${bitcoinHost}]` : bitcoinHost}:${bitcoinRpcPort}/`,
    rpcUser: bitcoinRpcUser,
    rpcPass: bitcoinRpcPass,
    network,
    ipc,
    zmqHashBlockUrl: zmqExplicit || `tcp://${zmqHost.includes(':') && !zmqHost.startsWith('[') ? `[${zmqHost}]` : zmqHost}:${zmqPort}`,
  },
  // The database of this Bitcoin network (resolveSqlitePath), worked out once.
  get sqlitePath() {
    if (resolvedSqlitePath == null) resolvedSqlitePath = resolveSqlitePath();
    return resolvedSqlitePath;
  },
  dbName,
  dashboardPort: Number(pick(process.env.DASHBOARD_PORT, '8788')),

  // Manual peer-add: ports tried in order when the user supplies a bare IP,
  // or when "Add as Manual" re-probes an existing peer's host (this matters
  // most for inbound peers, whose getpeerinfo address is their ephemeral
  // outbound source port, not the port their node actually listens on).
  // Off mainnet the network's own default port, the one Core fills in too
  // (address.js DEFAULT_PORTS) - 8333 never answers on testnet (review before
  // 1.0.0).
  manualPeerPorts: network === 'mainnet' || network === 'main' ? [8333, 9333]
    : [require('./address').DEFAULT_PORTS[network] || 8333],

  // Bitcoin Core only actively maintains a limited number of simultaneous
  // "manual" (addnode) connections - MAX_ADDNODE_CONNECTIONS in its own
  // net.h, 8. We mirror that cap so we never try to addnode more than Core
  // will actually hold open at once. Note this is a pool of its own, not a
  // share of Core's automatic outbound slots.
  maxManualPeers: Number(pick(process.env.MAX_MANUAL_PEERS, '8')),

  // How many blocks a peer keeps its new manual slot for before anyone may
  // take it away. Counted from the moment it entered the manual set, not over
  // its lifetime: the two are the same thing only for a peer that has never
  // been seen before, and the difference is what let a promoted peer lose its
  // slot ten minutes later on a real node. It had 900 blocks of history, so by
  // the lifetime reading its grace had elapsed before it ever held the slot.
  //
  // Without any grace Slot Fill eats itself: a peer that has just taken a
  // slot has almost no recent record yet, so it reads as the weakest of the
  // eight and is evicted by anyone with a longer history - which puts it back
  // in the candidate pool, where that history counts again and wins the slot
  // straight back. Seen in the wild as two peers swapping every ten minutes
  // for hours, each swap a real disconnect and a real addnode.
  //
  // This protects only against eviction by a better peer. It deliberately does
  // NOT hold a slot for a peer that never connects - retireOfflineManualPeers
  // still frees that one on the offline grace below.
  newManualGraceBlocks: Number(pick(process.env.NEW_MANUAL_PEER_GRACE_BLOCKS, '50')),

  // How many manual peers one region (a continent) should hold while another
  // region has a candidate - see peer-rotation/spread.js. One: six regions
  // for the slots, and a region with no candidate lends its slot until one
  // turns up.
  manualPerRegion: Number(pick(process.env.MANUAL_PER_REGION, '1')),

  // How long a manual peer may stay offline before the slot fill gives its
  // slot to someone else (peer-rotation/rules.js, offlineGraceMs): an hour for
  // a peer that has never delivered a block first, a day for one that has.
  offlineGraceHours: Number(pick(process.env.OFFLINE_GRACE_HOURS, '1')),
  offlineGraceDeliveredHours: Number(pick(process.env.OFFLINE_GRACE_DELIVERED_HOURS, '24')),

  // How long a relay race stays "open" for late stratum-style bookkeeping
  // is not needed here (relay races resolve synchronously on ZMQ), but the
  // stratum race timeout window (ms) a pool has to report a new prevhash
  // before it is scored as a miss for that race.
  stratumRaceTimeoutMs: Number(pick(process.env.STRATUM_RACE_TIMEOUT_MS, '8000')),

  // Idle-socket timeout for stratum pool connections - a LAST-RESORT
  // backstop, not the primary way a dead connection is noticed (see
  // setKeepAlive in stratum-client.js for that). TCP keepalive stays the fast
  // path, minutes rather than hours; this only has to be long enough that a
  // genuinely quiet network never causes a reconnect, because a spurious
  // reconnect costs a false miss.
  //
  // Six hours, and the note that used to justify it was wrong. It said this
  // node had been observed going over 120 minutes between blocks more than
  // once, and that the arithmetic was therefore being overridden in favour of
  // what had actually been seen. The database it described is gone - the app
  // has been reinstalled since - and the one there is now says something else:
  // across 2,205 gaps the longest is 78 minutes and none reaches two hours.
  // The record for the whole network since 2009 is 2h19m, set on 1 July 2021
  // during the Chinese mining ban. A single node seeing 120 minutes twice is
  // not something that happened.
  //
  // What almost certainly did happen is that the app itself was not running -
  // a hung update, or the stalled ZMQ subscription that dashboard-server.js
  // now watches for. Both leave the same hole in the record, and neither has
  // anything to do with how fast blocks were arriving.
  //
  // Six hours stands anyway, on a better argument: this is a backstop with no
  // cost to being generous, it is more than twice the network's all-time
  // record, and the thing it guards against - a false miss written into the
  // pool statistics - is the one error in this file that nothing later can
  // correct.
  stratumIdleTimeoutMs: Number(pick(process.env.STRATUM_IDLE_TIMEOUT_MS, String(6 * 60 * 60 * 1000))),

  // Username sent with mining.authorize - many solo-mining stratum servers
  // (ckpool-solo in particular, which GoBrrr Pool and most public solo
  // pools run) validate this as a real Bitcoin address (since solo payouts
  // go directly to whoever finds the block) and simply never broadcast
  // mining.notify to a connection that fails authorize. We never submit
  // shares, so the address doesn't need to be ours - this is a well-known,
  // valid, real "eater/burn" address used exactly for this kind of
  // placeholder purpose. The worker-name suffix is a plain .worker1, so the
  // login does not name the app.
  stratumAuthorizeAddress: pick(process.env.STRATUM_AUTHORIZE_ADDRESS, '1BitcoinEaterAddressDontSendf59kuE'),

  // Peer snapshot poll interval for the peer-profiler (session bookkeeping,
  // not block timing - the relay-profiler never polls).
  peerPollIntervalMs: Number(pick(process.env.PEER_POLL_INTERVAL_MS, '15000')),

  // Docker can only hand an inbound IPv6 connection to our IPv4-only
  // container by relaying it through docker-proxy (a real userspace TCP
  // relay, not plain NAT) - and that relay re-originates the connection
  // from the Docker bridge gateway, so Core's own getpeerinfo sees the
  // peer's "addr" as this local gateway (with a throwaway port), not the
  // peer's real IPv6. This is a Docker networking limitation, not
  // something fixable from inside this app's own containers - the actual
  // fix (disabling Docker's userland-proxy) is a host-wide daemon setting
  // that restarts every app's networking, well outside this app's scope.
  // Umbrel's convention for this gateway is 10.21.0.1; configurable in case
  // a given install's Docker network differs.
  dockerProxyMaskedAddressHost: pick(process.env.DOCKER_PROXY_MASKED_HOST, '10.21.0.1'),

  // Every Umbrel app container shares the same internal Docker network, so
  // a peer whose address falls in this range isn't an external node at
  // all - it's a sibling app on the same host talking to Bitcoin Core's P2P
  // port directly (electrs and mempool's own indexer both do this to sync).
  // Distinct from dockerProxyMaskedAddressHost above: that one specific
  // address masks a genuine EXTERNAL peer whose real address Core never
  // learned; everything else in this range is a real, local, non-external
  // connection whose address is perfectly accurate, just not "a peer" in
  // any useful sense - nothing to add manually or disconnect on purpose.
  umbrelInternalNetworkCidr: pick(process.env.UMBREL_INTERNAL_NETWORK_CIDR, '10.21.0.0/16'),

  // relay_race/relay_observation IS the long-term peer-ranking data this
  // app exists to build up - First/Eligible/First% is computed across ALL
  // of it, unfiltered by age. Every block (relay_race) and every First row
  // are kept for good. A peer's row for a block it did not deliver first goes
  // after this many days (03.12.2026): one per connected peer per block was
  // about 1.5 GB a year at 200 peers (R-0312-02 3A). The lifetime counts it
  // made up stay - the database's delete trigger leaves them alone for a
  // block older than the retention (db.js) - and so does the block's number
  // of peers (relay_race.peers_n).
  relayObservationRetentionDays: Number(pick(process.env.RELAY_OBSERVATION_RETENTION_DAYS, '90')),

  // Stratum pool history (win%/avg latency) is the same kind of long-term
  // ranking data for the Stratum Race feature, kept far longer than the
  // peer-session data below - it's inherently small (a handful of pools)
  // and exists specifically to answer "which pool wins over months".
  //
  // A year, because it turned out to be cheap: measured on a real node it is
  // about 1,500 rows a day across a race and its observations - some 0.1 MB,
  // so 36 MB for the full year. The peer tables cost that in a month.
  stratumHistoryRetentionDays: Number(pick(process.env.STRATUM_HISTORY_RETENTION_DAYS, '365')),

  // A peer that has EVER appeared in relay_observation (i.e. was actually
  // connected at the moment a block landed, at least once) is one of the
  // relatively few long-lived connections the ranking is actually about -
  // its peer row and full session history are never pruned, no matter how
  // old, same as a manually trusted peer. Everything else - crawler bots,
  // one-off inbound probes, feelers and addr-fetch connections that came
  // and went without ever once being around for a block - has no
  // analytical value here. Bitcoin Core's P2P layer churns through
  // thousands of these; keeping their session history for months was the
  // actual source of unbounded growth, not the real ranking data, so they
  // get a much shorter window.
  feelerPeerRetentionDays: Number(pick(process.env.FEELER_PEER_RETENTION_DAYS, '14')),
  // A peer that was around for blocks but never delivered one first, is not
  // manual, and has not been seen for this long: its rows only take
  // space. Most inbound connections end up here - one row each, kept forever,
  // was the bulk of the database on a node with an open port. Removing them
  // changes nobody else's record: they never took a first from anyone.
  neverFirstPeerRetentionDays: Number(pick(process.env.NEVER_FIRST_PEER_RETENTION_DAYS, '30')),
  // How often gathered traffic is written: hourly, 24 small writes a day.
  // A crash loses at most this much traffic, and nothing else.
  trafficFlushMs: Number(pick(process.env.TRAFFIC_FLUSH_MS, '3600000')),

  logLevel: pick(process.env.LOG_LEVEL, 'info'),
};

// Every number above came through Number(), which turns a typo into NaN rather
// than into an error - and NaN never throws, it just makes timers fire flat out
// and comparisons come out false while the app looks like it is running. So the
// whole set is checked here, once, and a bad value stops the process with a
// message naming the variable instead of starting something that quietly does
// nothing correct. See validate-config.js for the rules.
require('./validate-config').assertConfig(module.exports);
