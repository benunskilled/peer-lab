'use strict';

const net = require('net');

/**
 * Dashboard - HTTP API + static frontend. Read-only status/ranking data
 * comes straight from SQLite (written by the other three processes);
 * actions (trust/manual-add/disconnect/pool management) call Bitcoin RPC
 * or write small config rows directly. Nothing here touches block timing -
 * this process is purely the operator-facing surface.
 *
 * It does subscribe to Core's `pubhashblock` ZMQ topic, but only to push a
 * "new block" event to connected browsers (see /api/events). That is a
 * separate socket in a separate process from the relay profiler's, so it
 * cannot affect what the profiler measures.
 */

const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');

const config = require('./lib/config');
const db = require('./lib/db');
const rpc = require('./lib/rpc');
const queries = require('./lib/queries');
const stratumLive = require('./lib/stratum-live');
const peerSync = require('./lib/peer-sync');
const peersService = require('./lib/peers-service');
const { proxyPeers } = require('./lib/peers-proxy');
const localPools = require('./lib/local-pools');
const poolCatalog = require('./lib/pool-catalog');
const health = require('./lib/health');
const processGuard = require('./lib/process-guard');
const hashblock = require('./lib/hashblock-subscriber');
const { validatePool } = require('./lib/validate');
const { manualAddPeer, probePeer, hostFromAddress } = require('./lib/manual-peer');
const { addressKey, ipv4HostFromAddress, ipv4InCidr } = require('./lib/address');
const peerRotation = require('./lib/peer-rotation');
const { pickedRegions, setPickedRegions } = require('./lib/peer-rotation/picks');
const { whereOf } = require('./lib/queries/ranking-row');
const stratumRace = require('./lib/stratum-race-toggle');
const stratumAuto = require('./lib/stratum-auto');
const feeAdvice = require('./lib/fee-advice');
const logger = require('./lib/logger').make('dashboard');
const { makeWriteSource } = require('./lib/write-source');

// /api/storage, below.
const STORAGE_CACHE_MS = 60 * 1000;
let storageCache = null;

// let, not const: a test swaps in its own check, because every request in a
// test comes from loopback, which the real one always lets through.
let writeAllowedFrom = makeWriteSource({ host: config.trustedProxyHost });

const PUBLIC_DIR = path.join(__dirname, 'dashboard', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

// How stale a worker's heartbeat may get before the dashboard reports it as
// unhealthy. All three write one every 30s (see lib/health.js), so these are
// generous multiples of that - a single missed beat under load is not a
// fault, three in a row is.
const SERVICE_STALE_MS = {
  'peer-profiler': 120_000,
  'relay-profiler': 120_000,
  'stratum-race': 120_000,
};

// Sent on every response this process makes - the JSON API, the static files
// and the event stream alike.
//
// The policy is character for character the one the peers service sends with
// its scripts (its main.go): the page loads from both, and a rule that holds
// for one and not the other is a rule nobody can reason about.
//
// The page satisfies it as it stands. index.html has no inline <script>, no
// <style> block, no style="" attribute and no inline event handler - every
// click goes through a delegated listener in app.js keyed on data-action - so
// neither 'unsafe-inline' nor a nonce is needed for scripts or styles.
// Everything it loads (app.js, style.css, favicon.png) is same-origin, the
// stylesheet references no url(), and every request the page makes - fetch to
// /api/*, the EventSource on /api/events - is same-origin too.
//
// No CORS headers: nothing reads this API from another origin. The peers
// service polls /api/blocks/latest from its own Go process, container to container, where
// the browser's origin rules never enter into it.
//
// X-Frame-Options as well as frame-ancestors - the CSP directive is the one
// that counts on anything current, the header covers whatever older proxy or
// browser sits between this and the operator.
const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer',
};

// The ranking runs to a few hundred kB of JSON and comes again every 20 s;
// gzip makes it a tenth of that, which counts on a phone away from home.
// Small answers are not worth it, and images are packed already. The event
// stream never comes through here: gzip would hold each event back until a
// block of output was full.
const GZIP_MIN_BYTES = 1024;

// "gzip" with a weight above zero, or "*" when gzip is not named at all:
// "gzip;q=0" means never (review G9, 15.11.2026: any "gzip" in the header
// counted). The same cases are tested for the peers service (main.go).
function acceptsGzip(header) {
  let gzipQ = -1;
  let starQ = -1;
  for (const part of String(header || '').split(',')) {
    const [name, ...params] = part.split(';').map((x) => x.trim());
    let q = 1;
    for (const p of params) {
      const [k, v] = p.split('=').map((x) => x.trim());
      if (k.toLowerCase() === 'q') q = Number.isFinite(Number(v)) && v !== '' ? Number(v) : 0;
    }
    if (name.toLowerCase() === 'gzip') gzipQ = q;
    else if (name === '*') starQ = q;
  }
  return gzipQ >= 0 ? gzipQ > 0 : starQ > 0;
}

// body: a string or Buffer, or a static file's cache entry ({ data, gz }),
// whose compressed copy is made once and kept.
function sendBody(res, status, headers, body) {
  const cached = body && Buffer.isBuffer(body.data) ? body : null;
  let out = cached ? cached.data : Buffer.from(body);
  const extra = { Vary: 'Accept-Encoding' };
  const takesGzip = acceptsGzip(res.req?.headers['accept-encoding']);
  let packed = false;
  if (takesGzip && out.length >= GZIP_MIN_BYTES && !/^image\/(png|jpeg|webp)/.test(headers['Content-Type'])) {
    if (cached) out = cached.gz || (cached.gz = zlib.gzipSync(out));
    else out = zlib.gzipSync(out);
    extra['Content-Encoding'] = 'gzip';
    packed = true;
  }
  // A static file carries a tag of its content, so "no-cache" can answer a
  // reload with 304 and no body: without one, every reload fetched the whole
  // page again, about 200 kB packed (review 14.12.2026). The packed copy has a
  // tag of its own, as its bytes differ.
  if (cached && status === 200) {
    const etag = `"${cached.etag}${packed ? '-gz' : ''}"`;
    extra.ETag = etag;
    const asked = String(res.req?.headers['if-none-match'] || '');
    if (asked && asked.split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) {
      res.writeHead(304, { ...headers, ...extra });
      res.end();
      return;
    }
  }
  res.writeHead(status, { ...headers, ...extra, 'Content-Length': out.length });
  res.end(out);
}

// How many pools may race at once: each one is a socket held open and a row
// per block. Paused pools (enabled 0) and unticked ones (chosen 0, see the
// list below) keep their rows and their history, and do not count;
// the rows themselves are bounded too, at the public list plus this many.
const MAX_POOLS = 20;
const MAX_POOL_ROWS = poolCatalog.size + MAX_POOLS;
const enabledPools = () => db.instance.prepare('SELECT COUNT(*) AS n FROM stratum_pool WHERE enabled = 1').get().n;
// Rows in the table: a removed or unticked one (chosen 0) is only kept for its
// numbers and goes with them, so it takes no place here - Remove frees one.
// While "Find your fastest pool" runs, and until its result is taken, the
// pools are the run's: the owner watches (28.11.2026).
const AUTO_LOCKED = 'Find your fastest pool is on - switch it off to change pools';
const poolRows = () => db.instance.prepare('SELECT COUNT(*) AS n FROM stratum_pool WHERE chosen = 1').get().n;

function sendJson(res, status, data) {
  // Peer addresses and labels: kept by no browser cache or proxy (R-0512-04).
  sendBody(res, status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, JSON.stringify(data));
}

/**
 * The `address` field the peer write endpoints act on.
 *
 * Truthiness was the whole check, and everything that got past it failed in a
 * different way, none of them good.
 *
 * `{"address": 3}` on /api/peers/disconnect is the serious one. It is not a
 * malformed address, it is a different command: rpc.disconnectNode routes a
 * number as Core's numeric peer id (Core's disconnectnode takes either), so it
 * disconnects whatever session Core currently calls peer 3 - a session nobody
 * selected, which the page need never have shown, and which the reply then
 * reports as `{"ok": true}`.
 *
 * On the other two the same number binds happily into a TEXT comparison,
 * matches nothing, and untrust answers 200 for a peer it did not untrust. A
 * boolean or an object does not bind at all: better-sqlite3 throws and the
 * caller gets a bare 500 for what was only ever a badly typed field.
 *
 * Missing stays 400 ("you left it out"); present but not a string is 422
 * ("you sent the wrong kind of thing"), which is the distinction the dashboard
 * already makes for the probe/add routes.
 */
function readAddress(res, address) {
  if (address === undefined || address === null || address === '') {
    sendJson(res, 400, { error: 'address required' });
    return null;
  }
  if (typeof address !== 'string' || address.trim() === '') {
    sendJson(res, 422, {
      error: `address must be a string like "203.0.113.50:8333", not ${typeof address}`,
    });
    return null;
  }
  return address;
}

