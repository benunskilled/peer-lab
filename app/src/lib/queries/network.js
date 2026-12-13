'use strict';

const db = require('../db');
const syncHelp = require('../sync-help');

// A template older than this says little about the mempool now.
const TEMPLATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The newest template this app read: how many transactions it would carry at
 * each fee rate (lib/template-fees.js), and the node's own blockmintxfee.
 * The read five minutes on when there is one: that is the mempool a block
 * found between two blocks would be built from. Null when Stratum Race reads
 * no templates, as on a node without a pool of its own.
 */
function latestTemplate(nowMs = Date.now()) {
  const row = db.instance.prepare(`
    SELECT template_fees AS fees, template_fees_mid AS mid, template_minfee AS minfee, detected_at AS at
      FROM relay_race
     WHERE template_fees IS NOT NULL AND detected_at >= ?
     ORDER BY id DESC LIMIT 1`).get(nowMs - TEMPLATE_MAX_AGE_MS);
  if (!row) return null;
  let rates = null;
  try { rates = JSON.parse(row.mid || row.fees); } catch { return null; }
  if (!Array.isArray(rates) || !rates.length) return null;
  // Every rate under the node's own setting reads as the whole template.
  return { at: row.at, minfee: row.minfee, tx: rates[0][1], rates: rates.map(([rate, n]) => [rate, n]) };
}

/**
 * What this node does for the network, for the card at the top: who synced
 * from it, and the template a block it finds would carry. Which peers take its
 * new blocks first is the peer list's (hb_from), on the page already.
 */
function networkHelp(nowMs = Date.now()) {
  return { helped: syncHelp.summary(), template: latestTemplate(nowMs) };
}

module.exports = { networkHelp, latestTemplate };
