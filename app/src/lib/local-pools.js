'use strict';

const dns = require('dns');

/**
 * The solo pool apps in the Umbrel app store, and which of them are installed
 * on this Umbrel.
 *
 * A local pool app is not reachable at umbrel.local, and the port a miner on
 * the LAN connects to is the app's externally-published port, not its internal
 * one. Peer Lab is a container on the same network as the pool, so it needs
 * the pool's container name (<app-id>_<service>_1) and the port the stratum
 * server listens on inside its container.
 *
 * Those two numbers are not always the same. GoBrrr and Bassin both run ckpool
 * on container-internal 3333 and publish it under a different number (21420
 * and 3456), so only 3333 works from in here. Public Pool (2018), DATUM (23334)
 * and Pogolo (5661) publish their stratum port unchanged. Checked against the
 * docker-compose.yml of each app in getumbrel/umbrel-apps, 09.10.2026.
 * Only GoBrrr has raced on the node this was written for (3,339 races by
 * 09.10.2026); the other four are taken from those files and have not yet been
 * raced against a running instance (DATUM may only send jobs once it is set up
 * for OCEAN).
 */
// published: the app's Stratum port on the Umbrel's own address, for a pool
// added by hand under that address (Bassin "3456:3333" in umbrel-apps
// bassin/docker-compose.yml, 03.12.2026). Bassin's alone: 3456 is its own
// number, while 2018 or 23334 on another machine in the LAN would be that
// machine's Public Pool or DATUM, built from another node (review).
// path: how the app hears of a new block in its Umbrel setup (R-1212-01,
// checked against umbrel-apps and each app's source, 12.12.2026): GoBrrr and
// Pogolo get ZMQ; Bassin IPC when the Bitcoin Node app has it on, else ZMQ;
// Public Pool gets no ZMQ and asks every 500 ms (bitcoin-rpc.service.ts);
// DATUM gets no block notification and asks every second (its fallback
// poller, datum_blocktemplates.c).
const LOCAL_POOLS = [
  { key: 'gobrrr', label: 'GoBrrr', host: 'gobrrr-pool_ckpool_1', port: 3333, path: 'zmq' },
  { key: 'bassin', label: 'Bassin', host: 'bassin_ckpool_1', port: 3333, published: [3456], path: 'ipc-or-zmq' },
  { key: 'public-pool', label: 'Public Pool', host: 'public-pool_server_1', port: 2018, path: 'poll-0.5' },
  { key: 'datum', label: 'DATUM', host: 'datum_datum_1', port: 23334, path: 'poll-1' },
  { key: 'pogolo', label: 'Pogolo', host: 'pogolo_pogolo_1', port: 5661, path: 'zmq' },
];

/**
 * Whether a pool app is installed is a name lookup, nothing more: Docker's DNS
 * answers for a running container's name. A name it does not know (an app that
 * is not installed) may be passed on to the Umbrel's own resolver, so the
 * lookup can leave the Umbrel; it carries only the container name. No
 * connection is opened to the pool - that only happens once the user has added
 * it and Stratum Race is on. The dashboard only asks while Stratum Race is on.
 *
 * Asked at most every five minutes: a pool app is installed or removed by
 * hand, and the dashboard polls far more often.
 */
const RECHECK_MS = 5 * 60 * 1000;
// None found: asked again soon at first, then as seldom as above. Right after
// an install the first lookup came back empty and "✓ found" took five
// minutes (11.12.2026); asking every half minute for good would send the five
// names upstream all day on an Umbrel with no pool app. Starts over when the
// race is switched on (restart()).
const RECHECK_EMPTY_STEPS_MS = [10_000, 20_000, 40_000, 80_000];
const TIMEOUT_MS = 2000;

let lookup = (host) => dns.promises.lookup(host);
let checkedAtMs = 0;
let emptyLooks = 0;
let found = new Set();
let inFlight = null;

function resolves(host) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), TIMEOUT_MS);
    lookup(host).then(
      () => { clearTimeout(timer); resolve(true); },
      () => { clearTimeout(timer); resolve(false); },
    );
  });
}

async function check() {
  const answers = await Promise.all(LOCAL_POOLS.map((p) => resolves(p.host)));
  return new Set(LOCAL_POOLS.filter((_, i) => answers[i]).map((p) => p.key));
}

/** Keys of the pool apps that answer on this Umbrel, from cache when fresh. */
async function installed() {
  if (inFlight) return inFlight;
  const wait = found.size ? RECHECK_MS : (RECHECK_EMPTY_STEPS_MS[emptyLooks - 1] ?? RECHECK_MS);
  if (checkedAtMs && Date.now() - checkedAtMs < wait) return found;
  inFlight = check().then((keys) => {
    found = keys;
    emptyLooks = keys.size ? 0 : emptyLooks + 1;
    checkedAtMs = Date.now();
    inFlight = null;
    return keys;
  });
  return inFlight;
}

/**
 * Every known pool app with two flags: installed on this Umbrel, and already
 * among the user's pools (same host and port). The dashboard shows all of
 * them as quick-fill buttons and marks the installed ones not added yet.
 * look: false gives the same list with none found, asking nothing.
 */
async function list(configuredPools, { look = true } = {}) {
  // With the race off, no name is looked up: an unknown internal name can end
  // up at the DNS server upstream, and nothing here is used then (R-0512-04).
  const keys = look ? await installed() : new Set();
  const added = new Set(configuredPools.map((p) => `${String(p.host).toLowerCase()}:${Number(p.port)}`));
  return LOCAL_POOLS.map((p) => ({
    ...p,
    installed: keys.has(p.key),
    added: added.has(`${p.host}:${p.port}`),
  }));
}

/** The race was switched on: look now, and soon again while none is found. */
function restart() {
  checkedAtMs = 0;
  emptyLooks = 0;
}

/** For tests: replace the name lookup and forget the cache. */
function _setLookup(fn) {
  lookup = fn;
  checkedAtMs = 0;
  emptyLooks = 0;
  found = new Set();
  inFlight = null;
}

// Which pool app of this Umbrel a pool in the race is: by its container name,
// or added by hand under the Umbrel's address and the port the app publishes
// there (isLocal: stratum-auto's isLocalHost). Null for any other pool - one
// on another machine may build its work from another node, so nothing about
// this node's templates is said for it.
function umbrelPool(pool, isLocal) {
  const host = String(pool.host || '').toLowerCase();
  return LOCAL_POOLS.find((l) => host === l.host)
    || LOCAL_POOLS.find((l) => (l.published || []).includes(Number(pool.port)) && isLocal(pool.host))
    || null;
}

// How this Umbrel's pool app hears of a new block: 'ipc', 'zmq', 'poll-0.5'
// or 'poll-1'; null for any other pool. For Bassin, what its own log says
// (bassinSeen, lib/bassin-log.js) before the IPC switch: 'zmq-missed' when
// the switch is on and Bassin still took ZMQ (started before Core's socket).
function blockPath(pool, isLocal, ipcOn, bassinSeen = null) {
  const l = umbrelPool(pool, isLocal);
  if (!l) return null;
  if (l.path !== 'ipc-or-zmq') return l.path;
  if (bassinSeen === 'ipc') return 'ipc';
  if (bassinSeen === 'zmq') return ipcOn ? 'zmq-missed' : 'zmq';
  return ipcOn ? 'ipc' : 'zmq';
}

module.exports = { LOCAL_POOLS, RECHECK_MS, RECHECK_EMPTY_STEPS_MS, list, installed, restart, umbrelPool, blockPath, _setLookup };