// Bodies read at once, at most (R-1012-02): each may hold up to 1 MB until it
// is parsed. The page sends one at a time; past this many it is told to wait.
const MAX_BODIES = 8;
let bodiesOpen = 0;

function readBody(req) {
  if (bodiesOpen >= MAX_BODIES) {
    req.resume(); // read and dropped, so the answer arrives intact
    return Promise.reject(new Error('too many requests'));
  }
  bodiesOpen += 1;
  let released = false;
  const release = () => { if (!released) { released = true; bodiesOpen -= 1; } };
  req.once('close', release);
  return new Promise((resolve, reject) => {
    req.once('end', release);
    req.once('error', release);
    // Bytes first, text at the end: a chunk can end in the middle of a
    // multi-byte character, which decoding each chunk on its own would break.
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      // The rest is read and dropped, so the answer arrives intact - a
      // socket closed with unread data resets, and the reset can take the
      // answer with it. Past 16 MB it is closed regardless.
      if (tooLarge) {
        if (size > 16_000_000) req.destroy();
        return;
      }
      if (size > 1_000_000) {
        // Not cut off here: cutting it left the caller with a dropped
        // connection and no word why (15.11.2026). The answer (413, below)
        // goes out, the rest is read and dropped, and the connection stays
        // usable.
        tooLarge = true;
        chunks.length = 0;
        reject(new Error('body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      let body;
      try {
        body = JSON.parse(raw);
      } catch (err) {
        reject(new Error('invalid JSON body'));
        return;
      }
      // Every route reads fields off an object: null, a number or a list
      // would only fail later, as a 500.
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        reject(new Error('invalid JSON body'));
        return;
      }
      resolve(body);
    });
    req.on('error', reject);
  });
}

/**
 * Whether a write may come in at all - answered before its body is read.
 *
 * The dashboard has no login of its own; the Umbrel session cookie in front of
 * it is the only thing between this API and anyone, and a browser sends that
 * cookie with a request another site makes it send. readBody parses whatever
 * arrives as JSON, so an HTML form posting `{"scope":"peers","x":"=` + `"}` as
 * text/plain could reset the measurements, disconnect peers or flip the
 * Slot Fill switch from any page the operator happened to open.
 *
 * Two rules, either of which stops that on its own:
 *
 *   - The body must be declared application/json. A form cannot say that, and
 *     a script on another origin that does is held for a CORS preflight, which
 *     this server never answers.
 *   - The request must come from this page. Sec-Fetch-Site is set by the
 *     browser and cannot be forged by a page; where a browser does not send it,
 *     the Origin must name the host the request was addressed to - or, behind
 *     Umbrel's app proxy, the host it was forwarded for.
 *
 * A request with neither header is refused: every browser sends one of them
 * on a write, so that is curl or a script on the node. Umbrel's proxy says
 * nothing to the app about who logged in, and the address a write comes from
 * also lets the host's own processes through (writeAllowedFrom), so this is
 * what turns away a plain script there. One that sets the headers itself
 * still gets in; that needs a proof per request from Umbrel's gateway.
 *
 * Returns null when the write may proceed, otherwise [status, message].
 */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// The app's own services carry PEERS_TOKEN (the peers service asks for the
// block card with it). Compared in constant time; no token set, no pass.
let lastRefusedReadLogAt = 0;
let lastRefusedWriteLogAt = 0;
let refusedWritesSinceLog = 0;

function hasAppToken(req) {
  const want = process.env.PEERS_TOKEN;
  const got = req.headers['x-peer-lab-token'];
  if (!want || typeof got !== 'string') return false;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function refuseWrite(req) {
  if (!WRITE_METHODS.has(req.method)) return null;
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') {
    return [415, 'writes must be sent as application/json'];
  }
  const site = req.headers['sec-fetch-site'];
  if (site) {
    return site === 'same-origin' || site === 'none' ? null : [403, 'cross-site requests are not accepted'];
  }
  const origin = req.headers.origin;
  if (!origin) return [403, 'writes are only accepted from the app\'s own page'];
  let originHost;
  try {
    originHost = new URL(origin).host;
  } catch {
    return [403, 'cross-site requests are not accepted'];
  }
  const hosts = [req.headers.host, ...String(req.headers['x-forwarded-host'] || '').split(',')]
    .map((h) => (h || '').trim())
    .filter(Boolean);
  return hosts.includes(originHost) ? null : [403, 'cross-site requests are not accepted'];
}

// The page's files, read once and compressed once (R-1012-02): gzipSync on
// every request held up the thread that answers the API and the event
// streams. Kept while the file's time and size stay the same, so a local
// run still picks up an edit.
const staticCache = new Map(); // filePath -> { mtimeMs, size, data, gz }
function staticFile(filePath, done) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) return done(err || new Error('not a file'));
    const hit = staticCache.get(filePath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return done(null, hit);
    fs.readFile(filePath, (readErr, data) => {
      if (readErr) return done(readErr);
      const etag = crypto.createHash('sha256').update(data).digest('base64url').slice(0, 22);
      const entry = { mtimeMs: st.mtimeMs, size: st.size, data, gz: null, etag };
      staticCache.set(filePath, entry);
      done(null, entry);
    });
  });
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  // With the separator: a sibling folder named like "public-old" is not inside.
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS).end();
    return;
  }
  staticFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' }).end('not found');
      return;
    }
    const ext = path.extname(filePath);
    sendBody(res, 200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // Without an explicit directive, browsers apply heuristic caching to
      // these responses and can keep serving a stale index.html/app.js for
      // a long time after an app update - exactly what made the new "Show
      // all" button invisible until a hard refresh. no-cache forces a
      // conditional revalidation on every load instead (cheap for a small
      // self-hosted dashboard), so updates show up on a normal reload.
      'Cache-Control': 'no-cache',
    }, data);
  });
}

// ---------------------------------------------------------------------------
// Live block events (Server-Sent Events)
//
// Replaces a 5-second poll of /api/blocks/latest - 720 requests an hour to
// catch an event that happens roughly six times an hour, and which still
// arrived up to five seconds late. The block wave is now driven by the same
// ZMQ notification Core sends the relay profiler, so it is both cheaper and
// visibly more immediate.
// ---------------------------------------------------------------------------

const sseClients = new Set();
// Core publishes the hash the moment the block is connected; the relay
// profiler writes its race row microseconds later, in a different process.
// Waiting briefly before reading means the payload carries the finished race
// (including which peer was first) rather than the previous one.
// What the page reads of a ranking row, and nothing else. The peer list
// itself (place, client, ping, kind) comes from the peers service; this adds
// only what the dashboard alone knows - blocks delivered first, the manual
// slots, the padlock, Slot Fill's trial. The rest of a row is Slot Fill's
// business and stays on the server, which halves the answer. A flag that is
// false and a value that is unknown are left out: the page reads both as no.
const PAGE_FIELDS = ['address', 'where', 'client', 'status', 'live', 'trusted', 'kept',
  'first', 'eligible', 'sessionsCount', 'offlineSinceMs', 'hb', 'hbFrom',
  'localUmbrelPeer', 'sourceObscured', 'privateNetwork', 'offersNothing', 'otherChain', 'cannotRelay', 'misspelt',
  'kind', 'noRelay', 'lion', 'fork', 'ipFirst', 'ipEligible',
  // Who brings transactions, for the peer detail's line (21.12.2026).
  'txPolls', 'txNewPolls'];
function forThePage(row) {
  const out = {};
  for (const k of PAGE_FIELDS) {
    if (row[k] !== null && row[k] !== undefined && row[k] !== false) out[k] = row[k];
  }
  return out;
}

const BLOCK_SETTLE_MS = 750;
const POOL_SETTLE_MS = 4000;
const SSE_KEEPALIVE_MS = 25_000;
// How many event streams may be held open at once.
//
// Every one of them costs a response object kept alive for as long as its tab
// is, a keepalive timer firing every 25 seconds, and a share of the fan-out on
// each block. Nothing bounded that: /api/events accepted connections until the
// process ran out of file descriptors, and a page anyone on the LAN can open
// in a loop is all it takes.
//
// Thirty-two because this is one household's dashboard on one node. A few tabs
// on a few devices is the real maximum; thirty-two is already generous enough
// that nobody reaches it by using the app, and small enough that the timers and
// sockets behind it stay trivial.
const MAX_SSE_CLIENTS = 32;
// How long one stream is kept before the server ends it itself.
//
// A closed tab does not always reach this process: on Umbrel every request
// goes through the app proxy, and a stream whose tab is gone can stay open on
// the proxy's side with nothing at the other end. The keepalive below is still
// accepted, so the 'close' handler never runs and the slot stays taken until
// the app restarts - seen on a real node, where all 32 filled up and every
// newly opened page was refused and never saw a block wave again.
//
// Ending each stream after a while frees such a slot within minutes. A page
// that is still open loses nothing: EventSource reconnects by itself, the
// current block is replayed on connect, and the page only plays the wave for
// a block it had not seen. Overridable only so the tests need not wait.
const SSE_MAX_AGE_MS = Number(process.env.SSE_MAX_AGE_MS) || 10 * 60 * 1000;
const SSE_MAX_QUEUED_BYTES = 1024 * 1024;
// The pool a block was mined by arrives a moment after the race itself (the
// relay profiler reads the coinbase once the race is written), so the same
// race is worth sending twice: once when it lands, once when it has a name.
// Keying the dedupe on both is what lets the safety net below deliver the
// second one without sending anything else.
let lastBroadcastKey = null;

