'use strict';

/**
 * Who brings transactions: recorded per session, shown in a peer's detail (21.12.2026).
 *
 * Core's getpeerinfo has last_transaction, the time this peer last sent a
 * transaction that went into the mempool as new (net_processing.cpp in 32.1:
 * set only there, so a duplicate, an orphan or one inside a compact block does
 * not count). When it moved between two polls, the peer was the first with at
 * least one transaction in those seconds. Counted per session: in how many of
 * the polls it was and how many seconds they covered, plus the bytes of tx,
 * inv and getdata it sent and of inv and getdata this node sent it, which Core
 * keeps per connection anyway. Its getdata asks us for something, ours asks
 * it: a peer that is told of much and never asks fits the inv-eater pattern.
 *
 * Nothing is written on each poll: the counts sit here and go to the session's
 * row every few minutes, as deltas, so a restart of the profiler loses at most
 * the last few minutes and never counts a poll twice. A poll that brought the
 * same copy of the list as the one before (the peers service hands out one
 * copy for a while) is not counted, so a copy seen twice is not read as a
 * quiet poll.
 */

const db = require('./db');

const open = new Map(); // `${id}|${addr}|${conntime}` -> counts
let lastAtMs = null;

// Core's connection id too, like the profiler's sessions (R-0712-06): two
// connections to one address in the same second are two sessions.
const keyOf = (p) => `${p.id}|${p.addr}|${p.conntime}`;
const bytes = (m, k) => (m && Number.isFinite(m[k]) ? m[k] : null);

function note(peers, atMs) {
  if (!Array.isArray(peers) || atMs === lastAtMs) return;
  lastAtMs = atMs;
  const seen = new Set();
  for (const p of peers) {
    if (!p || typeof p.addr !== 'string' || typeof p.conntime !== 'number') continue;
    const key = keyOf(p);
    seen.add(key);
    let e = open.get(key);
    if (!e) {
      e = { addr: p.addr, coreId: typeof p.id === 'number' ? p.id : null, startedAt: p.conntime * 1000, seen: false, lastAt: null, lastTx: 0, polls: 0, newPolls: 0, observedMs: 0, rx: {}, sent: {}, gone: false };
      open.set(key, e);
    }
    const lt = typeof p.last_transaction === 'number' ? p.last_transaction : 0;
    // The first reading of a session is the baseline: what it brought before
    // this process saw it is not known.
    if (e.seen) {
      e.polls += 1;
      if (lt > e.lastTx) e.newPolls += 1;
      // The time the poll covered: a poll that failed in between makes it
      // longer than 15 s, and a rate per hour has to know (R-0612-01).
      e.observedMs += Math.max(0, atMs - e.lastAt);
    }
    e.seen = true;
    e.lastAt = atMs;
    if (lt > e.lastTx) e.lastTx = lt;
    const r = p.bytesrecv_per_msg;
    e.rx = { tx: bytes(r, 'tx'), inv: bytes(r, 'inv'), getdata: bytes(r, 'getdata') };
    const t = p.bytessent_per_msg;
    e.sent = { inv: bytes(t, 'inv'), getdata: bytes(t, 'getdata') };
  }
  for (const [key, e] of open) if (!seen.has(key)) e.gone = true;
}

let stmt = null;
function flush() {
  if (!open.size) return 0;
  if (!stmt) {
    stmt = db.instance.prepare(
      `UPDATE peer_session
          SET tx_polls = COALESCE(tx_polls, 0) + ?,
              tx_new_polls = COALESCE(tx_new_polls, 0) + ?,
              last_tx_at = CASE WHEN ? > 0 THEN MAX(COALESCE(last_tx_at, 0), ?) ELSE last_tx_at END,
              rx_tx_bytes = MAX(COALESCE(rx_tx_bytes, 0), COALESCE(?, 0)),
              rx_inv_bytes = MAX(COALESCE(rx_inv_bytes, 0), COALESCE(?, 0)),
              rx_getdata_bytes = MAX(COALESCE(rx_getdata_bytes, 0), COALESCE(?, 0)),
              tx_observed_s = COALESCE(tx_observed_s, 0) + ?,
              sent_inv_bytes = MAX(COALESCE(sent_inv_bytes, 0), COALESCE(?, 0)),
              sent_getdata_bytes = MAX(COALESCE(sent_getdata_bytes, 0), COALESCE(?, 0))
        WHERE id = (SELECT ps.id FROM peer_session ps JOIN peer p ON p.id = ps.peer_id
                     WHERE p.address = ? AND ps.started_at = ? AND (? IS NULL OR ps.core_peer_id = ?)
                     ORDER BY ps.id DESC LIMIT 1)`,
    );
  }
  let written = 0;
  db.instance.transaction(() => {
    for (const e of open.values()) {
      // Any counter Core gave counts (R-0712-06): a short session that only
      // announced, with no tx field at all, still keeps its inv and getdata.
      const anyBytes = [e.rx.tx, e.rx.inv, e.rx.getdata, e.sent.inv, e.sent.getdata].some((b) => b != null);
      if (e.polls || e.newPolls || anyBytes) {
        // Whole seconds written, the rest kept for the next time.
        const secs = Math.floor(e.observedMs / 1000);
        stmt.run(e.polls, e.newPolls, e.lastTx, e.lastTx, e.rx.tx, e.rx.inv, e.rx.getdata,
          secs, e.sent.inv, e.sent.getdata, e.addr, e.startedAt, e.coreId, e.coreId);
        e.flushedS = secs;
        written += 1;
      }
    }
  }).immediate();
  // Only once it is written: a failed write keeps the counts for the next try.
  for (const [key, e] of open) {
    e.polls = 0;
    e.newPolls = 0;
    e.observedMs -= (e.flushedS || 0) * 1000;
    e.flushedS = 0;
    if (e.gone) open.delete(key);
  }
  return written;
}

// Tests need a clean slate between cases.
function reset() {
  open.clear();
  lastAtMs = null;
  stmt = null;
}

module.exports = { note, flush, reset };
