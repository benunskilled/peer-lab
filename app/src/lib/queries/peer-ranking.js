'use strict';

/**
 * The peer ranking: one statement, one snapshot of the recent window, and the
 * order the rest of the app reads peers in.
 *
 * Both caches here exist for the same reason - this is asked for several times
 * a minute, by the dashboard and by Slot Fill, and it is the only query in
 * the app whose cost would otherwise grow with the node's own lifetime.
 */

const db = require('../db');
const config = require('../config');
const { mapRankingRow } = require('./ranking-row');

// The ranking statement is 60 lines of joins and is re-run several times a
// minute; parsing and planning it every time was measurable, unlike the
// small statements elsewhere in this file. Prepared once, on first use, and
// held for the life of the process (see nthLatencyStmt below for the same
// pattern).
let peerRankingStmt = null;
let liveTipStmt = null;

// The slot fill's candidates on trial: a list, or one object as versions
// with one trial at a time stored it.
function slotFillTrialAddresses() {
  try {
    const row = db.instance.prepare(`SELECT value FROM meta WHERE key = 'slot_fill_trial'`).get();
    if (!row) return new Set();
    const v = JSON.parse(row.value);
    return new Set((Array.isArray(v) ? v : [v]).map((t) => t && t.address).filter(Boolean));
  } catch {
    return new Set();
  }
}

// An inbound peer comes back from a new port almost every time, and each
// ip:port is a peer of its own here, so its blocks are spread over many rows
// and the one connected now shows little of them. For the peer list only,
// a live inbound peer on IPv4 or IPv6 carries the totals of every address
// of its IP that ever connected in (ipFirst, ipEligible). Never over Tor,
// I2P, CJDNS or a local address: there every peer comes in from the same
// proxy address. The ranking and Slot Fill keep counting per address.
// Only the same software adds up (09.12.2026): one IP ran a Core node that
// brought blocks first and, beside it, a tool with no services - the tool's
// row showed the node's blocks. "/Satoshi:31.1.0/" and "/Satoshi:31.0.0/" are
// one software; "/btcwire:0.5.0/" is another.
// A block counts once for an IP, however many of its connections were there
// for it (review 28.12.2026: 36 of 347 counted twice). Read from the blocks'
// own rows, so past their 90 days (relayObservationRetentionDays) a second
// connection counts again.
let ipTotalsStmt;
let ipRepeatsStmt;
let lastRaceStmt;
// Two connections of one IP over thousands of blocks are thousands of rows:
// read again only when a block came.
let repeats = { race: null, byKey: new Map() };
const likeEscape = (t) => t.replace(/[\\%_]/g, (c) => `\\${c}`);
// The LIKE pattern for a user agent's software: its first name, any version.
function softwarePattern(subver) {
  const ua = subver || '';
  // A program on btcd's library is named second (/btcwire:0.5.0/paymoney:…/):
  // btcwire alone would put neutrino, utreexod and the rest together (review).
  const lib = /^\/btcwire:[^/]*\/([^:/]+)([:/])/.exec(ua);
  if (lib) return `/btcwire:%/${likeEscape(lib[1])}${lib[2]}%`;
  // The name with the mark after it as written: /node-stratum/ has no ":".
  const m = /^\/([^:/]*)([:/])/.exec(ua);
  return m && m[1] ? `/${likeEscape(m[1])}${m[2]}%` : likeEscape(ua);
}
function addIpTotals(raw, rows) {
  if (!ipTotalsStmt) {
    // A range on the address index: every "host:port" sorts between "host:"
    // and "host;" (";" follows ":").
    ipTotalsStmt = db.instance.prepare(`
      SELECT COALESCE(SUM(prs.eligible), 0) AS eligible, COALESCE(SUM(prs.first), 0) AS first, COUNT(*) AS n
        FROM peer p JOIN peer_relay_stats prs ON prs.peer_id = p.id
       WHERE p.address >= ? AND p.address < ?
         AND EXISTS (SELECT 1 FROM peer_session s WHERE s.peer_id = p.id AND s.direction = 'inbound'
                       AND COALESCE(s.subver, '') LIKE ? ESCAPE '\\')`);
    ipRepeatsStmt = db.instance.prepare(`
      SELECT COUNT(*) - COUNT(DISTINCT o.race_id) AS n
        FROM peer p JOIN relay_observation o ON o.peer_id = p.id
       WHERE p.address >= ? AND p.address < ?
         AND EXISTS (SELECT 1 FROM peer_session s WHERE s.peer_id = p.id AND s.direction = 'inbound'
                       AND COALESCE(s.subver, '') LIKE ? ESCAPE '\\')`);
    lastRaceStmt = db.instance.prepare('SELECT MAX(id) AS id FROM relay_race');
  }
  const race = lastRaceStmt.get().id;
  if (race !== repeats.race) repeats = { race, byKey: new Map() };
  const byHost = new Map();
  raw.forEach((r, i) => {
    if (r.liveDirection !== 'inbound' || !['ipv4', 'ipv6'].includes(r.coreNetwork)) return;
    const host = r.address.slice(0, r.address.lastIndexOf(':'));
    if (!host) return;
    const key = `${host} ${softwarePattern(r.client)}`;
    if (!byHost.has(key)) {
      const args = [`${host}:`, `${host};`, softwarePattern(r.client)];
      const t = ipTotalsStmt.get(...args);
      if (t.n > 1) {
        if (!repeats.byKey.has(key)) repeats.byKey.set(key, ipRepeatsStmt.get(...args).n);
        t.eligible -= repeats.byKey.get(key);
      }
      byHost.set(key, t);
    }
    const t = byHost.get(key);
    // More firsts on as many blocks: the IP's other connection brought them.
    if (t.eligible > rows[i].eligible || (t.eligible === rows[i].eligible && t.first > rows[i].first)) {
      rows[i].ipFirst = t.first;
      rows[i].ipEligible = t.eligible;
    }
  });
}