function sseBroadcast(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      // A page that stopped reading (a tab asleep, a stalled proxy) would
      // have everything queued for it in memory: past a megabyte it is cut.
      if (res.writableLength > SSE_MAX_QUEUED_BYTES) {
        sseClients.delete(res);
        res.destroy();
        continue;
      }
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

function broadcastLatestBlock() {
  let race;
  try {
    race = queries.latestBlock();
  } catch (err) {
    logger.warn('could not read latest block for event stream', { error: err.message });
    return;
  }
  if (!race) return;
  const key = `${race.id}:${race.poolSource || ''}`;
  if (key === lastBroadcastKey) return;
  lastBroadcastKey = key;
  sseBroadcast('block', race);
  // The race may have started before Core had the block: now that the block
  // is here, the live race can say where Core stood against it.
  broadcastLiveStratum();
}

// The Stratum race while it is still open (lib/stratum-live.js): the race
// worker leaves the pools that have reported so far in a file, this passes
// them on. Laid next to the newest block, when it is the same one, for the
// moment Core announced it.
let lastLiveKey = null;
function liveStratumPayload() {
  const snap = stratumLive.read();
  if (!snap) return null;
  let detectedAt = null;
  try {
    const race = queries.latestBlock();
    if (race && race.blockHash) {
      const page = stratumLive.forPage(snap, null);
      if (page && page.hashes.includes(String(race.blockHash).toLowerCase())) detectedAt = race.detectedAt;
    }
  } catch (err) {
    logger.debug('could not read the latest block for the live race', { error: err.message });
  }
  return stratumLive.forPage(snap, detectedAt);
}

// The worker replaces the file after every pool that reports. A stat five
// times a second, of one small file - the only way that sees a write from
// another container reliably (fs.watch does not on every volume driver).
function watchLiveStratum() {
  fs.watchFile(stratumLive.FILE, { interval: 200, persistent: false }, () => broadcastLiveStratum());
}

function broadcastLiveStratum() {
  const payload = liveStratumPayload();
  if (!payload) return;
  const key = JSON.stringify(payload);
  if (key === lastLiveKey) return;
  lastLiveKey = key;
  sseBroadcast('stratum', payload);
}

function handleEventStream(req, res) {
  // Full. Say so, and say when to come back, rather than accepting a
  // connection this process cannot afford to keep - a stream that is opened
  // and then starved looks to the page exactly like a node that stopped
  // producing blocks.
  if (sseClients.size >= MAX_SSE_CLIENTS) {
    logger.warn('refused an event stream, too many are already open', { open: sseClients.size, limit: MAX_SSE_CLIENTS });
    res.setHeader('Retry-After', '30');
    sendJson(res, 503, { error: `too many event streams open (limit ${MAX_SSE_CLIENTS}) - close a dashboard tab and reload` });
    return;
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    // Umbrel puts every app behind its own proxy; without this a proxy may
    // buffer the stream and deliver events in batches, which would defeat
    // the entire point of switching away from polling.
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  sseClients.add(res);

  // Send the current state straight away so a freshly opened dashboard shows
  // the latest block without waiting for the next one.
  try {
    const race = queries.latestBlock();
    if (race) res.write(`event: block\ndata: ${JSON.stringify(race)}\n\n`);
    const live = liveStratumPayload();
    if (live) res.write(`event: stratum\ndata: ${JSON.stringify(live)}\n\n`);
  } catch (err) {
    logger.debug('initial block event failed', { error: err.message });
  }

  const cleanup = () => {
    clearInterval(keepalive);
    clearTimeout(maxAge);
    sseClients.delete(res);
  };

  const keepalive = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {
      cleanup();
    }
  }, SSE_KEEPALIVE_MS);
  keepalive.unref?.();

  const maxAge = setTimeout(() => {
    cleanup();
    // Ended politely when it has read everything; one with data still queued
    // would hold its socket until that drained, which may be never.
    try { if (res.writableLength > 0) res.destroy(); else res.end(); } catch { /* client already gone */ }
  }, SSE_MAX_AGE_MS);
  maxAge.unref?.();

  req.on('close', cleanup);
  req.on('error', cleanup);
}

// ---------------------------------------------------------------------------

function serviceHealth() {
  const services = {};
  let allOk = true;
  for (const [service, maxAgeMs] of Object.entries(SERVICE_STALE_MS)) {
    const beat = health.read(db, service);
    const ageMs = beat ? Date.now() - beat.at : null;
    const ok = ageMs != null && ageMs <= maxAgeMs;
    if (!ok) allOk = false;
    services[service] = { ok, ageMs, ...(beat || {}), at: undefined };
  }
  return { allOk, services };
}

// How long without a single block before the ZMQ subscription is presumed
// stalled rather than merely quiet.
//
// Six hours, and the interesting part is why it is not three.
//
// Measurement first: across 2,205 gaps recorded on a live node the longest was
// 78 minutes, five were over an hour, and none reached two. Three hours looked
// like plenty. It is not, and the sample is the reason - fifteen days cannot
// see the tail of this distribution at all. A 150-minute gap would have been
// expected 0.0007 times in that sample, so finding none rules out nothing.
//
// The textbook model is no better. Treating blocks as a Poisson process at a
// constant ten minutes puts a 150-minute gap at one per sixty years. The real
// network has done better than that twice in one summer: 122 minutes on 19
// April 2021 when power cuts in Xinjiang took 45% of the hashrate off
// overnight, and 2 hours 19 minutes between blocks 689,300 and 689,301 on 1
// July 2021 during the Chinese mining ban - the longest gap since 2009. The
// model is wrong in the tail because the hashrate is not constant, and a
// difficulty period that opened with more hashrate than it closes with
// stretches every gap inside it.
//
// So three hours would sit forty minutes above the all-time record, which is
// no margin at all for a warning that must not cry wolf - least of all during
// exactly the sort of network-wide event that produces those gaps, when the
// operator has enough to think about. Six hours is more than twice the record.
// It matches the stratum idle backstop below, for the same reason, and the
// extra three hours cost nothing: this is a fault that lasts until somebody
// notices it, so finding it the same day is the whole win.
//
// It has to be this blunt because nothing better exists. zmq's connect() is
// not a connection (see hashblock-subscriber.js), so a subscription pointed at
// a dead port reports itself as connected indefinitely. Blocks arriving is the
// only evidence there is.
const ZMQ_STALL_MS = 6 * 60 * 60 * 1000;

/**
 * Is the relay profiler still hearing from Core?
 *
 * Separate from the heartbeat, which only says the process is alive - and it
 * is: it is sitting on a socket that will never speak again, writing "I am
 * well" every thirty seconds. Nothing is recorded, the tables stop growing,
 * and every other indicator on the page looks normal.
 *
 * `since` is the last block if there has been one, and otherwise when the
 * subscription started, so an install whose ZMQ was never reachable at all is
 * caught by the same rule instead of sitting at null forever.
 */
function zmqHealth(services) {
  const beat = services['relay-profiler'];
  if (!beat || !beat.ok) return null;   // a dead worker is already being reported
  const since = beat.lastBlockAtMs ?? beat.subscribedAtMs;
  if (typeof since !== 'number') return null;   // an older worker that does not report it
  const quietMs = Date.now() - since;
  return {
    ok: quietMs <= ZMQ_STALL_MS,
    quietMs,
    everReceived: typeof beat.lastBlockAtMs === 'number',
  };
}

// How far Core's clock may sit from this app's before it is worth saying so.
//
// Two seconds, set against the 2.5 the attribution window allows - so the
// warning arrives while attribution still mostly works rather than after it
// has stopped. Not lower, because an HTTP date is whole seconds and the
// estimate carries about a second of uncertainty of its own; a threshold at
// one second would be reporting its own rounding.
//
// The whole question only exists for a Core on another machine. Two processes
// on one host read one clock, so this is nought by construction on Umbrel.
const CLOCK_OFFSET_WARN_MS = 2000;

