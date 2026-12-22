'use strict';

/**
 * How Bassin really hears of new blocks, from its own log (21.12.2026).
 *
 * The Bitcoin Node app's IPC switch is only what Bassin was offered: CKPool
 * looks for Core's IPC socket once, at its start, and takes ZMQ for good when
 * the socket is not there yet (ckpool @7b6cfe8 stratifier.c L11459; Bassin's
 * start script waits 30 s for it, bassin-ui deploy/ckpool-start.sh L71-81).
 * Turned on in Bitcoin Node and Bassin loaded while Core was still starting,
 * the switch said IPC while Bassin took ZMQ (241 ms). And this app reads the
 * switch only at its own start.
 *
 * Over IPC CKPool logs "IPC block hash ... height ..." for every block, the
 * line before "Block hash changed to ..."; over ZMQ that line is missing.
 * Bassin serves the log at /ckpool.log (its README, "Container deployment").
 * Read are the last 16 KB, at most every five minutes and only while the
 * dashboard asks for a race with Bassin in it. Of the log only those two kinds
 * of line are looked at and nothing of it is kept: it also names the workers.
 * Not reachable, or no block seen yet: unknown, and the switch decides. A
 * tail without a block (a long gap between two) keeps what was known.
 */

const URL_ = 'http://bassin_ui_1:8080/ckpool.log';
const TAIL_BYTES = 16384;
const EVERY_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 3000;

let seen = null;      // 'ipc' | 'zmq' | null
let lastTry = -Infinity;
let busy = false;
let fetchImpl = (...a) => fetch(...a);

// From the log's tail: the newest block line, and whether CKPool's IPC line
// for the same block came before it. The IPC line has the hash in the other
// byte order (c406…0000 for 0000…06c4). No block line: null.
const reversed = (hex) => hex.match(/../g).reverse().join('');
// `cut`: the text begins in the middle of the log, so an IPC line may be missing
// only because it was cut off.
function parse(text, cut = false) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = /Block hash changed to ([0-9a-f]{64})/.exec(lines[i]);
    if (!m) continue;
    const ipcHash = reversed(m[1]);
    for (let j = i - 1; j >= 0 && j >= i - 20; j -= 1) {
      if (lines[j].includes(`IPC block hash ${ipcHash}`)) return 'ipc';
    }
    return cut && i < 20 ? null : 'zmq';
  }
  return null;
}

async function read() {
  busy = true;
  lastTry = Date.now();
  try {
    const res = await fetchImpl(URL_, { headers: { Range: `bytes=-${TAIL_BYTES}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) { seen = null; return; }
    const text = await res.text();
    // A server that ignores Range sends the whole log: only its end counts.
    seen = parse(text.length > TAIL_BYTES * 2 ? text.slice(-TAIL_BYTES) : text, text.length >= TAIL_BYTES) || seen;
  } catch {
    seen = null;
  } finally {
    busy = false;
  }
}

// What is known now; asks again in the background when the last answer is
// five minutes old. Never waits for the answer.
function current() {
  if (!busy && Date.now() - lastTry >= EVERY_MS) read();
  return seen;
}

function _setFetchForTest(fn) { fetchImpl = fn; seen = null; lastTry = -Infinity; busy = false; }
const _readForTest = read;

module.exports = { current, parse, _setFetchForTest, _readForTest };