function peerRanking() {
  const now = Date.now();
  if (!peerRankingStmt) {
    peerRankingStmt = db.instance.prepare(peerRankingSql());
  }
  if (!liveTipStmt) {
    // The tip as the live peers know it, for the fork flag: the small live
    // index, ~200 rows.
    liveTipStmt = db.instance.prepare(
      'SELECT MAX(synced_headers) AS tip FROM peer_session INDEXED BY idx_peer_session_live WHERE ended_at IS NULL');
  }
  const liveTip = liveTipStmt.get()?.tip || 0;
  const raw = peerRankingStmt.all();
  const rows = raw.map(mapRankingRow(now, liveTip));
  addIpTotals(raw, rows);

  // The manual peers the slot fill has on trial (peer-rotation/fill.js): in
  // their slots, but only for good once Core has connected to them.
  const onTrial = slotFillTrialAddresses();
  if (onTrial.size) {
    for (const r of rows) {
      if (r.trusted && onTrial.has(r.address)) {
        r.onTrial = true;
        r.status = 'TESTING';
      }
    }
  }

  // Ordered by the blocks delivered first; between two with the same count
  // the one that needed fewer blocks for it, then the lower ping, and the
  // address so the order never wobbles.
  return rows.sort((a, b) => {
    const sa = a.score == null ? -1 : a.score;
    const sb = b.score == null ? -1 : b.score;
    if (sa !== sb) return sb - sa;
    if (a.eligible !== b.eligible) return a.eligible - b.eligible;
    const pa = a.minPingMs == null ? Infinity : a.minPingMs;
    const pb = b.minPingMs == null ? Infinity : b.minPingMs;
    if (pa !== pb) return pa - pb;
    return a.address < b.address ? -1 : a.address > b.address ? 1 : 0;
  });
}

/**
 * The peer table is deliberately never pruned for any peer that has ever been
 * connected when a block landed (see config.js) - it only grows. This query
 * therefore has to say what it wants: peers that are connected right now, or
 * that are manual. Nothing else is displayed by the dashboard or acted on by
 * Slot Fill, and without the filter every request materialised, sorted
 * and serialised every peer the node had ever seen in order to render ten rows.
 *
 * The two aggregate joins are correlated subqueries rather than derived tables
 * for the same reason: as derived tables SQLite computed them across the whole
 * of peer_session before the join could discard them again.
 */