/**
 * Whether the two clocks agree, read from the Date header Core puts on every
 * RPC response (see rpc.js).
 *
 * Deliberately separate from the attribution check. That one says "nothing is
 * being credited", which is the damage, and can only speak once three blocks
 * have gone by. This says "the clocks are four seconds apart", which is the
 * cause, and it can say it on the first call - before First % has had a chance
 * to stick at zero.
 */
function clockHealth() {
  const reading = rpc.clockOffset();
  if (!reading) return null;
  return {
    ok: Math.abs(reading.offsetMs) < CLOCK_OFFSET_WARN_MS,
    offsetMs: reading.offsetMs,
    samples: reading.samples,
    maxRttMs: reading.maxRttMs,
  };
}

// The largest "last N races" window /api/pools will answer.
//
// The range turns into one bound parameter per race in an IN() list
// (queries/stratum.js builds it), and SQLite refuses to compile a statement
// with more than SQLITE_MAX_VARIABLE_NUMBER of them - 32,766 on the build
// better-sqlite3 ships. Number(range) was taken as given, so the size of that
// list was set by the caller and bounded only by how much history the install
// had accumulated: with a long enough race table, range=100000 stopped being a
// slow query and became a prepare() that throws, i.e. a 500 on a panel that
// used to work.
//
// A thousand because nothing legitimate wants more: the selector offers 10,
// 100 and "all", and "all" takes the unfiltered path that binds no parameters
// at all, so it is both the cheapest answer and the one somebody asking for
// "everything" actually means. A hand-written range past this is clamped
// rather than refused - there is no wrong answer to give them, only a smaller
// window than they typed.
const MAX_POOL_RANGE = 1000;

function poolRange(raw) {
  if (raw === null || raw === '') return '10';
  if (raw === 'all') return 'all';
  const n = Number(raw);
  // Anything unrecognisable gets the default view. It used to fall through to
  // all-time, the one expensive answer, for any typo in the query string.
  if (!Number.isFinite(n) || n <= 0) return '10';
  return String(Math.min(Math.floor(n), MAX_POOL_RANGE));
}

