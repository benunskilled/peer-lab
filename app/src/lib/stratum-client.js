'use strict';

const net = require('net');
const dns = require('dns');
const { EventEmitter } = require('events');

// Where a pool from the public list can never be: this network, this
// machine, and the ranges set aside for something else. Its name is looked
// up again on every connect, so a name that comes to point here would
// otherwise reach a service on the owner's own network (R-0512-04).
const NOT_PUBLIC = new net.BlockList();
for (const [a, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) NOT_PUBLIC.addSubnet(a, bits, 'ipv4');
for (const [a, bits] of [['::', 128], ['::1', 128], ['100::', 64], ['2001:db8::', 32], ['fc00::', 7],
  ['fe80::', 10], ['ff00::', 8]]) NOT_PUBLIC.addSubnet(a, bits, 'ipv6');

// NAT64 (R-0712-06): 64:ff9b:1::/48 is for local translation only; behind
// 64:ff9b::/96 sits an IPv4 address that has to be public itself (RFC 6052),
// so an IPv6-only network with DNS64 still reaches the public pools.
NOT_PUBLIC.addSubnet('64:ff9b:1::', 48, 'ipv6');
const NAT64 = new net.BlockList();
NAT64.addSubnet('64:ff9b::', 96, 'ipv6');

// The last 32 bits of an IPv6 address as dotted IPv4.
function lastV4(a) {
  const [head, tail = ''] = a.split('::');
  const part = (x) => (x ? x.split(':') : []);
  let groups = part(head);
  let rest = part(tail);
  const dotted = (rest.length ? rest : groups).at(-1);
  if (dotted && dotted.includes('.')) return dotted;
  if (a.includes('::')) groups = [...groups, ...Array(8 - groups.length - rest.length).fill('0'), ...rest];
  const [hi, lo] = groups.slice(-2).map((g) => parseInt(g || '0', 16));
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

function isPublicAddress(ip) {
  const a = String(ip || '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  const family = net.isIP(a);
  if (!family) return false;
  if (family === 6 && NAT64.check(a, 'ipv6')) return isPublicAddress(lastV4(a));
  return !NOT_PUBLIC.check(a, family === 4 ? 'ipv4' : 'ipv6');
}

// dns.lookup, keeping only public answers. Node asks for one address or for
// all of them (to try both families), and gets the same shape back.
function publicLookup(hostname, options, cb) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return cb(err);
    const list = Array.isArray(address) ? address : [{ address, family }];
    const ok = list.filter((x) => isPublicAddress(x.address));
    if (!ok.length) {
      return cb(Object.assign(new Error('the name points to no public address'), { code: 'ENOTPUBLIC' }));
    }
    return Array.isArray(address) ? cb(null, ok) : cb(null, ok[0].address, ok[0].family);
  });
}

// How often a still-connected pool with no notify data emits a 'heartbeat'
// diagnostic event - turns "the race just doesn't work" into visible,
// per-pool log data (connected how long, authorized or not, how many
// notifies seen) instead of total silence, since pool connectivity can't be
// tested from outside the user's own network.
const HEARTBEAT_INTERVAL_MS = 15 * 60 * 1000;

// A pool is somebody else's server, and the only thing keeping this buffer
// from growing without limit is that server choosing to send a newline. One
// that never does - broken, or hostile - would otherwise grow it until the
// worker dies of memory exhaustion, and Docker would restart it into the same
// stream again.
//
// 128 KiB is far beyond any real Stratum message. A mining.notify carries a
// coinbase and a merkle branch and lands in the low kilobytes; the largest
// thing seen from the eight pre-configured pools is well under 8 KiB. Anything
// past this is not a message that arrived in pieces, it is a stream with no
// message in it, so the connection goes rather than the line: the reconnect
// path below is already the right answer to a pool that has stopped making
// sense, and it backs off on its own.
const MAX_STRATUM_LINE_BYTES = 128 * 1024;

// A value from a pool, for a log line: flat text, at most 200 characters.
function shortText(v) {
  let t;
  try {
    t = typeof v === 'string' ? v : JSON.stringify(v);
  } catch {
    t = '(unreadable)';
  }
  return String(t).slice(0, 200);
}