function peerRankingSql() {
  return `SELECT
         p.id,
         p.address,
         tp.label AS trustedLabel,
         tp.created_at AS trustedSince,
         (tp.address IS NOT NULL) AS trusted,
         COALESCE(tp.kept, 0) AS kept,
         COALESCE(prs.eligible, 0) AS eligible,
         COALESCE(prs.first, 0) AS first,
         os.direction AS liveDirection,
         os.connection_type AS liveConnectionType,
         -- Core's network for the live session, falling back to the most
         -- recent closed one so an offline manual peer keeps its label.
         COALESCE(os.network, latest.network) AS coreNetwork,
         os.min_ping_ms AS liveMinPingMs,
         os.last_ping_ms AS liveLastPingMs,
         os.hb_to AS liveHb,
         os.hb_from AS liveHbFrom,
         -- Who brings transactions (tx-supply.js): the live session's checks
         -- and those in which this peer had a new one, written every 5 min.
         os.tx_polls AS liveTxPolls,
         os.tx_new_polls AS liveTxNewPolls,
         -- Correlated rather than a derived table: as a GROUP BY over the
         -- whole of peer_session it was computed for every peer that table
         -- has ever held, then thrown away by the join.
         (SELECT COUNT(*) FROM peer_session s WHERE s.peer_id = p.id) AS sessionsCount,
         -- Has Core ever actually held a manual connection to this peer? Not
         -- the same as being in the manual set: an address can sit there for
         -- days without Core ever getting a connection to stand up, which is
         -- what a peer that only ever dialled IN looks like. The padlock's
         -- protection against retiring hangs on this, so a bad address cannot
         -- hold one of eight slots forever.
         EXISTS (SELECT 1 FROM peer_session s WHERE s.peer_id = p.id AND s.connection_type = 'manual') AS everManual,
         -- What the peer said about itself comes from a session in which it
         -- said something: one that got as far as its version message (a
         -- client name) or a ping, which Core only sends after the
         -- handshake. A connection that never finished its handshake reports
         -- no client and no services - not the same as a peer that announces
         -- none. Taking "latest" by start time picked such a connection when
         -- Core opened two in the same second, or retried a peer and failed,
         -- and a working node read "offers no services" for hours. NULL when
         -- no session ever finished: unknown, not "nothing".
         COALESCE(os.subver, known.subver) AS client,
         CASE WHEN os.subver IS NOT NULL OR os.min_ping_ms IS NOT NULL THEN os.services ELSE known.services END AS services,
         COALESCE(os.synced_headers, latest.syncedHeaders) AS syncedHeaders,
         latest.latestEndedAt AS latestEndedAt
       FROM peer p
       LEFT JOIN trusted_peer tp ON tp.address = p.address
       -- Two GROUP BY passes over the whole of relay_observation used to sit
       -- here. That table holds a row per peer per block (only the rows past
       -- the relay retention go), so their cost grew with the history;
       -- peer_relay_stats holds the same totals as one row per peer, kept
       -- exact by triggers on relay_observation itself (see db.js), so it
       -- cannot drift.
       LEFT JOIN peer_relay_stats prs ON prs.peer_id = p.id
       LEFT JOIN peer_session os ON os.peer_id = p.id AND os.ended_at IS NULL
       LEFT JOIN (
         -- Most recent session's subver + end time per peer, live or not, so
         -- a currently-offline manual peer still shows the client it last
         -- ran, and how long ago it dropped (ended_at is NULL for the
         -- session actually still live, in which case there's nothing to
         -- report here - offline duration only ever comes from a peer's
         -- most recent CLOSED session).
         SELECT ps.peer_id, ps.subver, ps.network, ps.services, ps.synced_headers AS syncedHeaders, ps.ended_at AS latestEndedAt
         FROM peer_session ps
         WHERE ps.id = (
           SELECT id FROM peer_session ps2
           WHERE ps2.peer_id = ps.peer_id
           ORDER BY started_at DESC LIMIT 1
         )
       ) latest ON latest.peer_id = p.id
       -- Driven by p.id, so it runs once per peer: newest first along
       -- idx_peer_session_peer_started, stopping at the first that finished.
       LEFT JOIN peer_session known ON known.id = (
         SELECT k.id FROM peer_session k
         WHERE k.peer_id = p.id AND (k.subver IS NOT NULL OR k.min_ping_ms IS NOT NULL)
         ORDER BY k.started_at DESC LIMIT 1
       )
       -- Only what anything actually consumes: live peers and manual ones.
       --
       -- Written as a subquery on p.id rather than as a predicate reading
       -- "os.peer_id IS NOT NULL OR tp.address IS NOT NULL", which reads more
       -- naturally and is a trap: as a predicate on the join result it can only be applied AFTER
       -- the join, so SQLite walked every row of the peer table - which by
       -- design never shrinks - doing five index seeks each, to return ~200
       -- rows. The plan opened with SCAN p, and the cost tracked the number of
       -- peers the node had ever seen: 1.6ms on a fresh install, 8ms after a
       -- year, 23ms on a busy one. This form drives the query from the two
       -- small sets instead, and the plan opens with a primary-key search.
       WHERE p.id IN (
         SELECT peer_id FROM peer_session INDEXED BY idx_peer_session_live WHERE ended_at IS NULL
         UNION
         SELECT id FROM peer WHERE address IN (SELECT address FROM trusted_peer)
       )
       -- No ORDER BY: peerRanking() sorts these rows in JavaScript.
       `;
}

module.exports = { peerRanking };