// "12.3 GB" - the widget has room for a number and a unit, nothing more.
function fmtBytesShort(bytes) {
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let v = bytes || 0;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i += 1; }  // steps of 1000, like the page
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(v < 1 ? 2 : 1)} ${units[i]}`;
}

// The note on a disconnect: which way the connection went, from its newest
// session - dropping a stranger that dialled in is a different decision from
// dropping one of Core's own outbound picks.
// The page offers Remove and Disconnect only where they make sense; the
// server asks Core again instead of taking the page's word (R-0512-04).
const LOCAL_SKIP_NETWORKS = new Set(['onion', 'i2p', 'cjdns']);

// Another app on this Umbrel (electrs and the like), as ranking-row.js tells
// it: an address in Umbrel's own network that is neither Docker's masked
// relay nor the proxy a Tor, I2P or CJDNS peer came in through.
function isLocalApp(p) {
  if (LOCAL_SKIP_NETWORKS.has(String(p.network || '').toLowerCase())) return false;
  if (String(p.addr).startsWith(`${config.dockerProxyMaskedAddressHost}:`)) return false;
  const ip = ipv4HostFromAddress(p.addr);
  return ip != null && ipv4InCidr(ip, config.umbrelInternalNetworkCidr);
}

// Remove is for a peer the page lists as manual: one Peer Lab keeps, one in
// Core's addnode list (over the limit, or not adopted yet), or a live manual
// connection. Any other address answers 404 rather than an ok for nothing.
async function isManualPeer(address) {
  const stored = peerSync.trustedSpelling(address);
  if (db.instance.prepare('SELECT 1 FROM trusted_peer WHERE address = ?').get(stored)) return true;
  const k = addressKey(address, config.bitcoin.network);
  const [added, peers] = await Promise.all([rpc.getAddedNodeInfo(), rpc.getPeerInfo()]);
  return added.some((a) => a.addednode && addressKey(a.addednode, config.bitcoin.network) === k)
    || peers.some((p) => p.connection_type === 'manual' && p.addr === address);
}

function directionOf(address) {
  const session = db.instance
    .prepare(`SELECT s.direction FROM peer_session s JOIN peer p ON p.id = s.peer_id
               WHERE p.address = ? ORDER BY s.started_at DESC LIMIT 1`)
    .get(address);
  return session && /^(inbound|outbound)$/.test(session.direction) ? session.direction : null;
}

// Every API route, "METHOD /path" -> handler. A route's handler answers on
// its own (sendJson); a path that is not here answers 404.
// The block height for the page: asked of Core at most every 10 seconds and
// once at a time, however many tabs poll (R-0312-02: each tab asked on every
// poll). A failed ask keeps the last known height.
const HEIGHT_FRESH_MS = 10_000;
const height = { value: null, at: 0, pending: null, seenId: null };
const HEIGHT_RETRY_MS = 3_000;
function blockHeightNow() {
  // A block recorded since the last ask is newer than the cache (review: the
  // page went back one block for up to 10 s after the block event) - once per
  // recorded block, not on every poll while Core's height is lower
  // (R-0312-03).
  let row = null;
  try {
    row = db.instance.prepare('SELECT id, block_height AS h FROM relay_race WHERE block_height IS NOT NULL ORDER BY id DESC LIMIT 1').get() || null;
  } catch { /* the cache answers alone */ }
  if (row && row.id !== height.seenId) {
    height.seenId = row.id;
    if (height.value == null || row.h > height.value) height.at = 0;
  }
  if (Date.now() - height.at < HEIGHT_FRESH_MS) return Promise.resolve(height.value);
  if (!height.pending) {
    height.pending = rpc.getBlockCount()
      .then((v) => { height.value = v; height.at = Date.now(); return v; })
      // A failed ask is tried again after a few seconds, not on every poll.
      .catch((err) => { logger.debug('getblockcount failed', { error: err.message }); height.at = Date.now() - HEIGHT_FRESH_MS + HEIGHT_RETRY_MS; return height.value; })
      .finally(() => { height.pending = null; });
  }
  return height.pending;
}

// A week of days in any time zone, with the hour a clock change adds.
const EARLIER_BLOCKS_MAX_MS = 8 * 24 * 60 * 60 * 1000;

// One block as both block routes answer it.
function blockFields(race) {
  return {
    hash: race.blockHash,
    height: race.blockHeight,
    detectedAt: race.detectedAt,
    pool: race.pool,
    poolName: race.poolName,
    poolTag: race.poolTag,
    poolSource: race.poolSource,
    firstPeers: race.firstPeers.map((p) => p.address),
    // How many peers fit the moment: more than one, and nobody is credited.
    firstCount: race.firstCount ?? null,
    // The same block seen from the mining side, when a race was recorded
    // for it. null is the normal answer with Stratum Race switched off.
    stratum: race.stratum,
    // How many transactions the block's template carried - why one block's
    // job takes longer than the next - and the delivering peer's ping from
    // the snapshot that credited it. null on older blocks.
    templateTx: race.templateTx ?? null,
    firstPingMs: race.firstPingMs ?? null,
    // Whether that peer was one of Core's high-bandwidth peers just before
    // the block (1/0): half a ping into Core or a ping and a half
    // (queries.hopPings). null on older blocks and where not known.
    firstHb: race.firstHb ?? null,
    // How Core rebuilt it from the compact block: 'mempool' (nothing
    // missing), 'asked' (it asked a peer for missing transactions;
    // reconMissingBytes is what came back), 'full' (downloaded whole) or
    // 'unclear' (both at once - lib/reconstruction.js).
    // null where it could not be told, and on older blocks.
    recon: race.recon ?? null,
    reconMissingBytes: race.reconMissingBytes ?? null,
    // The block's size in bytes, to read reconMissingBytes as a share of
    // it. Known once the pool is attributed, a moment after the block.
    blockSize: race.blockSize ?? null,
  };
}

const routes = {
  'GET /api/health': async (req, res, url) => {
    // 200 means THIS process is serving and can read its database - that is
    // what the dashboard container's own healthcheck is asking. The state of
    // the three worker processes is reported alongside it (they have no HTTP
    // port of their own and are checked via their heartbeats) so the UI can
    // surface a stuck or crash-looping worker, which was previously
    // invisible from anywhere.
    let dbOk = true;
    try {
      db.instance.prepare('SELECT 1').get();
    } catch (err) {
      dbOk = false;
      logger.error('health check: database unreadable', { error: err.message });
    }
    const { allOk, services } = dbOk ? serviceHealth() : { allOk: false, services: {} };
    // Every worker can be alive and reporting in while the thing they exist to
    // do quietly produces nothing - which is what a clock disagreement between
    // Core and this app looks like. Reported beside the heartbeats because it
    // is the same question from the user's side: is this working?
    //
    // Not part of `ok`: the HTTP status answers the container's healthcheck,
    // and a clock problem on the node is not a reason for Docker to restart
    // this process in a loop.
    let attribution = null;
    if (dbOk) {
      try {
        attribution = queries.attributionHealth();
      } catch (err) {
        logger.warn('attribution health check failed', { error: err.message });
      }
    }
    return sendJson(res, dbOk ? 200 : 503, {
      ok: dbOk,
      allServicesOk: dbOk && allOk,
      version: require('../package.json').version,
      services,
      attribution,
      zmq: dbOk ? zmqHealth(services) : null,
      coreClock: clockHealth(),
    });
  },

  'GET /api/events': async (req, res, url) => {
    handleEventStream(req, res);
    return true;
  },

  'GET /api/status': async (req, res, url) => {
    const blockHeight = await blockHeightNow();
    return sendJson(res, 200, {
      blockHeight,
      live: queries.liveSummary(),
      maxManualPeers: config.maxManualPeers,
      // How often the profiler takes Core's connection snapshot: the page asks
      // again just after the next one when a peer was disconnected here.
      peerPollIntervalMs: config.peerPollIntervalMs,
      // Whether the pool race is running at all. The page needs it before it
      // renders anything of that card: switched off there is nothing to show
      // and, more to the point, nothing being measured, so a table of
      // yesterday's numbers would be a lie told by a stale row.
      stratumRaceEnabled: stratumRace.isEnabled(),
      // The database's size on disk, for the folded Storage card: three file
      // sizes, nothing read. The split per table stays behind /api/storage.
      dbBytes: db.sizeBytes(),
    });
  },

  'GET /api/peers/ranking': async (req, res, url) => {
    // The peers service's marks ride along on the rows they are about
    // (lib/peers-service.js).
    const marks = peersService.peerKinds();
    const rows = queries.peerRanking();
    if (marks.size) {
      for (const row of rows) {
        const m = marks.get(row.address);
        if (!m) continue;
        row.kind = m.kind;
        if (m.noRelay) row.noRelay = true;
        if (m.lion) row.lion = true;
        if (m.fork) row.fork = m.fork;
      }
    }
    return sendJson(res, 200, rows.map(forThePage));
  },

  // For the peers service, which marks the peer that delivered the last block
  // in the list and on the map, so it needs the block - but it polls every
  // ten seconds and holds no connection open, which is why this
  // is a plain reply and not the event stream this page uses.
  //
  // Deliberately narrow: the height, when it arrived, who mined it, and the
  // addresses that were credited. Not whatever latestBlock() grows later, and
  // not the labels the owner gave his peers.
  'GET /api/blocks/latest': async (req, res, url) => {
    const race = queries.blockDetail();
    if (!race) return sendJson(res, 200, null);
    return sendJson(res, 200, {
      ...blockFields(race),
      // The same over the last hundred blocks, the "typical" window of the
      // route below.
      reconLast100: queries.reconstructionLast(),
      // The same route for the typical block - the median over the last
      // hundred - so a change shows up as a shorter stretch.
      routeMedian: queries.routeMedian(),
      // Every connected address ever credited with a First, so the peer list
      // can tint the rows of the connections that have actually brought a block.
      deliveredEver: queries.deliveredEver(),
    });
  },

  // The block card's "Earlier blocks": one short line per block since the
  // moment the page asks for - the start of its own first day, in the
  // reader's time zone. Eight days at most, whatever is asked.
  'GET /api/blocks/earlier': async (req, res, url) => {
    const oldest = Date.now() - EARLIER_BLOCKS_MAX_MS;
    const since = Number(url.searchParams.get('since') || NaN);
    return sendJson(res, 200, queries.earlierBlocks(Number.isFinite(since) ? Math.max(since, oldest) : oldest));
  },

  // One of them in full, by the id its line came with.
  'GET /api/blocks/detail': async (req, res, url) => {
    const id = Number(url.searchParams.get('id') || NaN);
    if (!Number.isSafeInteger(id) || id < 1) return sendJson(res, 400, { error: 'id must be a whole number' });
    const race = queries.blockDetail(id);
    if (!race) return sendJson(res, 404, { error: 'No such block' });
    return sendJson(res, 200, blockFields(race));
  },

  // There is deliberately no route that writes an address into trusted_peer
  // as it comes: without the port probe and the bracket normalisation an IPv6
  // address could never match Core's own formatting, and an unreachable one
  // would be re-addnode'd every ten minutes forever. Every add by hand goes
  // through /api/peers/add-manual or /api/peers/manual-add, which probe first.

  // Its own endpoint rather than a field on /api/status: dbstat walks every
  // page of the database to get exact per-table sizes, which is fine on demand
  // and wrong in a twenty-second poll.
  // The split per table reads every page of the database, synchronously.
  // Opening the card again within a minute gets the same answer, so a page
  // left open, or anyone else on the node's network, cannot keep the
  // dashboard busy with it. A reset clears it: the numbers have just moved.
  'GET /api/storage': async (req, res, url) => {
    // A clock that stepped back reads again too, instead of keeping the old
    // split until it has caught up.
    const age = storageCache ? Date.now() - storageCache.at : null;
    if (age == null || age >= STORAGE_CACHE_MS || age < 0) {
      storageCache = { at: Date.now(), body: db.storageBreakdown() };
    }
    return sendJson(res, 200, storageCache.body);
  },

  // Irreversible, so it takes an explicit scope rather than defaulting to
  // anything. There is no "reset everything" - the two groups are separate
  // decisions, and the manual peers are never part of either.
  'POST /api/reset': async (req, res, url) => {
    const { scope } = await readBody(req);
    storageCache = null;
    if (scope === 'peers') {
      // It empties Core's block times too, on which a run is timed (review).
      if (stratumAuto.locked()) return sendJson(res, 409, { ok: false, error: AUTO_LOCKED });
      return sendJson(res, 200, { ok: true, scope, ...db.resetPeerData() });
    }
    if (scope === 'pools') {
      if (stratumAuto.locked()) return sendJson(res, 409, { ok: false, error: AUTO_LOCKED });
      // A finished test's result is made of these numbers: gone with them.
      if (stratumAuto.readState().state === 'done') stratumAuto.stop();
      return sendJson(res, 200, { ok: true, scope, ...db.resetPoolHistory() });
    }
    return sendJson(res, 400, { error: 'scope must be "peers" or "pools"' });
  },

  'POST /api/peers/untrust': async (req, res, url) => {
    const { address } = await readBody(req);
    if (!readAddress(res, address)) return true;
    // By any spelling, as the removal itself goes: a page drawn before the row
    // took Core's spelling still sends the old one (review before 1.0.0).
    const stored = peerSync.trustedSpelling(address);
    const wasManual = Boolean(db.instance.prepare('SELECT 1 FROM trusted_peer WHERE address = ?').get(stored));
    if (!wasManual) {
      let manual;
      try {
        manual = await isManualPeer(address);
      } catch (err) {
        return sendJson(res, 503, { ok: false, error: `Core did not answer: ${err.message}` });
      }
      if (!manual) return sendJson(res, 404, { ok: false, error: 'Not a manual peer.' });
    }
    await peerSync.removeTrustedPeer(address);
    // In the log: a slot freed by hand is what Slot Fill fills next, and the
    // entry it writes then needs this one before it to make sense.
    if (wasManual) {
      try {
        // No note: where it was is under its address.
        peerRotation.logAction({ action: 'unmanual', address: stored });
      } catch (err) {
        logger.warn('Slot Fill log entry for a removal failed', { address, error: err.message });
      }
      // The freed slot is filled at the profiler's next poll, after the log
      // entry above, and the peer is not tried again for a week.
      try {
        peerRotation.freedByHand(stored);
      } catch (err) {
        logger.warn('slot fill request after a removal failed', { address, error: err.message });
      }
    }
    return sendJson(res, 200, { ok: true });
  },

  'POST /api/peers/manual-add': async (req, res, url) => {
    // The typed-in box. Padlocked, like a row's "Add as Manual" below: an
    // address entered by hand is a choice, so Slot Fill must not take it away.
    const { host } = await readBody(req);
    const result = await manualAddPeer(host, undefined, { kept: true });
    return sendJson(res, result.ok ? 200 : 422, result);
  },

  // Reachability only - the same version probe the add path runs first, with
  // nothing after it. "Is this peer even reachable?" is a question worth being
  // able to ask on its own: the answer decides whether adding it is worth a
  // manual slot at all, and asking it should not cost one.
  'POST /api/peers/probe': async (req, res, url) => {
    const { host } = await readBody(req);
    const result = await probePeer(host);
    return sendJson(res, result.ok ? 200 : 422, result);
  },

  'POST /api/peers/add-manual': async (req, res, url) => {
    // Same probe-then-persist flow as /api/peers/manual-add, but starting
    // from an existing peer row's address (live or not) instead of raw user
    // input. An address this node dialled keeps its port: Core reached the
    // peer there, and 8333/9333 may be closed or another node on the same IP.
    // Any other address is cut to the bare host and 8333/9333 are probed,
    // because an inbound peer is observed on its source port, not the one it
    // listens on (see manual-peer.js).
    //
    // Locked, like the typed-in box above (10.11.2026): a peer added by hand
    // is a choice, and it stays until it is removed or unlocked. Slot Fill no
    // longer promotes on merit, so there is nothing for the lock to keep away
    // here but the offline rule and the next peer added by hand.
    const { address, label } = await readBody(req);
    if (!readAddress(res, address)) return true;
    const host = queries.dialledBefore(address) ? address : hostFromAddress(address);
    const result = await manualAddPeer(host, typeof label === 'string' ? label.slice(0, 64) : undefined, { kept: true });
    return sendJson(res, result.ok ? 200 : 422, result);
  },

  // The star. Sets or clears the protection on a manual peer and nothing
  // else - no disconnect, no addnode, no change to its record. Deliberately
  // its own route rather than a flag on add-manual: taking the star off is a
  // decision of its own, and it happens long after the peer was added.
  'POST /api/peers/keep': async (req, res, url) => {
    const { address, kept } = await readBody(req);
    if (!readAddress(res, address)) return true;
    if (typeof kept !== 'boolean') return sendJson(res, 400, { error: 'kept must be true or false' });
    const changed = peerSync.setKept(address, kept);
    if (!changed) return sendJson(res, 404, { error: 'not a manual peer' });
    return sendJson(res, 200, { ok: true, address, kept });
  },

  'GET /api/rotation': async (req, res, url) => {
    const status = peerRotation.readStatus();
    return sendJson(res, 200, {
      enabled: peerRotation.isEnabled(),
      // What the last pass saw and decided: the line at the top of the card.
      status,
      // The candidate on trial, placed like a log entry: the log shows it at
      // its top until the trial is decided (13.11.2026). Not stored: kept,
      // it becomes the pass's own "Added" entry; let go, it was a try.
      trialWhere: status && status.trial ? whereOf(status.trial.address) : null,
      // Every candidate on trial (several at once since 15.11.2026), in order.
      trialsWhere: status && Array.isArray(status.trials) ? status.trials.map((t) => whereOf(t.address)) : [],
      log: peerRotation.recentLogWithTries(),
      // The regions picked for the next free slots (picks.js).
      picked: pickedRegions(),
    });
  },

  // Tapped in the card's list of regions: the whole set, every time; the page
  // sends one tap at a time and keeps polls from undoing it (app.js picksEpoch).
  'POST /api/rotation/regions': async (req, res, url) => {
    const { regions } = await readBody(req);
    if (!Array.isArray(regions)) return sendJson(res, 400, { error: 'regions must be a list' });
    return sendJson(res, 200, { ok: true, picked: setPickedRegions(regions) });
  },

  'POST /api/rotation/toggle': async (req, res, url) => {
    const { enabled } = await readBody(req);
    // Only a real boolean, as on the pool route: Boolean("false") is true.
    if (typeof enabled !== 'boolean') return sendJson(res, 400, { error: 'enabled must be true or false' });
    peerRotation.setEnabled(enabled);
    if (!enabled) await peerRotation.settleOnSwitchOff();
    return sendJson(res, 200, { ok: true, enabled: peerRotation.isEnabled() });
  },


  'POST /api/peers/disconnect': async (req, res, url) => {
    const { address } = await readBody(req);
    if (!readAddress(res, address)) return true;
    try {
      // The exact session, by Core's own id, and never another app on this
      // Umbrel: the page offers no button there, and the server says so too.
      const session = (await rpc.getPeerInfo()).find((p) => p.addr === address);
      if (!session) return sendJson(res, 404, { ok: false, error: 'Not connected any more.' });
      if (isLocalApp(session)) return sendJson(res, 422, { ok: false, error: 'Another app on this Umbrel is not disconnected.' });
      await rpc.disconnectNode(session.id);
    } catch (err) {
      return sendJson(res, 422, { ok: false, error: err.message });
    }
    // In the Slot Fill log, as a manual add is: a peer dropped by hand
    // belongs there beside Slot Fill's own changes.
    // The peer is gone by now; a busy database must not turn that into an
    // error the user would retry.
    try {
      peerRotation.logAction({ action: 'disconnect', address, note: directionOf(address) });
    } catch (err) {
      logger.warn('Slot Fill log entry for a disconnect failed', { address, error: err.message });
    }
    return sendJson(res, 200, { ok: true });
  },

  'POST /api/stratum/toggle': async (req, res, url) => {
    const { enabled } = await readBody(req);
    if (typeof enabled !== 'boolean') return sendJson(res, 400, { error: 'enabled must be true or false' });
    // Off ends a "Find your fastest pool" run too: hidden and locked with the
    // race off, it could be neither seen nor ended (R-2811-04). The run first:
    // a stop between the two leaves a race on without a run, not a lock
    // nobody can see (R-2911-01; the worker ends one it finds, too).
    if (!enabled && stratumAuto.locked()) stratumAuto.stop();
    stratumRace.setEnabled(enabled);
    if (enabled) localPools.restart();
    // The worker closes or opens its sockets on its own 30-second check - this
    // process has no way to reach into it, and should not have one.
    return sendJson(res, 200, { ok: true, enabled: stratumRace.isEnabled() });
  },

  'GET /api/pools/local': async (req, res, url) => {
    // A removed one (chosen 0) can be added again from its button.
    const configured = db.instance.prepare('SELECT host, port FROM stratum_pool WHERE chosen = 1').all();
    return sendJson(res, 200, await localPools.list(configured, { look: stratumRace.isEnabled() }));
  },

  // The public pools to pick from, each with its tick.
  'GET /api/pools/catalog': async (req, res, url) => {
    const rows = db.instance.prepare('SELECT id, host, port, enabled, chosen FROM stratum_pool').all();
    return sendJson(res, 200, { checked: poolCatalog.checked, max: MAX_POOLS, racing: enabledPools(), pools: poolCatalog.withRows(rows) });
  },

  // A tick in that list: { host, port, enabled }. Only a pool on the list;
  // its name comes from the list. A tick adds it, an untick takes it out of
  // the race and the table but keeps its numbers: chosen 0, so a tick
  // later brings them back (27.11.2026; until then an untick deleted them,
  // and before 26.11. it paused). About 3 MB a pool a year, pruned with the
  // races after a year. Pausing is the table's own switch, and a paused pool
  // stays ticked. Remove in the table keeps them too; "Reset pool history" deletes.
  'POST /api/pools/catalog': async (req, res, url) => {
    const body = await readBody(req);
    if (stratumAuto.locked()) return sendJson(res, 409, { ok: false, error: AUTO_LOCKED });
    const entry = poolCatalog.find(body.host, body.port);
    if (!entry) return sendJson(res, 400, { ok: false, error: 'not a pool on the list' });
    if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { ok: false, error: 'enabled must be true or false' });
    // Case-insensitively, and the chosen one first: a 1.0 database may hold the
    // same address twice in two spellings (R-2711-10).
    const row = db.instance.prepare('SELECT id, enabled, chosen FROM stratum_pool WHERE lower(host) = lower(?) AND port = ? ORDER BY chosen DESC, id').get(entry.host, entry.port);
    const back = row && !row.chosen;
    if (body.enabled && (!row || back) && enabledPools() >= MAX_POOLS) {
      return sendJson(res, 409, { ok: false, error: `at most ${MAX_POOLS} pools race at once - untick one first` });
    }
    try {
      if (!body.enabled) {
        if (row) db.instance.prepare('UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE lower(host) = lower(?) AND port = ?').run(entry.host, entry.port);
      } else if (back) {
        // Back in the table takes a place there, like a new one.
        if (poolRows() >= MAX_POOL_ROWS) return sendJson(res, 409, { ok: false, error: 'too many pools - remove one first' });
        // Under the list's name of today, should it have changed since.
        db.instance.prepare('UPDATE stratum_pool SET chosen = 1, enabled = 1, label = ? WHERE id = ?').run(entry.name, row.id);
      } else if (!row) {
        if (poolRows() >= MAX_POOL_ROWS) return sendJson(res, 409, { ok: false, error: 'too many pools - remove one first' });
        db.instance
          .prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES (?, ?, ?, 1, 1, ?)`)
          .run(entry.name, entry.host, entry.port, Date.now());
      }
      // Ticked and already there (running or paused): nothing to do.
    } catch (err) {
      logger.error('changing a listed pool failed', { error: err.message });
      return sendJson(res, 500, { ok: false, error: 'internal error' });
    }
    return sendJson(res, 200, { ok: true, enabled: body.enabled, racing: enabledPools() });
  },

  // "Find your fastest pool": the run, or when off what one would take.
  'GET /api/pools/auto': async (req, res, url) => {
    return sendJson(res, 200, stratumAuto.status());
  },

  // { on: true, kind } starts a run over all, solo or shared pools (the race must be on), { on: false } ends it:
  // the choice from before the run comes back, or with `use` the five fastest join ("Use the top 5").
  // { on: false, remove: true } drops a finished run's result and changes no pool.
  'POST /api/pools/auto': async (req, res, url) => {
    const { on, kind = 'all', use = false, remove = false, run = null, noEmpty = false } = await readBody(req);
    if (typeof on !== 'boolean') return sendJson(res, 400, { ok: false, error: 'on must be true or false' });
    if (!stratumAuto.KINDS.includes(kind)) return sendJson(res, 400, { ok: false, error: 'kind must be all, solo or shared' });
    let added = null;
    try {
      if (!on) {
        // "Stop test" that comes after the run ended by itself: a day's result
        // would be deleted (review 22.12.2026).
        const { state } = stratumAuto.readState();
        if (use !== true && remove !== true && state !== 'running') return sendJson(res, 200, { ok: true, state, stopped: false });
        // "Use the top 5": the five fastest of a finished run join the race - from
        // a page left open on an earlier run it would end a newer one instead.
        // "Remove result" the same way.
        added = stratumAuto.stop({ use: use === true, remove: remove === true && use !== true, run: Number.isFinite(run) ? run : null, noEmpty: noEmpty === true });
        if (added === null) return sendJson(res, 409, { ok: false, error: 'This page shows an older test. Reload it.' });
      } else {
        if (!stratumRace.isEnabled()) return sendJson(res, 409, { ok: false, error: 'switch Stratum Race on first' });
        if (stratumAuto.readState().state === 'running') return sendJson(res, 409, { ok: false, error: 'already running' });
        stratumAuto.start(Date.now(), Math.random, kind);
      }
    } catch (err) {
      if (err.code === 'NO_PLACES' || err.code === 'NO_CORE') return sendJson(res, 409, { ok: false, error: err.message });
      logger.error('find your fastest pool failed', { on, error: err.message });
      return sendJson(res, 500, { ok: false, error: 'internal error' });
    }
    return sendJson(res, 200, { ok: true, state: stratumAuto.readState().state, ...(use === true ? { added } : {}) });
  },

  // The blockmintxfee advice for each pool app of this Umbrel in the race,
  // from this node's own blocks (lib/fee-advice.js). Empty without one. The
  // same pools the relay profiler samples templates for (local-pools
  // umbrelPool): any other local address waited for blocks that never came.
  'GET /api/pools/fee-advice': async (req, res, url) => {
    const own = db.instance.prepare(`SELECT id, label, host, port FROM stratum_pool WHERE enabled = 1`).all()
      .filter((p) => localPools.umbrelPool(p, stratumAuto.isLocalHost));
    return sendJson(res, 200, own.map((p) => ({ id: p.id, label: p.label, ...feeAdvice.forPool(db.instance, p.id) })));
  },

  'GET /api/pools': async (req, res, url) => {
    return sendJson(res, 200, queries.stratumRanking(poolRange(url.searchParams.get('range'))));
  },

  'POST /api/pools': async (req, res, url) => {
    const body = await readBody(req);
    // Validated properly rather than merely checked for truthiness. An
    // out-of-range port used to be stored happily and then killed the
    // stratum-race process on every tick, since net.connect() throws
    // synchronously for one - a crash loop no restart could clear, from a
    // single typo in this form. See lib/validate.js.
    const parsed = validatePool(body);
    if (!parsed.ok) return sendJson(res, 400, { error: parsed.error });
    if (stratumAuto.locked()) return sendJson(res, 409, { ok: false, error: AUTO_LOCKED });
    // Every pool is a socket held open and a row per block; without a limit
    // the form could open them until the app ran out of either. Checked before
    // anything else, the name lookup included: a name that cannot be added is
    // not sent to a resolver either (R-2711-10).
    if (enabledPools() >= MAX_POOLS) {
      return sendJson(res, 409, { ok: false, error: `at most ${MAX_POOLS} pools race at once - pause one first` });
    }
    const { label, host, port } = parsed.value;
    try {
      // The address in any spelling, the chosen one first (a 1.0 database may
      // hold it twice, R-2711-10). In the table already: said so. Removed or
      // unticked before: back in the race, numbers and all - exactly that one
      // row. Added by hand now, so the owner's own under the name typed, unless
      // it is a pool on the list, whose past races must not turn into "Your pool".
      const row = db.instance.prepare('SELECT id, chosen FROM stratum_pool WHERE lower(host) = lower(?) AND port = ? ORDER BY chosen DESC, id').get(host, port);
      if (row && row.chosen) return sendJson(res, 409, { ok: false, error: 'a pool with this host and port already exists' });
      if (poolRows() >= MAX_POOL_ROWS) {
        return sendJson(res, 409, { ok: false, error: 'too many pools - remove one first' });
      }
      if (row) {
        const own = poolCatalog.find(host, port) ? 'is_default' : '0';
        db.instance.prepare(`UPDATE stratum_pool SET chosen = 1, enabled = 1, is_default = ${own}, label = ? WHERE id = ?`).run(label, row.id);
        return sendJson(res, 200, { ok: true });
      }
      // A host that does not exist would only ever show dashes, with nothing to
      // say why (21.11.2026: "qa-unreachable.invalid" was taken). An IP is
      // taken as it is: whether a pool answers there is the race's to show.
      if (!net.isIP(host)) {
        let found = true;
        try {
          await require('dns').promises.lookup(host);
        } catch {
          found = false;
        }
        if (stratumAuto.locked()) return sendJson(res, 409, { ok: false, error: AUTO_LOCKED });
        if (!found) return sendJson(res, 400, { error: `${host} is not a name that exists` });
      }
      // Again after the name lookup, with the write: a run may have started
      // while it waited (R-2811-04), or a second add taken the last place
      // (R-2911-01). One transaction, so two adds cannot both see it free.
      const refused = db.instance.transaction(() => {
        if (stratumAuto.locked()) return AUTO_LOCKED;
        if (enabledPools() >= MAX_POOLS) return `at most ${MAX_POOLS} pools race at once - pause one first`;
        if (poolRows() >= MAX_POOL_ROWS) return 'too many pools - remove one first';
        db.instance
          .prepare(`INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES (?, ?, ?, 1, 0, ?)`)
          .run(label, host, port, Date.now());
        return null;
      }).immediate();
      if (refused) return sendJson(res, 409, { ok: false, error: refused });
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      // Only UNIQUE(host, port) means a duplicate. A full disk or a locked
      // database used to be answered the same way, with the wrong reason.
      if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        return sendJson(res, 409, { ok: false, error: 'a pool with this host and port already exists' });
      }
      logger.error('adding a pool failed', { error: err.message });
      return sendJson(res, 500, { ok: false, error: 'internal error' });
    }
  },

  // The node's traffic: the chart and totals.
  'GET /api/traffic': async (req, res, url) => {
    return sendJson(res, 200, queries.trafficDays(30));
  },

  // What this node does for the network: the card at the top.
  'GET /api/network': async (req, res, url) => {
    return sendJson(res, 200, queries.networkHelp());
  },

  // The home-screen widget: today up, today down, and the peers in and out.
  // The four-tile widget it once sat beside is gone (04.11.2026): on a fresh
  // install two of its tiles were empty, and one put a peer's address on the
  // home screen. The refresh is the peers' - traffic alone is hourly - and it
  // is the manifest's `refresh` that Umbrel goes by; keep the two in step.
  'GET /api/widget/traffic': async (req, res, url) => {
    const t = queries.trafficDays(30);
    const live = queries.liveSummary();
    return sendJson(res, 200, {
      type: 'three-stats',
      refresh: '60s',
      link: '',
      items: [
        { text: fmtBytesShort(t.today.sent), subtext: 'sent today' },
        { text: fmtBytesShort(t.today.recv), subtext: 'received today' },
        { text: `${live.inbound} / ${live.outbound}`, subtext: 'peers in / out' },
      ],
    });
  },

};