// Bitcoin block hashes are 32 bytes, and Stratum sends them as hex. Anything
// else in the prevhash slot is not a block this node will ever hear about, and
// letting it through means a stranger's socket can mint rows in stratum_race
// and timers in the worker at whatever rate it likes, one per string it makes
// up. Checked here, at the edge, because everything downstream treats a
// prevhash as an identity.
const PREVHASH_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Minimal, read-mostly Stratum V1 client used purely for timing purposes.
 * It sends `mining.subscribe` and `mining.authorize` (the same first steps
 * any miner takes) and then just listens - it never submits shares. `data`
 * events are timestamped by the caller (see stratum-race.js) at the moment
 * they arrive, before any JSON parsing, so parsing cost never pollutes
 * timing.
 *
 * Emits:
 *   'notify' ({ prevhash, cleanJobs, receivedAtHr }) - a parsed mining.notify
 *   'authorizeResult' ({ ok, error }) - response to our own mining.authorize
 *   'heartbeat' ({ connectedMs, notifyCount, authorized }) - periodic status
 *   'connect' / 'disconnect' ({ reason, heldMs, jobs, nextTryMs })
 */
// How long a connection has to last before the reconnect wait starts over.
const FIRST_JOB_MAX_WAIT_MS = 30_000;
const HELD_MS = 60_000;

// A connection that has gone quiet. Pools send fresh work on a rhythm of
// their own - an owner's ckpool every 20 seconds, public pools every half
// minute to a few minutes - so a connection silent for several of its own
// rhythms is no longer working, whatever the socket says. Seen on a real node
// (25.11.2026): a ckpool dropped this client while the socket looked open,
// and it took two to three minutes until anything noticed - a block in that
// window found the pool with its job ready and no way to send it here.
// Replaced after four of its usual gaps, never sooner than a minute, and
// only once a few gaps have been seen: a pool that sends work only on a new
// block learns a ten-minute rhythm and is left alone for forty.
const SILENCE_MIN_MS = 60_000;
const SILENCE_FACTOR = 4;
const SILENCE_GAPS_NEEDED = 3;
const SILENCE_GAPS_KEPT = 20;
const SILENCE_CHECK_MS = 10_000;
// Several jobs within seconds of each other are one burst (a pool that sends
// on a new block, then again as its template fills), not its rhythm: counted,
// they made the median a few hundred ms and the limit the one-minute floor,
// and such a pool was redialled after every block. Only gaps longer than this
// teach the rhythm.
const SILENCE_GAP_MIN_MS = 5_000;
const SILENCE_FIRST_JOB_MS = 5 * 60_000;
// After a first job, before the rhythm is learned (silentTooLong).
const SILENCE_UNLEARNED_MS = 90 * 60 * 1000;

class StratumPoolConnection extends EventEmitter {
  constructor({ host, port, label, idleTimeoutMs = 6 * 60 * 60 * 1000, authorizeAddress = '1BitcoinEaterAddressDontSendf59kuE', publicOnly = false }) {
    super();
    this.host = host;
    // A pool from the public list: only to a public address (see NOT_PUBLIC).
    // One the owner typed in may well be on their own network.
    this.publicOnly = publicOnly;
    this.port = port;
    this.label = label;
    this.socket = null;
    this.buffer = '';
    this.stopped = false;
    this.reconnectDelayMs = 2000;
    // Deliberately generous (6h default) - block gaps well over an hour are
    // rare but expected (exponential distribution, no upper bound), and
    // this is only a backstop; setKeepAlive below is the fast path for
    // detecting an actually-dead socket. See config.js for the full math.
    this.idleTimeoutMs = idleTimeoutMs;
    this.authorizeAddress = authorizeAddress;
    this.notifyCount = 0;
    this.authorized = null; // null = no response yet, true/false = pool's answer
    this._connectedAt = null;
    this._readyAt = null;
    this._heartbeatTimer = null;
    // Gaps between this pool's jobs (kept across reconnects: the rhythm is
    // the pool's), and when the current connection last brought one.
    this._gaps = [];
    this._lastNotifyAt = null;
    this._silenceTimer = null;
    // Why the current connection ended, for the log: set by whoever ends it.
    this._closeReason = null;
  }

  start() {
    this.stopped = false;
    this._connect();
  }

