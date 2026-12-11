'use strict';

/**
 * The rules the slot fill decides by - and nothing else.
 *
 * No database, no RPC, no sockets: everything here takes numbers or plain
 * ranking rows and returns an answer. The passes next door are about *doing*
 * things, and keeping the two apart is what makes the arithmetic that decides
 * who keeps a scarce slot readable on its own.
 */

const config = require('../config');

/**
 * How long this manual peer has been unreachable *as a manual peer*.
 *
 * Two clocks, and the answer is whichever started later. The obvious one is
 * the time since its last session closed. The other is the time since it
 * joined the manual set, and leaving it out was a genuine bug: a peer whose
 * last session ended five hours ago but which was added to the manual set one
 * minute ago is not five hours overdue, it is one minute old. Core has not
 * even had a chance to dial it yet.
 *
 * Reading only the session clock retired a peer re-added a minute ago on a
 * session that had ended hours before. Taking the later of the two clocks is
 * what stops it: being (re-)added restarts the grace period, which is what
 * "grace" means.
 *
 * Returns null when neither clock is known - "no evidence it is offline".
 *
 * `lostBetween` (clock.js) takes off the time the slot fill could not see:
 * Core down, or the clock stepping forward.
 */
function offlineForMs(peer, now, lostBetween = null) {
  if (peer.live) return null;
  const sinceLastSeen = peer.offlineSinceMs;
  const sinceAdded = peer.trustedSince != null ? now - peer.trustedSince : null;
  let off;
  if (sinceLastSeen == null) off = sinceAdded;
  else if (sinceAdded == null) off = sinceLastSeen;
  else off = Math.min(sinceLastSeen, sinceAdded);
  if (off == null || !lostBetween) return off;
  return Math.max(0, off - lostBetween(now - off, now));
}

/**
 * How long a manual peer may stay offline before its slot is reclaimed.
 *
 * Two lengths. A peer that has never delivered a block first gets an hour:
 * enough to ride out its node restarting or a network blip, and Core's address
 * book has plenty like it. A peer that has delivered at least one first has
 * shown it is a quick path to this node, and gets a day. Beyond that an empty
 * slot is better spent on another peer; one that should never lose its slot
 * gets the padlock.
 *
 * How often a peer was first no longer stretches the wait further: the slots
 * are spread for the paths they add, and a peer in Africa or on Tor is seldom
 * first however good a path it is.
 */
function offlineGraceMs(firstPct) {
  const hours = firstPct > 0 ? config.offlineGraceDeliveredHours : config.offlineGraceHours;
  return hours * 60 * 60 * 1000;
}

// Both only ever appear in a rotation-log note or a peer label, where a reader
// wants "3h" and "12.4%", not a millisecond count and fifteen decimal places.
function fmtHours(ms) {
  const hours = ms / 3600000;
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

module.exports = {
  offlineForMs,
  offlineGraceMs,
  fmtHours,
};