// /api/pools/<id>: switch a pool on or off, or take it out of the table.
// Remove keeps its numbers like an untick in the list (chosen 0): adding or
// ticking it again brings them back. Deleting is "Reset pool history" under
// Data, on purpose (27.11.2026).
async function poolRoute(req, res, id) {
  if (stratumAuto.locked()) return sendJson(res, 409, { ok: false, error: AUTO_LOCKED });
  if (req.method === 'DELETE') {
    let removed;
    try {
      removed = db.instance.prepare('UPDATE stratum_pool SET chosen = 0, enabled = 0 WHERE id = ? AND chosen = 1').run(id).changes;
    } catch (err) {
      logger.error('removing a pool failed', { id, error: err.message });
      return sendJson(res, 500, { ok: false, error: 'internal error' });
    }
    if (!removed) return sendJson(res, 404, { ok: false, error: 'no such pool' });
    return sendJson(res, 200, { ok: true });
  }
  const body = await readBody(req);
  // Again once the body is in: a run may have started while it was read.
  if (stratumAuto.locked()) return sendJson(res, 409, { ok: false, error: AUTO_LOCKED });
  // `enabled` absent used to mean `undefined` -> 0, so a PATCH with an empty
  // body silently disabled the pool and answered 200. Say what was wrong.
  if (typeof body.enabled !== 'boolean') {
    return sendJson(res, 400, { error: 'enabled must be true or false' });
  }
  if (body.enabled) {
    const row = db.instance.prepare('SELECT enabled FROM stratum_pool WHERE id = ? AND chosen = 1').get(id);
    if (row && !row.enabled && enabledPools() >= MAX_POOLS) {
      return sendJson(res, 409, { error: `at most ${MAX_POOLS} pools race at once - pause one first` });
    }
  }
  // Not an unticked one (chosen 0): that is the list's to bring back.
  const updated = db.instance
    .prepare(`UPDATE stratum_pool SET enabled = ? WHERE id = ? AND chosen = 1`)
    .run(body.enabled ? 1 : 0, id);
  if (updated.changes === 0) return sendJson(res, 404, { error: `no pool with id ${id}` });
  return sendJson(res, 200, { ok: true, enabled: body.enabled });
}