  // When the open connection was made, null while there is none: a pool
  // with no connection when a race ran is not charged a miss for it.
  get connectedSince() {
    return this._connectedAt;
  }

  // When the open connection brought its first job, null until it has. A
  // connection is not working until then: a pool may accept the socket and
  // take its time to authorise - ckpool took 20 seconds to two minutes on a
  // real node (25.11.2026) - and a block inside that wait finds a pool that
  // has the new job ready and no way yet to send it here. Charging that as a
  // miss blamed the pool for this end's handshake.
  get readySince() {
    return this._readyAt;
  }

  // How long this pool may stay quiet before its connection is replaced,
  // null while its rhythm is not known yet.
  silenceLimitMs() {
    if (this._gaps.length < SILENCE_GAPS_NEEDED) return null;
    const sorted = [...this._gaps].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    return Math.max(SILENCE_MIN_MS, SILENCE_FACTOR * median);
  }

  // Measured from the last job, or, on a connection that has brought none
  // yet, from when it opened: a pool that accepts the socket and never
  // authorises would otherwise only be noticed by the six-hour idle timeout.
  // A connection still waiting for its first job gets at least five minutes:
  // the same ckpool took up to two to authorise a new connection, and one cut
  // off in that wait would only start it over.
  // The first-job wait does not need the rhythm: a pool new to this worker has
  // none learned yet, and it used to be let off until the six-hour idle
  // timeout - which any other line from the pool kept resetting (outside
  // review R-2611-05, 26.11.2026).
  silentTooLong(now = Date.now()) {
    const limit = this.silenceLimitMs();
    if (this._lastNotifyAt == null) {
      return this._connectedAt != null && now - this._connectedAt > Math.max(limit || 0, SILENCE_FIRST_JOB_MS);
    }
    // A job came, but too few gaps yet to know the pool's rhythm: a long,
    // finite wait instead of none, or a pool that sent one job and then only
    // other lines was charged a miss for every block from then on (R-2711-10).
    // Long enough for a pool that sends jobs only on a new block and a slow
    // hour of blocks.
    return now - this._lastNotifyAt > (limit == null ? SILENCE_UNLEARNED_MS : limit);
  }

  stop() {
    this.stopped = true;
    this._connectedAt = null;
    this._readyAt = null;
    clearInterval(this._silenceTimer);
    this._silenceTimer = null;
    clearTimeout(this._reconnectTimer);
    if (this.socket) this.socket.destroy();
  }