async function router(req, res, pathname, url) {
  const handler = routes[`${req.method} ${pathname}`];
  if (handler) {
    await handler(req, res, url);
    return true;
  }
  const poolMatch = pathname.match(/^\/api\/pools\/(\d+)$/);
  if (poolMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
    await poolRoute(req, res, Number(poolMatch[1]));
    return true;
  }
  return null; // not an API route
}

const server = http.createServer(async (req, res) => {
  // A request line that is no URL at all ("//", "//a:b") made this throw
  // outside the try below, and the process guard ended the app over it - a
  // restart loop for anyone who sent it again. It is a bad request, nothing
  // more.
  let url;
  try {
    url = new URL(req.url, 'http://internal');
  } catch {
    return sendJson(res, 400, { error: 'bad request' });
  }
  const { pathname } = url;

  try {
    // Peer data - the list, who brought each block, the log - only to
    // Umbrel's proxy and the app's own services (R-0712-06). Another app on
    // the Docker network could read it here as the peers service's token
    // keeps it from there. The page's files, the health check and Umbrel's
    // widget (traffic totals, fetched by umbreld) stay open.
    if (!WRITE_METHODS.has(req.method) && (pathname.startsWith('/api/') || pathname.startsWith('/peers/'))
      && pathname !== '/api/health' && !pathname.startsWith('/api/widget/')
      && !hasAppToken(req) && !(await writeAllowedFrom(req.socket.remoteAddress))) {
      // Once a minute at most: an app that keeps asking would fill the log.
      if (Date.now() - lastRefusedReadLogAt > 60_000) {
        lastRefusedReadLogAt = Date.now();
        logger.warn('refused a read from outside the app', { path: pathname, ...writeAllowedFrom.describe(req.socket.remoteAddress) });
      }
      sendJson(res, 403, { error: 'only through the app\'s own page' });
      return;
    }
    // Gone while the caller was looked up: its 'close' has been and never
    // comes again, so a place taken for it (proxyPeers, handleEventStream)
    // would stay taken - after 16 the peer list was "busy" until a restart
    // (review 22.12.2026). Below once more, after the write check.
    if (res.destroyed) return;
    if (proxyPeers(req, res, url)) return;
    if (pathname.startsWith('/api/')) {
      // Another app on the node's Docker network sends no browser headers, so
      // refuseWrite lets it through; only Umbrel's proxy may write.
      if (WRITE_METHODS.has(req.method) && !(await writeAllowedFrom(req.socket.remoteAddress))) {
        const seen = { ...writeAllowedFrom.describe(req.socket.remoteAddress), forwardedFor: req.headers['x-forwarded-for'] || null };
        // Once a minute at most, like the reads above (R-1012-02): another
        // app that keeps trying would push everything else out of the log.
        // The header is the caller's own text: cut short.
        refusedWritesSinceLog += 1;
        if (Date.now() - lastRefusedWriteLogAt > 60_000) {
          lastRefusedWriteLogAt = Date.now();
          logger.warn('refused a write from outside the app', {
            path: pathname.slice(0, 100), ...seen, forwardedFor: seen.forwardedFor && String(seen.forwardedFor).slice(0, 100),
            refusedSinceLastLog: refusedWritesSinceLog,
          });
          refusedWritesSinceLog = 0;
        }
        sendJson(res, 403, {
          error: 'writes are only accepted through the app\'s own page',
          ...(process.env.WRITE_SOURCE_DEBUG === '1' ? { seen } : {}),
        });
        return;
      }
      if (res.destroyed) return;
      const refused = refuseWrite(req);
      if (refused) {
        logger.warn('refused a write', { path: pathname, status: refused[0], origin: req.headers.origin || null });
        sendJson(res, refused[0], { error: refused[1] });
        return;
      }
      const handled = await router(req, res, pathname, url);
      if (handled === null) sendJson(res, 404, { error: 'not found' });
      return;
    }
    serveStatic(res, pathname);
  } catch (err) {
    // A malformed request body is the caller's mistake, not ours - answering
    // 500 "internal error" sends whoever is debugging it looking in the wrong
    // place entirely.
    if (/^too many requests$/.test(err.message || '')) {
      if (!res.headersSent) sendJson(res, 503, { error: 'busy - try again in a moment' });
      return;
    }
    if (/invalid JSON body|body too large/i.test(err.message || '')) {
      logger.debug('rejected a malformed request body', { path: pathname, error: err.message });
      // The rest of an oversize body is read and dropped (readBody), so the
      // answer reaches the caller instead of a reset connection.
      const tooLarge = /body too large/i.test(err.message);
      if (!res.headersSent) sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? 'request body too large (1 MB at most)' : err.message });
      return;
    }
    logger.error('request handler error', { path: pathname, error: err.message });
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
  }
});