  _connect() {
    if (this.stopped) return;
    const socket = net.connect({ host: this.host, port: this.port, ...(this.publicOnly ? { lookup: publicLookup } : {}) });
    this.socket = socket;

    socket.setNoDelay(true);
    // TCP-level keepalive: the real, fast way we notice a connection has
    // actually died (peer gone, NAT/firewall silently dropped the mapping,
    // half-open socket after a network blip) - it works entirely at the OS
    // level and needs no application data, so it isn't fooled by Bitcoin
    // just taking a while between blocks. First probe after 30s idle, then
    // OS-default probe interval/retry count (Linux default: ~9 probes,
    // ~75s apart) - typically well under 15 minutes to detect a truly dead
    // peer, independent of the app-level idleTimeoutMs backstop below.
    socket.setKeepAlive(true, 30_000);
    // NOTE: this used to be a flat 30000ms, which destroyed and reconnected
    // every pool socket roughly every 30 seconds - long before a real block
    // (average ~10 minutes apart) had a chance to arrive. That churn is the
    // most likely reason the race looked like it wasn't working: connections
    // rarely stayed open long enough to ever witness a genuine mining.notify.
    // It is now a generous last-resort backstop (see idleTimeoutMs above),
    // not the primary dead-connection detector - that job belongs to
    // setKeepAlive just above, which doesn't get confused by a genuinely
    // long gap between blocks.
    socket.setTimeout(this.idleTimeoutMs);

    socket.on('connect', () => {
      this.buffer = '';
      this.notifyCount = 0;
      this.authorized = null;
      this._connectedAt = Date.now();
      this._readyAt = null;
      this._lastNotifyAt = null;
      this._closeReason = null;
      const subscribe = JSON.stringify({ id: 1, method: 'mining.subscribe', params: ['peer-lab/1.0'] });
      socket.write(`${subscribe}\n`);
      // Many stratum servers - solo-mining ckpool-based ones especially,
      // which is what GoBrrr Pool and most public solo pools run - only
      // broadcast mining.notify to a session that has successfully
      // authorized, AND validate the authorize username as a real Bitcoin
      // address (since solo payouts go straight to whoever finds the
      // block). A bare subscribe, or an authorize with a made-up
      // non-address username, both leave us subscribed but silent forever -
      // this was very likely the actual reason the race produced no data
      // even after the idle-timeout fix kept connections open. We never
      // submit shares, so the address doesn't need to be ours - see
      // config.js stratumAuthorizeAddress for why this specific one.
      // The worker name is a common one, not the app's: the app's own name
      // would tell every pool which of its connections ran it.
      const authorize = JSON.stringify({ id: 2, method: 'mining.authorize', params: [`${this.authorizeAddress}.worker1`, 'x'] });
      socket.write(`${authorize}\n`);
      this.emit('connect');
      this._startHeartbeat();
      this._silenceTimer = setInterval(() => {
        if (!this.silentTooLong()) return;
        const since = this._lastNotifyAt != null ? this._lastNotifyAt : this._connectedAt;
        const usual = this.silenceLimitMs();
        this._closeReason = `${this._lastNotifyAt != null ? 'silent' : 'no job'} for ${Math.round((Date.now() - since) / 1000)} s${usual != null ? `, usually every ${Math.round(usual / SILENCE_FACTOR / 1000)} s` : ''}`;
        socket.destroy();
      }, SILENCE_CHECK_MS);
      this._silenceTimer.unref?.();
    });

    // IMPORTANT: the timestamp is captured here, at the raw 'data' event,
    // before any buffering/JSON parsing happens.
    socket.on('data', (chunk) => {
      const receivedAtHr = process.hrtime.bigint();
      // The wall clock at the same instant. hrtime says how far apart two
      // pools' jobs arrived; this says WHEN, on the clock the app's other
      // processes stamp their own events with - which is what lets a race be
      // laid next to the moment Core announced the block.
      const receivedAtMs = Date.now();
      this._handleChunk(chunk, receivedAtHr, receivedAtMs);
    });

    socket.on('timeout', () => socket.destroy(new Error('idle timeout')));
    socket.on('error', (err) => {
      if (!this._closeReason) this._closeReason = err.message;
      this.emit('socketError', err);
    });
    socket.on('end', () => {
      if (!this._closeReason) this._closeReason = 'closed by the pool';
    });
    socket.on('close', () => {
      this._stopHeartbeat();
      clearInterval(this._silenceTimer);
      this._silenceTimer = null;
      const heldMs = this._connectedAt ? Date.now() - this._connectedAt : 0;
      // A connection that held is dialled again at once: it worked a moment
      // ago, and every second without it is a second a block can fall into.
      // One that never held waits, longer each time, so a pool that accepts
      // and drops at once is not redialled every few seconds.
      // A connection closed for bringing no job did not hold, however long
      // it stood: dialled again at once, a pool that never sends one would
      // cost a connection every five minutes for good.
      const noJob = this._lastNotifyAt == null && /^no job/.test(this._closeReason || '');
      const held = heldMs >= HELD_MS && !noJob;
      const waitMs = this.stopped ? null : held ? 0 : noJob ? Math.max(this.reconnectDelayMs, 60_000) : this.reconnectDelayMs;
      this.emit('disconnect', {
        reason: this._closeReason || (this.stopped ? 'stopped' : 'connection lost'),
        heldMs,
        jobs: this.notifyCount,
        nextTryMs: waitMs,
      });
      if (!this.stopped) {
        this._connectedAt = null;
        this._readyAt = null;
        this._lastNotifyAt = null;
        clearTimeout(this._reconnectTimer);
        // Spread a little: pools cut off together (this node's line went
        // down) would otherwise retry in step for good.
        const jittered = waitMs ? Math.round(waitMs * (0.8 + 0.4 * Math.random())) : 0;
        this._reconnectTimer = setTimeout(() => this._connect(), jittered);
        this.reconnectDelayMs = held ? 2000
          : noJob ? Math.min(Math.max(this.reconnectDelayMs * 2, 60_000), 30 * 60_000)
            : Math.min(this.reconnectDelayMs * 1.5, 30000);
      }
    });
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._heartbeatTimer = setInterval(() => {
      this.emit('heartbeat', {
        connectedMs: Date.now() - this._connectedAt,
        notifyCount: this.notifyCount,
        authorized: this.authorized,
      });
    }, HEARTBEAT_INTERVAL_MS);
    this._heartbeatTimer.unref?.();
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _handleChunk(chunk, receivedAtHr, receivedAtMs) {
    this.buffer += chunk.toString('utf8');
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      // The same limit for a line that arrived whole in one chunk: before,
      // only an unterminated rest was measured, and a terminated line of any
      // size went to JSON.parse.
      if (Buffer.byteLength(line, 'utf8') > MAX_STRATUM_LINE_BYTES) {
        this._tooLong();
        return;
      }
      this._handleLine(line, receivedAtHr, receivedAtMs);
    }
    // Checked after the loop, so a legitimate burst of complete lines in one
    // chunk is never the thing that trips it. What is left here is one
    // unterminated line, and only that is measured.
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_STRATUM_LINE_BYTES) this._tooLong();
  }

  _tooLong() {
    this.buffer = '';
    this.emit('protocolError', {
      reason: 'line exceeds maximum size',
      limitBytes: MAX_STRATUM_LINE_BYTES,
    });
    this.socket?.destroy(new Error('stratum line exceeds maximum size'));
  }

  _handleLine(line, receivedAtHr, receivedAtMs) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // ignore malformed/partial lines from misbehaving pools
    }
    if (!msg || typeof msg !== 'object') return; // "null", a bare number: not a message
    if (msg.method === 'mining.notify' && Array.isArray(msg.params) && msg.params.length >= 9) {
      const [, prevhash, , , merkle, , , , cleanJobs] = msg.params;
      if (typeof prevhash !== 'string' || !PREVHASH_RE.test(prevhash)) {
        this.emit('protocolError', { reason: 'mining.notify without a usable prevhash' });
        return;
      }
      this.notifyCount += 1;
      if (this.notifyCount === 1) {
        // The wait before the next dial stays as grown: one job is not proof,
        // and a pool that sends one and drops us was dialled every 2 s for
        // good (review 22.12.2026). A connection that held resets it (close).
        // Half a minute at most, though: a pool back from a long silence was
        // left out for up to 30 minutes when that first connection dropped.
        this.reconnectDelayMs = Math.min(this.reconnectDelayMs, FIRST_JOB_MAX_WAIT_MS);
        this._readyAt = receivedAtMs;
      }
      if (this._lastNotifyAt != null && receivedAtMs - this._lastNotifyAt >= SILENCE_GAP_MIN_MS) {
        this._gaps.push(receivedAtMs - this._lastNotifyAt);
        if (this._gaps.length > SILENCE_GAPS_KEPT) this._gaps.shift();
      }
      this._lastNotifyAt = receivedAtMs;
      this.emit('notify', {
        prevhash,
        cleanJobs: Boolean(cleanJobs),
        // Whether the job carries transactions beyond the coinbase: an empty
        // merkle branch is a coinbase-only job. Null when the pool sent no
        // list there. How full the block would be cannot be read from it.
        withTxs: Array.isArray(merkle) ? merkle.length > 0 : null,
        receivedAtHr,
        receivedAtMs,
        // The first job of a connection is the one the pool is already working
        // on - sent because somebody just subscribed, not because anything
        // happened. Its arrival is timed from our own handshake, so it cannot
        // be raced; stratum-race.js has the full argument. notifyCount is
        // reset on every 'connect', so this is per connection, not per process.
        firstAfterConnect: this.notifyCount === 1,
      });
      return;
    }
    if (msg.id === 2) {
      // Response to our own mining.authorize call - purely informational.
      // Some pools don't require it at all and notify regardless; a
      // rejection here is only useful for debugging, never fatal.
      this.authorized = Boolean(msg.result);
      // The pool's error as short text: a deeply nested value parses fine and
      // then overflows the stack when logged, which ended the worker (R-2611-05).
      this.emit('authorizeResult', { ok: this.authorized, error: msg.error == null ? null : shortText(msg.error) });
    }
  }
}

module.exports = { StratumPoolConnection, isPublicAddress };