function main() {
  let subscription = null;
  let safetyTimer = null;
  processGuard.install(logger, {
    onShutdown: () => {
      if (subscription) subscription.stop();
      clearInterval(safetyTimer);
      for (const res of sseClients) {
        try { res.end(); } catch { /* client already gone */ }
      }
      sseClients.clear(); // so a late broadcast cannot write to an ended stream
      server.close();
      fs.unwatchFile(stratumLive.FILE);
    },
  });

  // Half the default page cache (R-0612-02); measured in the test app.
  db.open({ cacheKiB: 8192 });
  health.start(db, 'dashboard', logger, () => ({ sseClients: sseClients.size }));

  subscription = hashblock.start({
    url: config.bitcoin.zmqHashBlockUrl,
    logger,
    onBlock: () => {
      setTimeout(() => broadcastLatestBlock(), BLOCK_SETTLE_MS);
      // And again once the coinbase has been read - two RPC calls after the
      // race, so a second or two later. Sends nothing if the answer has not
      // changed, and the 20-second net below catches a slow one.
      setTimeout(() => broadcastLatestBlock(), POOL_SETTLE_MS);
    },
  });

  // Safety net for the event stream: if ZMQ is unavailable to THIS process
  // for any reason, the browser still gets its block events, just a little
  // later. One indexed single-row read, and it emits nothing unless the race
  // id actually changed.
  safetyTimer = setInterval(() => broadcastLatestBlock(), 20_000);
  safetyTimer.unref?.();

  watchLiveStratum();

  server.on('error', (err) => {
    // Previously an EADDRINUSE surfaced as a bare stack trace with no
    // indication of which port or why.
    logger.error('http server error', { port: config.dashboardPort, error: err.message });
    process.exit(1);
  });

  try {
    stratumAuto.settle();
  } catch (err) {
    logger.warn('settling a finished pools test failed', { error: err.message });
  }
  server.listen(config.dashboardPort, () => {
    logger.info('dashboard listening', { port: config.dashboardPort });
  });
}

if (require.main === module) main();

module.exports = { server, main, acceptsGzip, watchLiveStratum, setWriteSourceForTest: (check) => { writeAllowedFrom = check; } };
