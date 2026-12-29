'use strict';

// Peer/pool ranking is a slow-moving, historical stat, not a live combat
// feed - it doesn't need sub-10s freshness, and peerRanking() in particular
// runs several joined aggregate queries. Manual actions (add/remove/
// disconnect a peer, delete a pool) already trigger their own immediate
// refreshPeers()/refreshPools() call, so this interval only governs how
// stale the tables are allowed to get from someone else's activity (Core
// itself connecting/dropping peers) between clicks.
const REFRESH_MS = 20000;
// Slot Fill acts at most once every ten minutes, so its panel has no
// reason to be on the same schedule as the peer list.
const ROTATION_REFRESH_MS = 2 * 60 * 1000;
const ROTATION_TRIAL_REFRESH_MS = 20 * 1000;
// Which pool apps are installed: asked when the page opens, then every five
// minutes, the server's own pace (see refreshPools).
const LOCAL_POOLS_EVERY_MS = 5 * 60 * 1000;
// None installed yet: asked again after 10, 20, 40 and 80 seconds, the
// server's pace then (lib/local-pools.js, 11.12.2026), then every five minutes.
const LOCAL_POOLS_EMPTY_STEPS_MS = [10_000, 20_000, 40_000, 80_000];
let localPoolsAny = false;
let localPoolsEmpty = 0;
let localPoolsAtMs = 0;
// The dashboard's word on each peer (/api/peers/ranking) is fetched on the
// peer list's clock, not one of its own: with every second list (every 20s
// or so; the peers service polls every 10 s, main.go `interval`). The list
// is the other script's and pauses with the page; should
// it stop coming at all, the 20-second refresh asks once it is 45s old.
const RANKING_EVERY_MS = 18 * 1000;
const RANKING_MAX_AGE_MS = 45 * 1000;
let rankingAtMs = 0;
// New blocks no longer arrive by polling at all. /api/events is a
// Server-Sent Events stream the dashboard process feeds from Core's own ZMQ
// notification, so the ranking follows the block when it actually lands -
// and the old 5s poll (720 requests an hour to catch roughly six events) is
// gone entirely.
let lastRaceId = null; // null = "haven't loaded the latest race yet", not "no races"
let lastKnownHeight = null;
let MAX_MANUAL_PEERS = 8; // overwritten from /api/status once loaded (config.maxManualPeers)

// A read that hangs (a phone between networks) ends after this, so the next
// round can start (R-0312-02). Writes are left alone: cut off, it would not be
// known whether they happened.
const READ_TIMEOUT_MS = 20 * 1000;
async function api(path, options) {
  const read = !options || !options.method || options.method === 'GET';
  const signal = options && options.signal ? options.signal
    : read && typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(READ_TIMEOUT_MS) : undefined;
  const res = await fetch(path, {
    ...options,
    ...(signal ? { signal } : {}),
    headers: { 'Content-Type': 'application/json', ...(options && options.headers) },
  });
  // An answer cut off halfway is no answer: read as {} it showed Slot Fill
  // off and "No pools yet" (review 22.12.2026).
  const data = await res.json().catch((err) => { if (read && res.ok) throw err; return {}; });
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// One way to write each kind of number across the page (review R-0412-03):
// a missing value is NONE, a count has thousands commas, a time below a
// second is in ms and above it in s, a size steps B, kB, MB, GB.
const NONE = '\u2013';
const num = (n) => Number(n).toLocaleString('en-US');

function fmtMs(ms) {
  if (ms == null) return NONE;
  const n = Math.round(ms);
  if (Math.abs(n) < 1000) return `${n}\u00a0ms`;
  return `${(ms / 1000).toFixed(2)}\u00a0s`;
}

// The peer list writes its durations and pings with these two as well.
function fmtDuration(ms) {
  if (ms == null) return NONE;
  // A clock a moment ahead of Core's is not a negative age.
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  // "3d", not "3d 0h".
  if (d > 0) return h ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m ? `${h}h ${m}m` : `${h}h`;
  // Seconds below a minute, as the peer list writes it: "41s", not "0m".
  if (m === 0) return `${s}s`;
  return `${m}m`;
}

// Whole percent; a share that rounds to nothing is not 0%, and one short of
// all is not 100%.
function fmtPct(p) {
  if (p == null) return NONE;
  if (p > 0 && p < 0.5) return 'under 1%';
  if (p < 100 && p >= 99.5) return '99%';
  return `${Math.round(p)}%`;
}

// Disk used by the measurement data, traffic, and a peer's bytes: steps of
// 1000, as the peer list counts them, whole numbers up to a gigabyte and one
// decimal above it, and the number never apart from its unit.
function fmtBytes(bytes) {
  if (bytes == null) return NONE;
  const steps = [['B', 1], ['kB', 1e3], ['MB', 1e6], ['GB', 1e9], ['TB', 1e12]];
  let i = 0;
  // Step up where rounding would write 1000 of the smaller unit.
  while (i < 4 && Math.round(bytes / steps[i][1]) >= 1000) i += 1;
  const [unit, size] = steps[i];
  const v = unit === 'GB' || unit === 'TB' ? (bytes / size).toFixed(1) : num(Math.round(bytes / size));
  return `${v}\u00a0${unit}`;
}

// Software that does not pass blocks on at all. These peers are connected,
// they count in every total, and they can never win a block - a phone wallet
// has nothing to relay, a crawler is there to look, an indexer serves someone
// else's wallet. Measured over 2,270 peers on one node: 790 observations
// between them, not one first.
//
// The test is the user agent, which the peer writes itself, so it is a hint
// and not proof. That is fine for a colour: nothing is excluded from the
// ranking, nothing is decided - a green pill just stops claiming that this
// connection was ever in the running.
//
// Deliberately NOT in here: block-relay-only peers. They refuse transactions
// and pass blocks on, which is the opposite of this list.
//
// What a peer's name alone says - its kind, whether that kind can pass a
// block on, and the fork its service bits name - comes with each ranking row
// from the server (cannotRelay, misspelt, otherChain), which reads the peers
// service's own rules (lib/peer-rules.js). The page holds no rules of its own.

const ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
// subver (Client) is fully attacker-controlled - any P2P peer can set an
// arbitrary user-agent string - so it must never go into innerHTML
// unescaped. Applied to address/label too as cheap defense in depth.
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ESCAPE_MAP[c]);
}
// A number from this node inside a grey sentence, in the text's own colour so
// it stands out (07.12.2026). Fixed numbers of the explanation stay grey.
const hl = (x) => `<span class="hl">${x}</span>`;



// A table that does not fit its panel first gives up its least important
// columns, a step at a time (data-drop="1".."4" on the <th>: sessions, then
// session, ping and last the client; for the pools seen/miss, then
// host). Only when even that is too wide does each row turn
// into a small card of its own (see
// .table-wrap.cards in style.css) instead of scrolling sideways - on a phone,
// in practice. Cards came too early before: a laptop window a little narrower
// than usual already broke every table into ragged, wrapping lines.
// Decided by measuring, not by a fixed screen width, and for all tables
// together - one panel as cards and the next as a table looked like two
// different pages. The rows are re-rendered all the time, so the labels are
// put back after every change.
const DROP_LEVELS = 4;


function fitTables() {
  const y = window.scrollY;
  const wraps = [...document.querySelectorAll('.table-wrap')];
  for (const w of wraps) {
    const ths = [...w.querySelectorAll('thead th')];
    for (const tr of w.querySelectorAll('tbody tr')) {
      [...tr.children].forEach((td, i) => {
        const th = ths[i];
        if (!th || td.dataset.label != null) return;
        // A card has no room for "(last 500)": the value next to it says x/500 anyway.
        // A header may name a shorter label for the card (data-card: "Last").
        td.dataset.label = th.dataset.card || th.textContent.replace(/\s*\(.*\)\s*$/, '').trim();
        const col = [...th.classList].find((c) => c.startsWith('col-'));
        if (col) td.dataset.col = col;
        if (th.dataset.drop) td.dataset.drop = th.dataset.drop;
      });
    }
  }
  // Measuring from scratch means taking the cards away and laying out the full
  // table first: the page shrinks and grows again, and whatever the reader was
  // looking at jumps. That is only needed when the window got wider - a page
  // that needed cards at this width still needs them, and one that needed two
  // columns dropped still needs at least that. Otherwise the check starts
  // where the last one ended.
  const width = document.documentElement.clientWidth;
  const wider = width > fitState.width;
  fitState.width = width;
  if (fitState.cards && !wider) return false;
  // What the reader is looking at: the first heading or row at the top of the
  // window. When the layout changes, that stays where it was - restoring the
  // old scroll position instead threw the reader a screen or more down the
  // moment the tables above turned into taller cards.
  const anchor = window.scrollY > 0
    ? [...document.querySelectorAll('h2, h3, .table-wrap tbody tr')].find((e) => {
      // A hidden element has a rect of zeros.
      const r = e.getBoundingClientRect();
      return r.height > 0 && r.top >= 0;
    })
    : null;
  const anchorTop = anchor ? anchor.getBoundingClientRect().top : 0;
  const before = `${fitState.level}${fitState.cards}`;
  const tight = () => wraps.some((w) => w.clientWidth && w.scrollWidth > w.clientWidth + 1);
  if (wider) for (const w of wraps) w.classList.remove('cards');
  let level = wider ? 0 : fitState.level;
  for (; ; level++) {
    for (const w of wraps) w.dataset.drops = String(level);
    if (level === DROP_LEVELS || !tight()) break;
  }
  const cards = level === DROP_LEVELS && tight();
  for (const w of wraps) w.classList.toggle('cards', cards);
  fitState.level = level;
  fitState.cards = cards;
  if (anchor && anchor.isConnected && before !== `${level}${cards}`) {
    window.scrollBy(0, anchor.getBoundingClientRect().top - anchorTop);
    return true;
  }
  if (window.scrollY !== y) window.scrollTo(0, y);
  return false;
}

// The width of the last check and what it decided. The first check always
// counts as wider, so it measures from scratch.
const fitState = { width: -Infinity, level: 0, cards: false };
// What was last written, kept beside the element rather than in a data-
// attribute: a table's whole markup stood in the page twice.
const drawnHtml = new WeakMap();
let fitTimer = null;
const scheduleFit = () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitTables, 50); };
// Rows re-rendered are tables again until fitTables has run: it puts the
// labels back and decides between table and cards after every change.
// A class or attribute matters only where it can change the height of the
// page's content: inside main, and not the beating dot or the bar that rides
// along at the top.
const QUIET = '.live-dot, .stick';
// The peer list's status pill is redrawn every second: one line in the
// header, which cannot change whether a table fits.
const counts = (m) => !(m.target.closest && m.target.closest('#status'))
  && (m.type === 'childList' || (m.target.closest('main') && !m.target.closest(QUIET)));
// The peer list's half (block card, map, peer tables) has no .table-wrap and
// fits its own tables; its redraws every ten seconds only matter here when
// they change the width, as a scrollbar coming or going does (review
// 14.12.2026: each one ran this whole check).
const OTHER_HALF = '#tables, #mapCard, #blockCard';
const ours = (m) => !(m.target.closest && m.target.closest(OTHER_HALF));
new MutationObserver((list) => {
  const hits = list.filter(counts);
  if (hits.some(ours) || (hits.length && document.documentElement.clientWidth !== fitState.width)) fitTables();
}).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'open', 'hidden'] });
// Only a change of width can change whether the tables fit. On an iPhone the
// height changes all the time - Safari's toolbar shrinks and grows while the
// page scrolls - and measuring on each of those threw the reader up the page.
let fitWidth = window.innerWidth;
window.addEventListener('resize', () => {
  if (window.innerWidth === fitWidth) return;
  fitWidth = window.innerWidth;
  scheduleFit();
});
document.addEventListener('toggle', scheduleFit, true);

// Whether a cell is cut off depends on the screen, so it is decided when the
// pointer gets there. A link inside keeps its own hint and gets the full
// value in front of it.
document.addEventListener('mouseover', (e) => {
  const td = e.target.closest && e.target.closest('td[data-full]');
  if (!td) return;
  const cut = td.scrollWidth > td.clientWidth;
  const link = td.querySelector('a[data-tip]');
  if (link) link.title = (cut ? td.dataset.full + '\n' : '') + link.dataset.tip;
  else td.title = cut ? td.dataset.full : '';
});

async function refreshStatus() {
  const askedAt = Date.now();
  const epochAtRequest = stratumEpoch;
  const s = await api('/api/status');
  if (s.maxManualPeers) MAX_MANUAL_PEERS = s.maxManualPeers;
  if (s.peerPollIntervalMs) GONE_RECHECK_MS = s.peerPollIntervalMs + 2000;
  // Asked before a tap on the switch: its answer would turn it back.
  if (epochAtRequest === stratumEpoch) applyStratumEnabled(Boolean(s.stratumRaceEnabled));
  // Folded, the Storage card says how big the database is.
  if (s.dbBytes != null) document.getElementById('storage-total').textContent = fmtBytes(s.dbBytes);

  setBlockHeight(s.blockHeight, { at: askedAt, fromCore: true });

  // Until the peer list has its first answer, the tiles show what the
  // profiler counted; from then on the list's own numbers (drawTiles) - and
  // the profiler's again if the list has not drawn for 45 seconds (its
  // service down or failing), rather than numbers frozen without a word.
  if (!listCounts || Date.now() - listCountsAt > LIST_COUNTS_MAX_AGE_MS) {
    drawTiles({ inbound: s.live.inbound, outbound: s.live.outbound - s.live.manual, manual: s.live.manual });
  }
}

// The tiles at the top count the same peers as the list under them, from the
// same answer of Core (window.peerLab.liveCounts): two sources a few seconds
// apart, and one of them counting the short feeler and address-fetch
// connections the list leaves out, made the tiles and the list disagree.
let listCounts = null;
let listCountsAt = 0;
const LIST_COUNTS_MAX_AGE_MS = 45000;
// The last field is the colour strip along the tile's foot, in the group's
// own colour. Outbound leaves out the manual peers, which have a tile of
// their own - as in the peer list, so the three groups add up to the total.
// Full relay and block relay are told apart in the Outbound table below.
// The Manual tile counts connected peers, but a locked peer that is offline
// still holds its slot: with one, the tile says how many slots are used, so
// it never reads "7 of 8" above a list that has no slot free. A candidate
// Slot Fill is testing holds a slot too, so it counts there - but not in the
// big number (peer list, 3-render.js): it comes and goes every few seconds,
// and the number jumped with each (15.11.2026).
function manualSlotsUsed() {
  return (lastPeerRanking || []).filter((p) => p.trusted && !justGone.has(p.address)).length;
}
function drawTiles({ inbound, outbound, manual }) {
  const used = manualSlotsUsed();
  const stats = [
    ['Total', inbound + outbound + manual, ''],
    ['Inbound', inbound, 'inbound'],
    ['Outbound', outbound, 'outbound'],
    ['Manual', manual, 'manual', used > manual ? `${used}/${MAX_MANUAL_PEERS} slots used` : `of ${MAX_MANUAL_PEERS}`],
  ];
  // The tiles are built once; after that only a number or line that changed
  // is written. Built anew every ten seconds, an iPhone could show it
  // (22.11.2026).
  const grid = document.getElementById('live-stats');
  if (grid.children.length !== stats.length) {
    putHtml(grid, stats
      .map(([label, , k]) => `<div class="stat${k ? ' s-' + k : ''}"><div class="l">${label}</div><div class="n"></div><div class="s" hidden></div></div>`)
      .join(''));
  }
  stats.forEach(([, n, , sub], i) => {
    const tile = grid.children[i];
    const num = tile.querySelector('.n'), line = tile.querySelector('.s');
    if (num.textContent !== String(n)) num.textContent = String(n);
    if (line.textContent !== (sub || '')) line.textContent = sub || '';
    if (line.hidden !== !sub) line.hidden = !sub;
  });
}

// Shared by the status poll and the live block event, so whichever learns of
// a new height first can show it. The newer news wins: the poll can be
// answering with the previous height at the moment the event arrives with
// the new one, so an answer asked for before the last event is not taken.
// Only Core's own count, asked for later, may set the number back (a reorg,
// a node set back); an event is the block this app recorded last, and may
// be older than Core's tip.
let heightAt = 0;
function setBlockHeight(height, { at = Date.now(), fromCore = false } = {}) {
  const heightEl = document.getElementById('block-height-number');
  // The height is Core's own getblockcount, so it is there from the first
  // status response - it does not wait for a block. Null means Core did not
  // answer, and until one ever does, the slot says so in small type rather
  // than showing a big dash that reads as a fault in this app. The markup
  // starts as "–" instead: that is the fraction of a second before the first
  // response, which is not the same thing as no answer.
  if (height == null) {
    if (lastKnownHeight == null) {
      heightEl.textContent = 'no answer from Bitcoin Core yet';
      heightEl.classList.add('waiting');
    }
    return;
  }
  if (at < heightAt) return;
  if (!fromCore && lastKnownHeight != null && height < lastKnownHeight) return;
  heightAt = at;

  heightEl.classList.remove('waiting');
  const shown = height.toLocaleString('en-US');
  if (heightEl.textContent !== shown) heightEl.textContent = shown;
  if (lastKnownHeight != null && height > lastKnownHeight) {
    heightEl.classList.remove('bump');
    void heightEl.offsetWidth; // restart the animation
    heightEl.classList.add('bump');
  }
  lastKnownHeight = height;
}

// Who mined the block that just landed. Three states, and the difference
// matters: a pool we recognise gets its name, an unknown miner gets the
// text he wrote into his own coinbase (in quotes, so it never reads as a name
// we are vouching for), and a block that says neither reads Unknown - as on
// mempool.space - once its coinbase has been read.
function setBlockPool(race) {
  const el = document.getElementById('block-pool');
  if (!el) return;
  const known = race && race.pool;
  const raw = race && !known && race.poolTag ? race.poolTag : null;
  const unknown = race && !known && !raw && race.poolSource === 'none';
  // The same answer again leaves the line as it is.
  const key = JSON.stringify([known && (race.poolName || race.pool), raw, unknown]);
  if (el.dataset.drawn === key && (known || raw || unknown)) return;
  el.dataset.drawn = key;
  el.classList.toggle('raw', Boolean(raw));
  el.textContent = '';
  if (known || raw || unknown) {
    const name = document.createElement('b');
    name.textContent = known ? (race.poolName || race.pool) : raw ? `"${raw}"` : 'Unknown';
    el.append('mined by ', name);
    el.title = known ? `Mined by ${race.poolName || race.pool}, from the block's coinbase`
      : raw ? 'No pool we know of. This is the text the miner wrote into the block.'
        : 'No pool we know of, and no name in the block.';
  } else {
    el.removeAttribute('title');
    // A new block comes without its pool: the coinbase is read a few seconds
    // later. Once the line has been there it keeps its height meanwhile -
    // gone and back, it moved the page twice under a reader at the bottom
    // (iPhone, 04.11.2026).
    if (!el.hidden) el.textContent = '\u00a0';
  }
  if (known || raw || unknown) el.hidden = false;
}

// Called with the payload of a `block` event from /api/events (and once on
// connect with the current state), so this no longer fetches anything.
function applyBlockUpdate(race) {
  if (!race) return;

  // The height rides along on this event. Reading it here is what keeps the
  // big number in step with the wave and the highlighted rows - it used to
  // wait for the next 20-second status poll, so it jumped at a moment
  // unrelated to anything the viewer had just seen. Nullable in the schema
  // (it is backfilled by a separate RPC after the race is recorded), so only
  // set it when it is actually there.
  if (race.blockHeight != null) setBlockHeight(race.blockHeight);
  setBlockPool(race);

  const isNewRace = lastRaceId !== null && race.id !== lastRaceId;
  lastRaceId = race.id;
  // The peer list fetches the block card's block, its star and its wave at
  // once rather than at its next poll: one moment for the head and the card.
  if (race.blockHash) window.dispatchEvent(new CustomEvent('peerlab:block', { detail: race.blockHash }));
  if (!isNewRace) return;

  refreshPeers().catch(() => {});
}

// Trusted/manual peers show "Remove" (forgets the peer AND force-disconnects
// it - see peer-sync.js removeTrustedPeer) instead of "Add as Manual", and no
// Disconnect: as long as a peer is still addnode'd, Core reconnects it
// within a minute or two, so a bare Disconnect changed nothing that lasted;
// Core reconnects by itself when a connection really hangs.
//
// Both actions always render into a fixed two-slot layout (primary action,
// then Disconnect) using an empty placeholder - never an omitted element -
// for whichever slot doesn't apply to a given row. Without this, a row
// missing its first slot (e.g. a source-obscured peer with no "Add as
// Manual") would have Disconnect visually collapse into the first slot's
// position instead of staying put, making the column misalign row to row.
// The lock: closed means this peer keeps its slot - a person adding a peer to
// a full set never displaces it, and it is not removed when it goes offline.
// Both the state and the control, because they are the same thing to the
// person looking at it. A lock on its own explains nothing, so the title says
// in words what it does and what clicking will do next.
function keepStar(p) {
  const on = Boolean(p.kept);
  const title = on ? 'Locked: once it has connected, it keeps its slot, even while offline - click to unlock' : 'Click to lock: once it has connected, it keeps its slot, even while offline';
  // The word beside the padlock: a faint lock alone did not read as a switch.
  return `<button class="keep-star${on ? ' on' : ''}" data-action="keep" data-address="${escapeHtml(p.address)}" data-kept="${on ? '1' : '0'}" title="${title}" aria-pressed="${on}"><span aria-hidden="true">🔒</span><span class="keep-word">${on ? 'Locked' : 'Lock'}</span></button>`;
}

// A manual peer's Remove takes the second slot, under Disconnect, in every
// list: the red buttons stand in one line, the blue Add as Manual in the
// other. In the manual list the lock sits in the first slot.
function actionsCell(p, { lock = '' } = {}) {
  const placeholder = `<span class="action-slot" aria-hidden="true"></span>`;

  // Three kinds of peer have nothing this app can do to them, and all three
  // now look the same here: an empty slot.
  //
  // A source-obscured peer's "address" is Docker's own relay gateway, not the
  // peer's real one (see queries/ranking-row.js). A local Umbrel app is not a peer worth
  // acting on. And a Tor or I2P peer that dialled in carries the address of
  // Umbrel's proxy, a CJDNS one a network Core has no proxy for: there is no
  // address to call back.
  //
  // The third used to print "Tor only" where the button goes, which was a
  // word about the peer standing in a place that is otherwise a reason, and
  // said Tor twice in a row that already begins "Tor peer". The explanation
  // moved to that cell's own tooltip, which is where someone wondering about
  // the row will already be pointing.
  //
  // What must NOT come back is the button: it used to be offered here and
  // always failed with "no node answering on 8333 or 9333", which reads as
  // though the peer had the wrong port open rather than the truth, which is
  // that this container has no way to reach that network at all.
  const remove = `<button class="secondary danger action-slot" data-action="untrust" data-address="${escapeHtml(p.address)}">Remove</button>`;
  if (p.trusted) return (lock ? `<span class="action-slot lock-slot">${lock}</span>` : placeholder) + remove;
  // A peer that can never deliver a block first ("never first") would only
  // hold a manual slot Slot Fill then has to free again; a disguised one
  // is not to be trusted with it.
  // The peers service's word where it has one, the name rules otherwise.
  const disguised = p.lion || (p.kind ? p.kind === 'Disguised' : Boolean(p.misspelt));
  // A Tor or I2P peer this node dialled carries its own address, and Core
  // reaches it again by itself (15.11.2026): it can be added. One that
  // dialled in carries the proxy's address, and CJDNS no proxy at all.
  const unreachable = p.privateNetwork
    && !((p.privateNetwork === 'Tor' || p.privateNetwork === 'I2P') && p.direction === 'outbound' && !p.proxiedPrivatePeer);
  const primary = ((p.sourceObscured || p.localUmbrelPeer || unreachable || disguised || (neverFirstReason(p) && !p.first))
      ? placeholder
      : `<button class="secondary action-slot" data-action="add-manual" data-address="${escapeHtml(p.address)}">Add as Manual</button>`);

  // Disconnect still works fine for a source-obscured peer: it's exactly
  // the (masked) address Core itself uses internally for the connection.
  // A local Umbrel peer (another app on this same host, e.g. electrs) is
  // different - deliberately disconnecting it could interrupt whatever that
  // app is doing, and Core would likely just let it right back in anyway,
  // so there's no real action to offer there either.
  const canDisconnect = p.live && !p.localUmbrelPeer;
  const disconnect = canDisconnect
    ? `<button class="secondary danger action-slot" data-action="disconnect" data-address="${escapeHtml(p.address)}">Disconnect</button>`
    : placeholder;

  return `${primary}${disconnect}`;
}

// The log is a diary, and a diary is mostly interesting at the end: the four
// most recent rows answer "what changed lately". The rest of what the server
// keeps - thirty - is behind "Show all".
const ROTATION_LOG_LIMIT = 4;
let showAllLog = false; // toggled by #rotation-log-toggle
// The pool table shows its first five and the local pools; the rest folds
// behind "Show all" (02.12.2026: the card had grown to two screens).
const POOL_ROWS_LIMIT = 5;
let showAllPools = false; // toggled by #pool-table-toggle
let rotationLogEnabled = null; // Slot Fill on or off when the log was last folded to it
// A reload keeps what was opened, like the scroll position: "Show all" stays.
const OPENED_KEY = 'opened:' + location.pathname;
try {
  const nav = performance.getEntriesByType('navigation')[0];
  if (nav && (nav.type === 'reload' || nav.type === 'back_forward')) {
    const o = JSON.parse(sessionStorage.getItem(OPENED_KEY) || 'null');
    if (o) { showAllLog = !!o.log; showAllPools = !!o.pools; }
  }
  const keep = () => { try { sessionStorage.setItem(OPENED_KEY, JSON.stringify({ log: showAllLog, pools: showAllPools })); } catch { /* private window */ } };
  window.addEventListener('pagehide', keep);
  document.addEventListener('visibilitychange', () => { if (document.hidden) keep(); });
} catch { /* no storage: nothing to keep */ }

// Smooth scrolling, unless the reader asked the system for less motion.
function glide() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}

// Folding in place (10.11.2026): what was tapped stays where it is on the
// screen. What opens rolls out downwards and what closes rolls up, gently,
// and the page never jumps - not to bring something into view, not because
// the page got shorter at its end. Every fold on the page goes through here,
// the peer list's too (window.peerLab.foldInPlace): a card, a peer's panel,
// "Show all", a "How it works", so they all behave alike and share one
// runway and one count of folds under way.
//
//   anchor  what stays put (what was tapped, or what is above the change),
//           or a function finding it again: a list rebuilt by the fold
//           replaces the button that was tapped
//   box     what grows or shrinks, the same
//   set     puts the page in the open (true) or closed (false) state
const FOLD_MS = 300;
let folding = 0;
// Run when the last fold under way is over: a refresh that came in while it
// rolled waited for it (here and in the peer list, which adds its own).
const afterFolds = [() => flushDeferredRenders()];
// Room below the page's end while something shrinks there: a page that got
// shorter under the reader would otherwise pull everything down with it. It
// goes as soon as the reader scrolls up far enough not to need it.
let runway = 0;
function setRunway(px) {
  runway = Math.max(0, Math.ceil(px));
  document.body.style.paddingBottom = runway ? `${runway}px` : '';
}
window.addEventListener('scroll', () => {
  if (!runway || folding) return;
  const spare = document.documentElement.scrollHeight - (window.scrollY + window.innerHeight);
  if (spare > 0) setRunway(runway - spare);
}, { passive: true });

function foldInPlace({ anchor, box, set, open }) {
  const find = (x) => (typeof x === 'function' ? x() : x);
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const a0 = find(anchor);
  if (!a0) { set(open); return; }
  const top0 = a0.getBoundingClientRect().top;
  // To where, not by how much: Safari reports a scroll a frame late, and
  // moving by the difference moved twice and swung back and forth.
  const pin = () => {
    // A row redrawn under the fold is gone from the page and says it is at
    // the top: following it would throw the reader up by a screen.
    const a = find(anchor);
    if (!a || !a.isConnected) return;
    const want = a.getBoundingClientRect().top + window.scrollY - top0;
    if (Math.abs(window.scrollY - want) >= 0.5) window.scrollTo(0, want);
  };
  folding += 1;
  // Room at the end for as much as the box could lose, lent before anything
  // is measured: measuring a page that got shorter is already enough for the
  // browser to pull everything down. When the fold is over, only what the
  // reader still needs stays.
  const lent = runway;
  const b0 = find(box);
  const h0 = b0 ? b0.getBoundingClientRect().height : 0;
  setRunway(lent + h0);
  const giveBack = () => {
    const end = document.documentElement.scrollHeight - runway;
    setRunway(Math.max(lent, window.scrollY + window.innerHeight - end));
  };
  // The place-keeping of a refresh waits a frame more: the last changes of a
  // fold reach it after the fold has pinned the anchor, and it would move the
  // page by the top of the window instead.
  const done = () => { pin(); giveBack(); pin(); requestAnimationFrame(() => {
    pin(); folding -= 1;
    if (!folding) for (const f of afterFolds) setTimeout(f, 0);
  }); };
  // Fitted before it is measured: re-rendered rows are cards only once
  // fitTables has run, and the end of the roll would be off by that.
  const settle = (state) => { set(state); fitTables(); };
  // A fold that fails half way must not leave the page thinking it is
  // still folding: the runway and the place-keeping would stay off.
  try { settle(open); } catch (err) { folding -= 1; throw err; }
  const b1 = find(box);
  const h1 = b1 ? b1.getBoundingClientRect().height : 0;
  // A whole list of peers is tens of thousands of pixels: rolled in a third
  // of a second that rushes past at a screen per frame. That opens and shuts
  // in place at once, the rows fading in.
  const huge = Math.abs(h1 - h0) > window.innerHeight * 1.5;
  if (huge && open && !still && b1 && b1.animate) b1.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
  if (still || huge || !b1 || !b1.animate || Math.abs(h1 - h0) < 2) { pin(); done(); return; }
  // Closing rolls up what is still there: back to open for the animation,
  // closed at its end.
  if (!open) settle(true);
  const anim = find(box).animate([{ height: `${h0}px`, overflow: 'hidden' }, { height: `${h1}px`, overflow: 'hidden' }],
    { duration: FOLD_MS, easing: open ? 'cubic-bezier(.2,.7,.3,1)' : 'cubic-bezier(.5,0,.3,1)' });
  let frame = requestAnimationFrame(function follow() { pin(); frame = requestAnimationFrame(follow); });
  anim.onfinish = anim.oncancel = () => {
    cancelAnimationFrame(frame);
    try { if (!open) settle(false); } finally { done(); }
  };
}

let lastRotationLog = null; // kept so "Show all" can open without refetching

// The most recent ranking payload, kept so purely visual changes (the "show
// all" toggle) can re-render from it instead of re-fetching the single most
// expensive endpoint this app has just to slice the same array differently.
let lastPeerRanking = null;

// Several things ask for the ranking at once (the poll, a new block, an
// action just taken); an answer that left before a newer one must not be
// drawn over it - a lock just closed would open again for twenty seconds.
let peerRequestSeq = 0;
let lastManualKey = null;
// A trial runs: the status says so, or the ranking already does - the pass
// writes the status a moment after the candidate went in, and a ranking that
// came in between would otherwise leave the slow round at two minutes.
function trialRunning() {
  const s = lastSlotStatus;
  if (s && s.enabled && s.status && s.status.state === 'trial') return true;
  return (lastPeerRanking || []).some((p) => p.status === 'TESTING');
}
let rankingRunning = null; // the request under way
function refreshPeers() {
  const asked = loadRanking().finally(() => { if (rankingRunning === asked) rankingRunning = null; });
  rankingRunning = asked;
  return asked;
}
async function loadRanking() {
  const seq = ++peerRequestSeq;
  rankingAtMs = Date.now();
  const peers = await api('/api/peers/ranking');
  if (seq !== peerRequestSeq) return;
  // A peer just removed or disconnected is left out until the server no longer
  // lists it as connected or manual - nor the peer list, which asks Core on
  // its own clock (11.12.2026: the ranking let go of a removed peer first,
  // the list still had it, and its row came back for a moment, without its
  // numbers, five rows further down with its panel open) - or the wait is over.
  const now = Date.now();
  for (const [address, at] of justGone) {
    const row = peers.find((p) => p.address === address);
    const listed = peerListAddrs && peerListAddrs.has(address);
    if (now - at > GONE_MS || (!listed && (!row || (!row.live && !row.trusted)))) justGone.delete(address);
  }
  lastPeerRanking = peers;
  rankingByAddress = new Map(peers.map((p) => [p.address, p]));
  window.dispatchEvent(new Event('peerlab:ranking'));
  // The manual set changed (a candidate went in or out, a peer was removed):
  // the Slot Fill panel says why at once, not at its next slow round
  // (14.11.2026: the list showed eight while the log still showed nothing).
  const manualKey = peers.filter((p) => p.trusted).map((p) => p.address).sort().join(' ');
  if (lastManualKey !== null && manualKey !== lastManualKey) refreshRotation().catch(() => {});
  lastManualKey = manualKey;
}

// The peer list on this page is drawn by the other script (/peers/app.js).
// It asks here for what only the dashboard knows: a peer's record, and the
// buttons that act on it
// - the same buttons as ever, handled by the click handler below.
let rankingByAddress = new Map();
// The list waits for this answer (detail.ranking) and is drawn once, with it.
window.addEventListener('peerlab:list', (ev) => {
  if (Date.now() - rankingAtMs < RANKING_EVERY_MS) {
    // The page's first list waits for the ranking already asked for, or it
    // is drawn without First/Blocks and in another order.
    if (!lastPeerRanking && rankingRunning && ev.detail) ev.detail.ranking = rankingRunning.catch(() => {});
    return;
  }
  const asked = refreshPeers().catch(() => {});
  if (ev.detail) ev.detail.ranking = asked;
});
// Peers with an action under way. The list is redrawn by the other script
// while the request runs, with fresh buttons: they are drawn disabled, and a
// click on one is refused here as well, so no action goes out twice.
const pendingPeers = new Set();
// The peers part comes from a service of its own, which may still be starting
// when the page is opened: its script failed once and "Loading peers…" stood
// there until a reload (review 22.12.2026). Asked for again until it is there.
const PEERS_SCRIPT_RETRY_MS = 5000;
(function retryPeersScript(script) {
  if (!script) return;
  script.addEventListener('error', () => setTimeout(() => {
    const again = document.createElement('script');
    again.src = '/peers/app.js';
    retryPeersScript(again);
    script.replaceWith(again);
  }, PEERS_SCRIPT_RETRY_MS));
}(document.querySelector('script[src^="/peers/app.js"]')));

window.peerLab = {
  // A live inbound peer's blocks counted over every port its IP came in from
  // (ipFirst/ipEligible, peer-ranking.js); the ranking keeps its own.
  peer: (address) => {
    const r = rankingByAddress.get(address);
    if (!r) return null;
    return r.ipEligible ? { ...r, first: r.ipFirst || 0, eligible: r.ipEligible, byIp: true } : r;
  },
  // The candidate Slot Fill is testing: the ranking says so (TESTING), on
  // the same clock as the list.
  onTrial: (address) => (rankingByAddress.get(address) || {}).status === 'TESTING',
  // Manual peers that are not connected: they still hold their slot, and the
  // list shows them so they can be unlocked or removed.
  // `present`: the addresses in the peer list now. A manual peer gone from it
  // counts as offline at once, not when the ranking (20 s apart) says so:
  // the row stood, went, and came back as offline 20 s later (16.11.2026).
  offlineManual: (present) => (lastPeerRanking || []).filter((p) => p.trusted && !justGone.has(p.address)
    && (!p.live || (present && !present.has(p.address)))),
  // "0 of 8 slots free · all kept", for the head of the manual list.
  manualSummary: () => {
    if (!lastPeerRanking) return ''; // not known yet: "8 of 8 slots free" was wrong
    const manual = (lastPeerRanking || []).filter((p) => p.trusted && !justGone.has(p.address));
    const kept = manual.filter((p) => p.kept).length;
    const free = Math.max(0, MAX_MANUAL_PEERS - manualSlotsUsed());
    return `${free} of ${MAX_MANUAL_PEERS} slots free` + (kept ? ` \u00b7 ${kept === manual.length ? 'all locked' : `${kept} locked`}` : '');
  },
  foldable,
  // Whether the Stratum Race is on (null: not known yet). Off, the block card
  // does not hold a row for a race that will not come.
  raceOn: () => stratumOn,
  // The peer list's counts of connected peers per group, for the tiles.
  // The whole peer list, for the card at the top (drawNetwork).
  network: (peers) => { netPeers = peers; drawNetwork(); },
  liveCounts: (counts) => { listCounts = counts; listCountsAt = Date.now(); drawTiles(counts); renderSlotBook(); },
  foldInPlace,
  flagOf: (cc) => flagOf(cc),
  fmtDuration: (ms) => fmtDuration(ms),
  fmtMs: (ms) => fmtMs(ms),
  fmtBytes: (bytes) => fmtBytes(bytes),
  countryName: (cc) => countryName(cc),
  folding: () => folding > 0,
  // Called when the last fold under way is over.
  afterFolds: (f) => { afterFolds.push(f); },
  acting: () => actionsInFlight > 0,
  // Disconnected or removed here a moment ago: not in the list any more.
  gone: (address) => justGone.has(address),
  // Its row stays a moment with this word ("Removed"), or null.
  leaving: (address) => (leaving.get(address) || {}).text || null,
  // Its 5 s are over: drawn again in this last moment, it is already gliding.
  leavingOut: (address) => { const l = leaving.get(address); return Boolean(l && leaveOutAt && l.at <= leaveOutAt); },
  // The peer list's latest answer, before anything is left out of it.
  listed: (addrs) => { peerListAddrs = addrs; },
  // An action on this peer is on its way (Remove, Disconnect, the padlock).
  pending: (address) => pendingPeers.has(address),
  // Has the reader scrolled by hand since `t`?
  scrolledSince: (t) => handScrollAt > t,
  // The place for the slim row, once: `take` says it has been used.
  leavingPlace: (take) => {
    if (leavingPlace && !leaving.has(leavingPlace.address)) leavingPlace = null;
    const p = leavingPlace;
    if (take) leavingPlace = null;
    return p;
  },
  // The peer list's part of Esc: closes something and says true, or false.
  onEscape: (step) => { escapeSteps.push(step); },
  actionsHtml: (address) => {
    const p = rankingByAddress.get(address);
    if (!p) return '';
    const html = actionsCell(p, { lock: p.trusted ? keepStar(p) : '' });
    return pendingPeers.has(address) ? html.replace(/<button /g, '<button disabled ') : html;
  },
};

// A flag from the two-letter country code: regional-indicator letters, no
// image files; unknown or missing codes get none. Tor an onion, I2P a globe.
// The peer list draws its flags with these too (window.peerLab).
const HIDDEN_FLAG = { TOR: '\u{1F9C5}', I2P: '\u{1F310}' };
const flagOf = (cc) => (/^[A-Z]{2}$/.test(cc || '') ? String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)) : '');
let countryNames = null;
function countryName(cc) {
  try {
    countryNames = countryNames || new Intl.DisplayNames(['en'], { type: 'region' });
    return countryNames.of(cc) || cc;
  } catch {
    return cc;
  }
}

// Where a manual peer is, as one more line under its address: flag and
// provider, or Tor / I2P. Slot Fill spreads the slots by exactly this, so
// it is shown where the slots are. Country and region are in the tooltip.
function placeHtml(w) {
  const flag = HIDDEN_FLAG[w.region] || flagOf(w.country);
  const text = w.country ? (w.operator || countryName(w.country)) : w.regionName;
  return `<span class="flag">${flag}</span>${escapeHtml(text)}`;
}
function withPlaceLine(cell, p) {
  const w = p.where;
  if (!w) return cell;
  const tip = w.country ? `${countryName(w.country)}, ${w.regionName}` : w.regionName;
  return cell.replace(/<\/td>$/, () => `<small class="addr-place" title="${escapeHtml(tip)}">${placeHtml(w)}</small></td>`);
}

/**
 * Re-rendering a table body wholesale destroys whatever the viewer was in the
 * middle of: the keyboard focus (so tabbing restarts at the top), any text
 * selection (so copying an address fails if a poll lands mid-drag) and, worst,
 * a click - if the row is replaced between mousedown and mouseup the browser
 * finds no shared element and fires no click at all, so the button silently
 * does nothing. With "Add as Manual" taking up to six seconds of port probing,
 * a 20-second poll landing inside that window is routine rather than exotic.
 *
 * So: while an action is in flight or the focus is inside one of these tables,
 * hold the newest data instead of rendering it, and render as soon as the
 * interaction is over. Nothing is lost - only the newest snapshot is kept.
 */
let actionsInFlight = 0;
const deferredRenders = new Map();

// A press in progress: a row replaced between mousedown and mouseup gets no
// click. Kept as a time, not a flag, so a press that never ends (released
// outside the window) cannot hold the tables for longer than two seconds.
let pressedAt = 0;
const pressing = () => pressedAt > 0 && Date.now() - pressedAt < 2000;
document.addEventListener('pointerdown', () => { pressedAt = Date.now(); }, true);
const pressOver = () => { pressedAt = 0; setTimeout(flushDeferredRenders, 0); };
// On touch the click comes after pointerup, as a task of its own: flush on
// the click, with pointerup only as the fallback when no click follows.
document.addEventListener('click', pressOver);
for (const type of ['pointerup', 'pointercancel']) {
  document.addEventListener(type, () => setTimeout(() => { if (pressedAt) pressOver(); }, 400), true);
}
window.addEventListener('blur', pressOver);

// A finger on the glass or a page still gliding: a refresh redrawn under it
// moved the rows the reader was following, and the scroll correction that
// keeps their place cut Safari's glide short with a jolt (iPhone, 28.10.2026).
// The newest data waits until the page has been still for half a second.
let touching = 0;
let scrolledAt = 0;
let settleTimer = null;
const moving = () => (touching > 0 && Date.now() - touching < 15000) || Date.now() - scrolledAt < 500;
const settle = () => {
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => (moving() ? settle() : flushDeferredRenders()), 520);
};
window.addEventListener('touchstart', () => { touching = Date.now(); }, { passive: true, capture: true });
for (const type of ['touchend', 'touchcancel']) {
  window.addEventListener(type, () => { touching = 0; settle(); }, { passive: true, capture: true });
}
window.addEventListener('scroll', () => { scrolledAt = Date.now(); settle(); }, { passive: true });

let selectedSince = 0;
let focusedEl = null;
let focusedSince = 0;
function interactionInProgress(selector) {
  if (actionsInFlight > 0 || folding > 0 || pressing() || moving()) return true;
  // Text being selected in this table - an address to copy - is not redrawn
  // from under the reader, as in the peer list; for half a minute at most. A
  // selection elsewhere, or one left standing in an open tab, froze every
  // table with no sign that it was stale (review 11.11.2026).
  const sel = window.getSelection && window.getSelection();
  if (sel && String(sel).length && sel.anchorNode) {
    const el = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
    if (el && el.closest && el.closest(selector)) {
      if (!selectedSince) selectedSince = Date.now();
      if (Date.now() - selectedSince < 30000) return true;
    } else selectedSince = 0;
  } else selectedSince = 0;
  // Keyboard focus only. A mouse click leaves the focus on the button in
  // Chrome, and the tables then stayed frozen until a click elsewhere.
  // Half a minute at most, as in the peer list: a focus left standing froze
  // the table (review 22.12.2026). A text being typed is never thrown away.
  const active = document.activeElement;
  if (!(active && active.closest && active.closest(selector) && active.matches(':focus-visible'))) return false;
  if (active.matches('textarea, select, input:not([type="checkbox"]):not([type="radio"])')) return true;
  if (active !== focusedEl) { focusedEl = active; focusedSince = Date.now(); }
  return Date.now() - focusedSince < 30000;
}

function deferRender(key, selector, render) {
  if (interactionInProgress(selector)) {
    deferredRenders.set(key, render);
    return true;
  }
  deferredRenders.delete(key);
  return false;
}

function flushDeferredRenders() {
  if (deferredRenders.size === 0) return;
  const pending = [...deferredRenders.values()];
  deferredRenders.clear();
  for (const render of pending) render();
}

document.addEventListener('focusout', () => {
  // After focus actually lands somewhere else, not while it is in transit.
  setTimeout(flushDeferredRenders, 0);
});
// A selection let go of: what waited for it is drawn now, not at the next update.
document.addEventListener('selectionchange', () => {
  if (deferredRenders.size && !String(window.getSelection()).length) setTimeout(flushDeferredRenders, 0);
});

// A peer that cannot deliver a block - software that does not relay, or a
// peer that offers no services at all, whatever it calls itself - reads
// "never first", and gets no "Add as Manual". The peer list marks the same
// peers with ⊘.
function neverFirstReason(p) {
  const own = p.cannotRelay || (p.offersNothing ? 'it offers no services' : null);
  // The peers service's word where it has one, for a connected peer - the
  // same word the peer list shows: a "wallet" that offers blocks is a
  // disguise that may well pass them on, whatever its name says, and the
  // chain is the one it found.
  if (p.kind) {
    if (p.fork) return `it is probably on a chain of its own (${p.fork}), not yours`;
    return p.noRelay ? own || 'its software passes no blocks on' : null;
  }
  // Without it - not connected, or the peers service is down - by name and
  // service bits, as recorded.
  const chain = p.otherChain ? `it is probably on a chain of its own (${p.otherChain}), not yours` : null;
  return own || chain;
}

// A row's buttons show when the row is opened - a tap, like a row in the
// peer list - or, with a mouse, while the pointer is over it. Four hundred rows
// with two buttons each was a wall of red and blue on a phone (28.10.2026).
// One row open at a time; it is known by table and peer, so a refresh that
// rebuilds the rows keeps it open.
let openRow = null;
const rowId = (tr) => `${tr.closest('table').id} ${tr.dataset.key}`;
function markOpenRow() {
  for (const tr of document.querySelectorAll('tr.can-act')) {
    const open = rowId(tr) === openRow;
    tr.classList.toggle('open', open);
    tr.setAttribute('aria-expanded', String(open));
  }
}
function toggleRow(tr) {
  const id = rowId(tr);
  foldInPlace({ anchor: tr, box: tr, open: openRow !== id, set: (open) => { openRow = open ? id : null; markOpenRow(); } });
}
document.addEventListener('click', (e) => {
  const tr = e.target.closest && e.target.closest('tr.can-act');
  if (!tr || e.target.closest('button, a, input, label, select')) return;
  // A drag to select an address is not a tap.
  if (String(window.getSelection && window.getSelection()).length) return;
  toggleRow(tr);
});
document.addEventListener('keydown', (e) => {
  if ((e.key !== 'Enter' && e.key !== ' ') || !e.target.matches || !e.target.matches('tr.can-act')) return;
  e.preventDefault();
  toggleRow(e.target);
});

// `force` skips the defer gate. That gate exists to stop a background poll
// destroying an interaction in progress - but the show-all toggle IS the
// interaction, and it was being blocked by it: "Add as Manual" holds
// actionsInFlight for up to six seconds of port probing, during which the
// button did nothing. Worse, a second click (the natural response) flipped the
// flag back and overwrote the deferred closure, so the button then did nothing
// at all. A user-initiated, purely local re-render must never be deferred.
// A peer just removed or disconnected stays in the server's data until the
// next connection snapshot (every 15 s) - up to half a minute with the page's
// own refresh. Leave it out of the tables straight away; once the server no
// longer lists it as connected or manual, forget it. If it is still there
// after the wait (the disconnect did not take), it shows again.
const GONE_MS = 40000;
// The page asks again just after Core's next connection snapshot has landed:
// two seconds after its interval, which /api/status sends (15 s by default).
let GONE_RECHECK_MS = 17000;
const justGone = new Map(); // address -> time it was removed or disconnected
let peerListAddrs = null; // the addresses in the peer list's last answer (listed())
// The row of a peer removed or disconnected here stays a moment, closed and
// slim, saying so, then glides out (16.11.2026: the row and its open panel
// went at once, and on a phone everything below jumped a screen up under the
// finger). The list keeps the row; this says how long and what it says.
// Removing several one after another (11.12.2026: "I lose my bearings
// when I delete many"): the slim rows all stay while the reader is still at
// work in the tables and glide out together once it has been quiet for
// LEAVE_MS, so the list does not move between two taps.
const LEAVE_MS = 5000;
const GLIDE_MS = 400;
const leaving = new Map(); // address -> { at, text }
let leaveBusyAt = 0; // the last tap in the tables while rows are leaving
let leaveOutAt = 0; // when the slim rows started gliding out, or 0
let leaveTimer = null; // waits for the quiet
let glideTimer = null; // ends a glide; never cut short by a new removal (review)
// Where the row stood on screen: the slim row comes to stand there, so the
// card keeps its place and the next row stands right below (11.12.2026: it
// came to stand at the tapped button instead, and the card jumped up to
// 433 px with every removal).
let leavingPlace = null; // { address, top, at }
function leaveWhenQuiet() {
  clearTimeout(leaveTimer);
  const wait = leaveBusyAt + LEAVE_MS - Date.now();
  if (wait > 0) { leaveTimer = setTimeout(leaveWhenQuiet, wait); return; }
  if (glideTimer) return; // one glide at a time; it calls back when done
  const out = Date.now();
  leaveOutAt = out;
  for (const tr of document.querySelectorAll('#tables tr.leaving')) tr.classList.add('out');
  glideTimer = setTimeout(() => {
    glideTimer = null;
    for (const [address, l] of leaving) if (l.at <= out) leaving.delete(address);
    leaveOutAt = 0;
    window.dispatchEvent(new Event('peerlab:ranking'));
    // A removal during the glide waits for its own quiet.
    if (leaving.size) leaveWhenQuiet();
  }, GLIDE_MS);
}
// `since`: when the button was pressed - a reader who scrolled by hand while
// the request was on its way keeps their own place (review).
function markLeaving(address, text, top, since = Date.now()) {
  const at = Date.now();
  leaving.set(address, { at, text });
  leaveBusyAt = at;
  leavingPlace = typeof top === 'number' ? { address, top, at: since, y: window.scrollY } : null;
  window.dispatchEvent(new Event('peerlab:ranking'));
  leaveWhenQuiet();
}
document.addEventListener('pointerdown', (e) => {
  if (leaving.size && !leaveOutAt && e.target.closest && e.target.closest('#tables')) leaveBusyAt = Date.now();
}, true);
// The top of the peer's own row on screen, not of its open panel - and if
// the reader scrolled down its panel to the button, so the row is above the
// screen, the top of the screen: the next row then shows right below it,
// in the same place for every removal.
const LEAVE_TOP_MIN = 72;
function rowTop(address) {
  const tr = [...document.querySelectorAll('#tables tr[data-anchor]')].find((t) => t.dataset.anchor.endsWith(' ' + address));
  return tr ? Math.max(tr.getBoundingClientRect().top, LEAVE_TOP_MIN) : undefined;
}
// The last time the reader scrolled by hand: the slim row is put in its
// place only if they have not since. The page's own scrolling (a browser's
// scroll anchoring, a panel closing) is not the reader's.
// Also the glide after a flick on a phone (no touchmove any more) and
// dragging the scrollbar (review).
let handScrollAt = 0;
let flickEndAt = 0;
let flicked = false;
let barDrag = false;
for (const ev of ['wheel', 'touchmove']) window.addEventListener(ev, () => { handScrollAt = Date.now(); if (ev === 'touchmove') flicked = true; }, { passive: true });
window.addEventListener('touchend', () => { if (flicked) flickEndAt = Date.now(); flicked = false; }, { passive: true });
window.addEventListener('pointerdown', (e) => { if (e.target === document.documentElement) barDrag = true; }, true);
window.addEventListener('pointerup', () => { barDrag = false; }, true);
window.addEventListener('scroll', () => { if (barDrag || Date.now() - flickEndAt < 1500) handScrollAt = Date.now(); }, { passive: true });
window.addEventListener('keydown', (e) => { if (/^(Arrow(Up|Down)|Page(Up|Down)|Home|End| )$/.test(e.key)) handScrollAt = Date.now(); });
const recheckGone = () => setTimeout(() => refreshPeers().catch(() => {}), GONE_RECHECK_MS);

// A counter, not a flag. A boolean only covered the time the POST was in
// flight, which left the real race wide open: a GET /api/rotation issued
// *before* the click comes back *after* the POST, carrying the pre-click
// value, and puts the checkbox back. The viewer then sees a green "Slot Fill
// turned on" toast next to an unchecked box, while the server has it on - and
// the obvious reaction, clicking again, genuinely turns it off. Comparing the
// counter across the await discards any response that was already in flight
// when the state changed.
let rotationToggleEpoch = 0;
// The same for the picked regions: a poll asked before a tap must not put
// back the picks from before it (review, 15.11.2026). picksSending holds the
// buttons while a tap is on its way.
let picksEpoch = 0;
let picksSending = false;

// Only ever the actions this app writes, and only as a class name from a fixed
// list. This was the single place in the file where a value went into
// innerHTML - into a class attribute AND the text - without escaping. Nothing
// a Bitcoin peer controls can reach it today, which is exactly the kind of
// reasoning that stops being true after a refactor.
const ROTATION_ACTIONS = new Set(['promote', 'retire', 'bumped', 'manual', 'unmanual', 'disconnect', 'trial', 'rejected']);
function rotationActionClass(action) {
  return ROTATION_ACTIONS.has(action) ? `rotation-${action}` : 'offline';
}

function rotationActionLabel(action) {
  // From Core's address book into a free slot, and Core connected to it.
  if (action === 'promote') return 'Added';
  // On trial right now: shown, never stored (nowRow).
  if (action === 'trial') return 'Testing';
  // Offline past its grace: the slot is free for the next candidate.
  if (action === 'retire') return 'Removed';
  // Gave its slot to a peer added by hand while all eight were taken.
  if (action === 'bumped') return 'Removed';
  if (action === 'manual') return 'Added by hand';
  if (action === 'unmanual') return 'Removed by hand';
  if (action === 'disconnect') return 'Disconnected by hand';
  // A candidate that was not what it said: another chain, a disguised Core.
  if (action === 'rejected') return 'Not kept';
  return action;
}

// Which request is the newest: an answer to an older one that comes back
// after it is thrown away, as is one asked before the switch was flipped -
// it would put back the state from before the click.
let rotationSeq = 0;
async function refreshRotation() {
  const seq = ++rotationSeq;
  const epochAtRequest = rotationToggleEpoch;
  const picksAtRequest = picksEpoch;
  const data = await api('/api/rotation');
  if (seq !== rotationSeq || rotationToggleEpoch !== epochAtRequest) return;
  const toggle = document.getElementById('rotation-toggle');
  if (toggle) toggle.checked = Boolean(data.enabled);
  // The log opens with Slot Fill and folds with it; in between it stays as
  // the reader left it.
  // Inside holdPlace: folding or opening moves everything below it, and a
  // reader down in Stratum or Traffic keeps their place (review).
  const fold = document.getElementById('rotation-log-fold');
  if (fold && rotationLogEnabled !== Boolean(data.enabled)) holdPlace(() => { fold.open = Boolean(data.enabled); });
  rotationLogEnabled = Boolean(data.enabled);
  foldSums();

  // Picks tapped since this was asked for are the page's, not this answer's.
  const picked = picksAtRequest === picksEpoch ? data.picked || [] : (lastSlotStatus && lastSlotStatus.picked) || [];
  lastSlotStatus = { enabled: Boolean(data.enabled), status: data.status || null, trialWhere: data.trialWhere || null, trialsWhere: data.trialsWhere || [], picked };
  renderSlotStatus();
  renderSlotBook();
  // The slow round speeds up while a trial runs.
  const trialNow = Boolean(data.enabled && data.status && data.status.state === 'trial');
  window.dispatchEvent(new CustomEvent('peerlab:slotstatus', { detail: { trial: trialNow } }));
  lastRotationLog = data.log || [];
  renderRotationLog(lastRotationLog);
}

// What Slot Fill is doing, in a sentence or two a person reads, from its last
// check (the server's status, written by the pass itself). Times move on
// between two fetches of it, so the line is drawn again every half minute.
let lastSlotStatus = null;
const minutes = (ms) => fmtLong(Math.max(60000, ms));
// Why the candidate before went again (st.lastTry, fill.js), as a sentence
// added to the top row while Slot Fill is testing or looking.
const LAST_TRY_WHY = {
  no_connection: "couldn't be reached",
  no_services: 'connected, but serves no blocks',
  height_unknown: 'connected, but never showed which chain it is on',
  height_wrong: 'is not on our chain',
  disguised: "is disguised, not the Core it names",
  other_chain: 'follows another chain',
};
// "other_chain:BLAKE2b fork": the code, and the chain's name after it.
function whyText(reason) {
  const r = String(reason || '');
  const cut = r.indexOf(':');
  const code = cut < 0 ? r : r.slice(0, cut);
  const detail = cut < 0 ? '' : r.slice(cut + 1);
  return `${LAST_TRY_WHY[code] || 'was not kept'}${detail ? ` (${detail})` : ''}`;
}
function lastTryText(st) {
  const l = st && st.lastTry;
  if (!l) return '';
  const where = l.country ? countryName(l.country) : l.region;
  // Plain text, as all of slotStatusText: escaped where it goes into the
  // page (nowRow, rotationEntryRow), once - escaped here too, the trial rows
  // showed "couldn&#39;t" (15.11.2026).
  // "An earlier peer": with up to three on trial, "the peer before" read as
  // one of them - "The peer before, in Australia, couldn't be reached" right
  // above a candidate in Australia still being tested (17.11.2026).
  return ` An earlier peer${where ? ` in ${where}` : ''} ${whyText(l.reason)}.`;
}
// "8 of 8 slots used", then "Pick from" with "Auto 4,812" and a button per
// region to pick it (15.11.2026; always shown since 17.11.2026). A region with none shows 0 on
// its button; the line does not repeat it (16.11.2026).
const BOOK_REGIONS = { AF: 'Africa', AS: 'Asia', EU: 'Europe', NA: 'North & Central America', OC: 'Oceania', SA: 'South America', TOR: 'Tor', I2P: 'I2P' };
function renderSlotBook() {
  const box = document.getElementById('slot-book');
  if (!box) return;
  const s = lastSlotStatus;
  const b = s && s.enabled && s.status && s.status.book;
  box.hidden = !b;
  if (!b) return;
  // The slots as the manual list counts them right now, not as of the last
  // pass: the two sit close together on the page and must agree.
  const used = manualSlotsUsed();
  const n = (x) => Number(x).toLocaleString('en-US');
  // The buttons in a fixed order, so none moves under a finger when a count
  // changes; a picked region the book no longer lists (Tor gone) still has
  // its button, to be unpicked.
  const counts = { ...Object.fromEntries((s.picked || []).map((r) => [r, 0])), ...(b.regions || {}) };
  const buttons = Object.keys(BOOK_REGIONS).filter((r) => r in counts).map((r) => [r, counts[r]]);
  // A candidate on trial holds its slot before Core has connected to it: the
  // Manual tile, which counts connected peers, is then that much lower
  // (15.11.2026). Up to three at once.
  const onTrial = s.status.state === 'trial' ? ((s.status.trials && s.status.trials.length) || 1) : 0;
  const testing = onTrial ? ` \u00b7 ${onTrial} being tested` : '';
  const picked = (s.picked || []).filter((r) => BOOK_REGIONS[r]);
  const names = (list) => list.map((r) => BOOK_REGIONS[r]).join(', ');
  document.getElementById('slot-book-sum').textContent = `${used} of ${MAX_MANUAL_PEERS} slots used${testing}`;
  document.getElementById('slot-book-pick').textContent = 'Pick from';
  // Each region a switch (15.11.2026): picked, the next free slots go there.
  // One with nothing to pick from cannot be picked, but stays to be unpicked.
  // "Auto" first (27.11.2026): every address Slot Fill can use, chosen while
  // no region is; a tap on it drops all picked regions at once.
  const auto = !picked.length;
  const html = `<button type="button" class="region-pick${auto ? ' on' : ''}" data-region="AUTO" aria-pressed="${auto}"${picksSending ? ' disabled' : ''}>Auto <b>${n(b.total)}</b></button>` + buttons.map(([r, c]) => {
    const on = picked.includes(r);
    return `<button type="button" class="region-pick${on ? ' on' : ''}" data-region="${escapeHtml(r)}" aria-pressed="${on}"${(!c && !on) || picksSending ? ' disabled' : ''}>${escapeHtml(BOOK_REGIONS[r] || r)} <b>${n(c)}</b></button>`;
  }).join('');
  // Drawn again only when something changed: a redraw every poll took the
  // keyboard focus off the button.
  const box2 = document.getElementById('slot-book-regions');
  if (drawnHtml.get(box2) !== html) { putHtml(box2, html); drawnHtml.set(box2, html); }
  // The last look's word, only if it was about these very picks.
  const pk = s.status.picks;
  const same = pk && pk.regions.length === picked.length && pk.regions.every((r) => picked.includes(r));
  const empty = same && pk.empty && picked.length;
  document.getElementById('slot-pick-note').textContent = !picked.length
    ? 'Tap a region to give it the next free slots.'
    : empty ? `Nothing in ${names(picked)} can be added right now, back to the usual pick.`
    : `The next free slots go to ${names(picked)}. Tap again to undo.`;
}
// The candidates on trial, oldest first as the server keeps them.
const trialList = (st) => (st && st.trials && st.trials.length ? st.trials : st && st.trial ? [st.trial] : []);
const newestTrial = (st) => trialList(st).at(-1) || {};
function slotStatusText(st, now, trial = st && st.trial) {
  if (!st) return { state: 'new', head: 'Starting.', rest: 'Looking at your slots now.', short: 'on · starting' };
  const slots = st.slots || { used: 0, max: MAX_MANUAL_PEERS, offline: [] };
  const free = slots.max - slots.used;
  switch (st.state) {
    case 'core':
    case 'catching_up':
    case 'offline':
      return { state: 'core', head: 'Waiting for Bitcoin Core', rest: { core: 'to respond.', offline: 'to connect to the network.' }[st.state] || 'to catch up with the chain.', short: 'on · waiting for Core' };
    case 'trial': {
      const t = trial;
      const where = t.country ? countryName(t.country) : t.region;
      const doing = { connecting: 'Core is connecting to it.', headers: 'Connected, waiting for its first block.', checking: 'Connected, checking it.' }[t.phase] || 'Core is testing it.';
      return {
        state: 'trial',
        head: `Testing a new peer${where ? ` in ${where}` : ''}.`,
        // Why an earlier one went: under the newest candidate only, the top row.
        rest: `${doing} Result in about ${minutes(Math.max(60000, t.decideBy - now))}.${t.address === newestTrial(st).address ? lastTryText(st) : ''}`,
        short: 'on · testing a peer',
      };
    }
    case 'full': {
      // The pass that wrote this can be ten minutes old; the manual list is
      // not. A slot freed since (a removal by hand) or a peer back online
      // shows at once, so the line agrees with the tile and the slot count
      // beside it (21.11.2026: three places said three things for a while).
      // (Guarded: the tests run this function on its own, without the page.)
      const ranking = typeof lastPeerRanking !== 'undefined' ? lastPeerRanking : null;
      const gone = typeof justGone !== 'undefined' ? justGone : new Map();
      const usedNow = ranking ? ranking.filter((p) => p.trusted && !gone.has(p.address)).length : slots.used;
      if (usedNow < slots.max) {
        return { state: 'full', head: `${usedNow} of ${slots.max} slots in use.`, rest: 'Slot Fill fills the free one at its next pass.', short: 'on · a slot is free' };
      }
      const off = (slots.offline || []).filter((o) => {
        const row = ranking && ranking.find((p) => p.address === o.address);
        return !row || (row.trusted && !row.live && !gone.has(o.address));
      });
      // freesInMs is from the pass that wrote the status, up to ten minutes ago.
      const since = st.at ? Math.max(0, now - st.at) : 0;
      const peerIn = (o) => (o.where ? `Your peer in ${o.where}` : 'One peer');
      const rest = off.length
        ? off.map((o) => (o.keeps ? `${peerIn(o)} is offline, but locked, so it keeps its slot.`
          : o.freesInMs == null ? `${peerIn(o)} is offline.`
          : `${peerIn(o)} is offline and frees its slot in about ${minutes(Math.max(0, o.freesInMs - since))} if it doesn't come back.`)).join(' ')
        : 'Slot Fill adds a peer as soon as one becomes free.';
      return { state: 'full', head: `All ${slots.max} slots are in use.`, rest, short: 'on · all slots in use' };
    }
    default: {
      const l = st.look || {};
      const again = st.nextAt > now ? `Trying again in ${minutes(st.nextAt - now)}.` : 'Trying again shortly.';
      const why = {
        no_book: "Core's address book has no peers to offer yet.",
        no_network: 'Core has no outgoing connection yet to pick a network from.',
        core: 'Bitcoin Core did not respond.',
        refused: "Core didn't take the last peers it was offered.",
      }[l.why] || 'No peer from a missing region found yet.';
      return { state: 'looking', head: `${free} slot${free === 1 ? '' : 's'} free.`, rest: `${why} ${again}${lastTryText(st)}`, short: `on · ${free} slot${free === 1 ? '' : 's'} free` };
    }
  }
}
// What Slot Fill is doing is the log's top row (nowRow), not a line of its
// own (13.11.2026). When only that row reads differently - a countdown,
// "Trying again in 5 min" - only that row is replaced: a redraw of the whole
// log every 30 s would take a selection away from somebody copying an
// address further down.
function renderSlotStatus() {
  if (!lastSlotStatus) return;
  const row = nowRow(Date.now());
  const tbody = document.querySelector('#rotation-log-table tbody');
  if (lastRotationLog && row !== shownNow) {
    // As many top rows as before (one per candidate on trial): only those are
    // replaced; a change in how many there are draws the whole log again.
    const rows = (html) => (html.match(/<tr[\s>]/g) || []).length;
    const n = rows(row);
    if (row && shownNow && n === rows(shownNow) && tbody && tbody.children.length >= n) {
      holdPlace(() => {
        for (let i = 0; i < n; i++) tbody.firstElementChild.remove();
        tbody.insertAdjacentHTML('afterbegin', row.trim());
      });
      shownNow = row;
    } else {
      renderRotationLog(lastRotationLog);
    }
  }
  foldSums();
}
setInterval(renderSlotStatus, 30 * 1000);

// Just switched on: the first check runs within seconds (peer-profiler.js),
// so the card asks for it every few seconds until it is there - a minute at
// most - instead of waiting for the slow round.
function watchFirstCheck() {
  let tries = 0;
  const look = async () => {
    tries += 1;
    try { await refreshRotation(); } catch { /* the slow round tries again */ }
    if (lastSlotStatus && lastSlotStatus.enabled && !lastSlotStatus.status && tries < 15) setTimeout(look, 4000);
  };
  setTimeout(look, 3000);
}

// Where a peer is, in the words of a peer card: its country with the flag,
// or the network it came by when the place is not known.
function logPlace(entry) {
  const w = entry.where;
  if (w && w.country) return `<span class="flag">${flagOf(w.country)}</span>${escapeHtml(countryName(w.country))}`;
  if (w && HIDDEN_FLAG[w.region]) return `<span class="flag">${HIDDEN_FLAG[w.region]}</span>${escapeHtml(w.regionName)}`;
  const a = entry.address;
  if (/\.onion/.test(a) || /\.i2p/.test(a)) {
    const net = /\.onion/.test(a) ? 'Tor' : 'I2P';
    return `<span class="flag">${HIDDEN_FLAG[net.toUpperCase()] || ''}</span>${net}`;
  }
  // Clearnet without a place (no country means no region either): say so -
  // "IPv4" told the reader nothing the address under it does not.
  return '<span class="flag">\u{1F310}</span>Location unknown';
}

// A table row on a wide screen, where the place goes under the address as
// for the manual peers above; on a phone a card like a peer's (the last
// cell, hidden in the table): place and action, address and when, the
// provider under it as in the table, then why.
function rotationEntryRow(entry, extra = '') {
  // An address can be long (Tor): cut with an ellipsis, the whole of it in a
  // tooltip only when it was cut (the mouseover handler below).
  const addr = `<span class="addr-txt">${escapeHtml(entry.address)}</span>`;
  const address = withPlaceLine(`<td class="cell-truncate" data-full="${escapeHtml(entry.address)}">${addr}</td>`, entry);
  const pill = `<span class="pill ${rotationActionClass(entry.action)}">${escapeHtml(rotationActionLabel(entry.action))}</span>`;
  const when = `${fmtDuration(Date.now() - entry.at)} ago`;
  // The reason is the most useful part of the card: a line of its own, in
  // full - after the address it was cut to "Asia h…" on a phone.
  const why = entry.note ? `<div class="lc-why">${escapeHtml(entry.note)}</div>` : '';
  // The provider under the address, as the wide table shows it.
  const op = entry.where && entry.where.operator ? `<div class="lc-op">${escapeHtml(entry.where.operator)}</div>` : '';
  return `
    <tr>
      <td class="hint" title="${escapeHtml(new Date(entry.at).toLocaleString())}">${when}</td>
      <td>${pill}</td>
      ${address}
      <td class="hint"${entry.replacedAddress ? ` title="In for ${escapeHtml(entry.replacedAddress)}"` : ''}>${escapeHtml(entry.note || NONE)}${extra}</td>
      <td class="log-card" data-label=""><div class="lc-top"><span class="lc-place">${logPlace(entry)}</span>${pill}</div><div class="lc-sub"><span class="lc-what">${addr}</span><span class="lc-when">${when}</span></div>${op}${why}${extra}</td>
    </tr>`;
}

// The log's top row while Slot Fill is on: what it is doing now, from its
// last check (13.11.2026). Never stored and not one of the thirty: real
// news - "Added", "Removed" - is written under it, and the row moves on to
// the next state. A candidate on trial is a row like the others, with its
// place and provider; any other state is its sentence, "All 8 slots in use."
// head and rest are plain text, escaped where they go into the page (here,
// rotationEntryRow).
let shownNow = ''; // the top row as last drawn, '' for none
// Under the top row while a slot is free: every candidate tried since it came
// free, and what freed it (15.11.2026). Folded to one line; open stays open
// across the redraws, which rewrite the row.
let triesOpen = false;
document.addEventListener('toggle', (e) => {
  if (e.target.classList && e.target.classList.contains('slot-tries') && !e.target.classList.contains('slot-tries-before')) triesOpen = e.target.open;
}, true);
function triesHtml(st) {
  return triesList(st && st.tries, 'since');
}
// Under the newest "Added": the candidates tried before it (15.11.2026).
let triesBeforeOpen = false;
document.addEventListener('toggle', (e) => {
  if (e.target.classList && e.target.classList.contains('slot-tries-before')) triesBeforeOpen = e.target.open;
}, true);
function triesList(t, kind) {
  if (!t || !t.tries || !t.tries.length) return '';
  const hm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const place = (w) => (w ? [w.country ? countryName(w.country) : w.regionName, w.operator].filter(Boolean).join(' \u00b7 ') : 'unknown place');
  const line = (at, where, what, title) =>
    `<li><span class="st-when">${hm(at)}</span><span class="st-where"${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(where)}</span><span class="st-what">${escapeHtml(what)}</span></li>`;
  const tried = t.tries.map((x) => {
    const min = Math.max(1, Math.round((x.endedAt - x.startedAt) / 60000));
    return line(x.startedAt, place(x.where), `${whyText(x.reason)} (${min} min)`, x.address);
  });
  const freed = (t.freed || []).slice().reverse().map((f) => line(f.at, place(f.where),
    f.action === 'retire' ? 'offline too long, slot freed' : 'removed by hand, slot freed', f.address));
  const n = t.total || t.tries.length;
  // Not today: the day too, or "since 13:20" reads as an hour ago.
  const day = new Date(t.since).toDateString() === new Date().toDateString() ? ''
    : `${new Date(t.since).toLocaleDateString([], { day: 'numeric', month: 'short' })} `;
  if (kind === 'before') {
    return `<details class="slot-tries slot-tries-before"${triesBeforeOpen ? ' open' : ''}><summary>${n} tried before</summary><ul>${tried.join('')}</ul></details>`;
  }
  return `<details class="slot-tries"${triesOpen ? ' open' : ''}><summary>${n} tried since ${day}${hm(t.since)}</summary><ul>${tried.join('')}${freed.join('')}</ul></details>`;
}
function nowRow(now) {
  const s = lastSlotStatus;
  if (!s || !s.enabled) return '';
  const t = slotStatusText(s.status, now);
  const tries = triesHtml(s.status);
  // One row per candidate on trial, the newest first like the log under
  // them (17.11.2026: oldest first above a log newest first read as out of
  // order); the list of tries under the top row.
  if (s.status && s.status.state === 'trial' && s.status.trial) {
    const list = trialList(s.status);
    return list.map((tr, i) => {
      const where = (s.trialsWhere && s.trialsWhere[i]) || (i === 0 ? s.trialWhere : null);
      return { tr, where };
    }).reverse().map(({ tr, where }, i) =>
      rotationEntryRow({ action: 'trial', address: tr.address, at: tr.startedAt, where, note: slotStatusText(s.status, now, tr).rest }, i === 0 ? tries : '')).join('');
  }
  const pill = '<span class="pill rotation-now">Now</span>';
  const head = escapeHtml(t.head.replace(/\.$/, ''));
  const rest = escapeHtml(t.rest);
  return `
    <tr class="now-row">
      <td class="hint"></td>
      <td>${pill}</td>
      <td><b>${head}</b></td>
      <td class="hint">${rest}${tries}</td>
      <td class="log-card" data-label=""><div class="lc-top"><span class="lc-place">${head}</span>${pill}</div><div class="lc-why">${rest}</div>${tries}</td>
    </tr>`;
}

// What the reader is looking at stays where it is while the Slot Fill log
// above it grows or shrinks (16.11.2026: three rows "being tested" pushed
// Stratum and Traffic 445 px down under somebody reading them). The anchor is
// the topmost card or row on screen below the log's own top, as the peer list
// keeps its rows (3-render.js holdAnchor).
function holdPlace(change) {
  // The log's fold, not its table: folded, the table has no box to measure.
  const log = document.getElementById('rotation-log-fold') || document.getElementById('rotation-log-table');
  const from = log ? log.getBoundingClientRect().top : 0;
  const onScreen = (e) => { const r = e.getBoundingClientRect(); return r.height && r.bottom > 0 && r.top < innerHeight && r.top > from; };
  // Every candidate on screen, in page order: a full redraw of the log drops
  // its rows, and then the next one still there (the card below) holds.
  const seen = window.scrollY > 0 && from < 0
    ? [...document.querySelectorAll('main .card[id], #rotation-log-table tbody tr')].filter(onScreen)
      .map((e) => [e, e.getBoundingClientRect().top])
    : [];
  change();
  const kept = seen.find(([e]) => e.isConnected);
  if (kept) {
    const d = kept[0].getBoundingClientRect().top - kept[1];
    if (Math.abs(d) >= 1) window.scrollBy(0, d);
  }
}

function renderRotationLog(log) {
  holdPlace(() => drawRotationLog(log));
}
function drawRotationLog(log) {
  const tbody = document.querySelector('#rotation-log-table tbody');
  if (!tbody) return;

  const visible = showAllLog ? log : log.slice(0, ROTATION_LOG_LIMIT);
  shownNow = nowRow(Date.now());
  putHtml(tbody, (shownNow + visible.map((e) => rotationEntryRow(e, e.tried ? triesList(e.tried, 'before') : '')).join(''))
    || `<tr><td colspan="4" class="hint">Nothing yet.</td></tr>`);

  const toggle = document.getElementById('rotation-log-toggle');
  if (toggle) {
    toggle.hidden = log.length <= ROTATION_LOG_LIMIT;
    toggle.textContent = showAllLog ? `Show latest ${ROTATION_LOG_LIMIT} only` : `Show all ${log.length}`;
  }
}

/**
 * Show the Stratum Race card as running or as off.
 *
 * Everything below the switch is hidden rather than greyed out, because
 * switched off there is nothing behind it that is still true: no pool is
 * connected and no race is being timed, so a table of numbers would be a
 * reading from an instrument that is not plugged in.
 *
 * Skipped while the switch has focus, so a poll landing between the click and
 * the server's answer cannot flip it back under the user's finger - the same
 * problem the pool table solves with deferRender.
 */
let stratumOn = null; // null until the first status says
let stratumEpoch = 0; // counts the taps on it, as rotationToggleEpoch does
function applyStratumEnabled(enabled) {
  stratumOn = Boolean(enabled);
  const toggle = document.getElementById('stratum-toggle');
  if (!toggle) return;
  // Disabling the box while its own answer is out drops its focus (WebKit,
  // Chrome), so that is asked too.
  if (document.activeElement !== toggle && !toggle.disabled) toggle.checked = enabled;
  foldSums();
  const body = document.getElementById('stratum-body');
  if (body) body.hidden = !enabled;
  const noMiner = document.getElementById('pool-no-miner');
  if (noMiner) noMiner.hidden = enabled;
}

let poolsSeq = 0;
// During a test the switch is hidden: it changed only the average, next to
// numbers from the test's own blocks (22.12.2026).
const poolsRange = (auto) => (auto?.state === 'running' ? '10' : document.querySelector('#stratum-range button.on')?.dataset.range || '10');
async function refreshPools({ strict = false } = {}) {
  // Nothing to ask for while it is off, and nowhere to put the answer.
  if (document.getElementById('stratum-body')?.hidden) return;
  const range = poolsRange(autoStatus);
  // First, and on its own: the quick-fill buttons need the templates even if
  // the pool list below fails to load. Not on every poll: which pool apps are
  // installed changes only by hand, and the server looks only every five
  // minutes (lib/local-pools.js), so asking more often brings nothing new.
  const localWait = localPoolsAny ? LOCAL_POOLS_EVERY_MS : (LOCAL_POOLS_EMPTY_STEPS_MS[localPoolsEmpty - 1] ?? LOCAL_POOLS_EVERY_MS);
  if (Date.now() - localPoolsAtMs >= localWait) refreshLocalPools();
  // Only the newest answer is drawn: an older one landing last would show its
  // range's numbers under the button just chosen.
  const seq = ++poolsSeq;
  // A part that could not be fetched keeps what it showed, and still counts
  // as a failed refresh once the rest is drawn: two in a row and the page's
  // banner says the numbers are stale (R-0312-03 F) - the table's success
  // used to clear it over an old test or advice.
  let partFailed = null;
  const keep = (old) => (err) => { partFailed = partFailed || err; return old; };
  let [pools, auto, advice] = await Promise.all([
    api(`/api/pools?range=${encodeURIComponent(range)}`),
    // Without it the table is still the table: the run's card just stays as it was.
    api('/api/pools/auto').catch(keep(autoStatus)),
    api('/api/pools/fee-advice').catch(keep(null)),
  ]);
  if (seq !== poolsSeq) return;
  // A test began or ended since the last answer: the table's numbers are for
  // the other range, under a switch that says something else (review).
  if (poolsRange(auto) !== range) {
    pools = await api(`/api/pools?range=${encodeURIComponent(poolsRange(auto))}`);
    if (seq !== poolsSeq) return;
  }
  // Before the card: a finished test shows the own pool's advice in it.
  if (advice) feeAdviceList = advice;
  renderAuto(auto);
  renderPools(pools);
  // Redrawn even when the advice could not be fetched (review): the card may
  // have just opened or closed, and the box under the table must follow it.
  renderFeeAdvice(advice || feeAdviceList);
  refreshPoolPick();
  // Only for the refresh round, whose banner it is meant for.
  if (partFailed && strict) throw partFailed;
}

// Which blockmintxfee suits the pool app on this Umbrel (lib/fee-advice.js),
// one paragraph per such pool in the race; nothing without one.
const satVb = (r) => `${r.toLocaleString('en-US', { maximumFractionDigits: 3 })}`;
// The last answer, kept for the finished test's card: a run is 80 blocks, so
// by its end the advice for the own pool is usually there (02.12.2026).
let feeAdviceList = [];
// The numbers behind the advice, one row per rate that leaves something out.
// Open stays open across the redraws, per pool; noted at the click (see
// autoAllOpen).
const feeNumbersOpen = new Set();
document.addEventListener('click', (e) => {
  const sum = e.target.closest && e.target.closest('.fee-numbers > summary');
  if (!sum) return;
  const id = sum.parentElement.dataset.pool;
  if (sum.parentElement.open) feeNumbersOpen.delete(id);
  else feeNumbersOpen.add(id);
}, true);
// more: what else goes into the fold (the advice keeps only its two numbers
// outside, 03.12.2026).
function feeNumbersHtml(a, more = '') {
  const has = Array.isArray(a.table) && a.table.length >= 2;
  if (!has && !more) return '';
  const n = (x) => Math.round(x).toLocaleString('en-US');
  const signed = (x) => (x > 0 ? `+${n(x)}` : x < 0 ? `−${n(-x)}` : '0');
  // Four columns fit any phone (03.12.2026); how much sooner is about the
  // same at every rate, so it is said once under the table.
  // On a wide card three more columns show how the gain comes about: how
  // much sooner, the fees left out and what sooner is worth; the gain is the
  // one less the other. Gain green, loss red, softly (07.12.2026).
  const now = has ? a.table[0] : null;
  const rows = !has ? '' : a.table.map((r, i) => `<tr${r.rate === a.best && a.state === 'ok' ? ' class="fee-best"' : ''}>
      <td>${i ? satVb(r.rate) : 'now'}</td><td>${n(r.tx)}</td><td>${n(r.fees)}</td><td class="fee-x">${i ? n(r.savedMs) : '–'}</td><td class="fee-x">${i ? signed(r.fees - now.fees) : '–'}</td><td class="fee-x">${i ? signed(r.net + now.fees - r.fees) : '–'}</td><td${i && r.net ? ` class="${r.net > 0 ? 'fee-plus' : 'fee-minus'}"` : ''}>${i ? signed(r.net) : '–'}</td></tr>`).join('');
  const ms = has ? a.table.slice(1).map((r) => r.savedMs) : [];
  const lo = Math.min(...ms);
  const hi = Math.max(...ms);
  const sooner = !ms.length ? '' : hl(lo === hi ? `${n(lo)} ms` : `${n(lo)}–${n(hi)} ms`);
  return `<details class="fee-numbers" data-pool="${escapeHtml(String(a.id))}"${feeNumbersOpen.has(String(a.id)) ? ' open' : ''}><summary>Show the numbers</summary><div class="fee-body">
    ${more}
    ${has ? `<div class="fee-table"><table>
      <thead><tr><th>Min fee<br><span class="unit">sat/vB</span></th><th>Tx</th><th>Fees<br><span class="unit">sat</span></th><th class="fee-x">Sooner<br><span class="unit">ms</span></th><th class="fee-x">Left out<br><span class="unit">sat</span></th><th class="fee-x">Worth<br><span class="unit">sat</span></th><th>Avg. gain<br><span class="unit">sat</span></th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p class="hint">Per block found, on average over the last ${hl(n(a.blocks))} blocks. <span class="fee-sooner">The job comes ${sooner} sooner at every rate above now. </span>Avg. gain: what the better chance at a block is worth over many blocks, less the fees left out. A single block you find just earns the fees in the Fees column. The times are estimated from the template sizes seen here (${hl(n(a.smallest))} to ${hl(n(a.largest))} transactions).</p>
    <p class="hint">Each second your miner works on an old block costs on average about ${hl(`${n(a.secondSats)} sat`)} (1/600 of the block reward plus fees).</p>` : ''}
  </div></details>`;
}
// Under every state: a node whose own setting is already high never sees the
// cheaper transactions, so the advice can only look upward (03.12.2026).
// 0.1 sat/vB is Core's relay floor; at or under it nothing is missed.
function feeAdviceHtml(a) {
  const lower = Number(a.minfee) > 0.1
    ? `<p class="hint">Your blockmintxfee is ${hl(`${satVb(a.minfee)} sat/vB`)}. Cheaper transactions never reach your template, so this can't tell whether a lower one would pay. Lower it, and after about ${Number(a.need).toLocaleString('en-US')} blocks the advice shows which rate pays best.</p>`
    : '';
  // Above the fold, where it is read.
  const body = feeAdviceBody(a);
  const at = body.indexOf('<details class="fee-numbers"');
  return at < 0 ? body + lower : body.slice(0, at) + lower + body.slice(at);
}
// The latest blocks the advice looks at (lib/fee-advice.js WINDOW). Fewer:
// it is still young, or the pool missed some - then the count stands under
// the heading, the same in every state (21.12.2026: it stood once there, once
// in a sentence). At the full window it says nothing new, and only the fold has it.
const FEE_WINDOW = 200;
function feeAdviceBody(a) {
  const name = escapeHtml(a.label);
  const n = (x) => Number(x).toLocaleString('en-US');
  const young = a.blocks < FEE_WINDOW ? `<p class="hint">From the last ${hl(n(a.blocks))} blocks.</p>` : '';
  if (a.state === 'ok') {
    // Outside only the trade, cost against gain, in round numbers - they are
    // estimates; the exact ones and every word behind them in the fold, the
    // reader decides (03.12.2026).
    const round = (x) => { const step = 10 ** Math.max(0, Math.floor(Math.log10(Math.abs(x) || 1)) - 1); return n(Math.round(x / step) * step); };
    // The gain the time must at least bring for the fees left out: not hung on
    // the estimate, the one number that holds either way (R-0312-01).
    const breakEven = a.secondSats > 0 && a.lostSats / a.secondSats >= 0.001 ? (a.lostSats / a.secondSats) * 1000 : null;
    return `<p><b>blockmintxfee for ${name}: ${satVb(a.best)} sat/vB is worth a try</b></p>
      ${young}
      <div class="fee-tiles">
        <div class="fee-tile fee-cost"><span class="fee-tile-label">Cost</span><span class="fee-tile-value">~${round(a.lostSats)} sat</span><span class="fee-tile-sub">fees per block</span></div>
        <div class="fee-tile fee-gain"><span class="fee-tile-label">Sooner</span><span class="fee-tile-value">~${round(a.savedMs)} ms</span><span class="fee-tile-sub">worth ~${round(a.worthSats)} sat</span></div>
      </div>
      <p class="hint">${breakEven ? `Pays off if ${name} really gets new work at least ${hl(`~${round(breakEven)} ms`)} sooner. ` : ''}The ${hl(`~${round(a.savedMs)} ms`)} is worked out from what was measured, not tried yet. Your call.</p>
      ${feeNumbersHtml(a, `<p class="hint">It leaves out about ${hl(n(a.tx - a.bestTx))} cheap transactions (under ${hl(`${satVb(a.best)} sat/vB`)}).</p>
      <p class="hint">Set it in the Bitcoin Node app: Settings → Optimization → blockmintxfee enter ${hl(satVb(a.best))}. Saving restarts Bitcoin Core.</p>`)}`;
  }
  if (a.state === 'keep') return `<p><b>blockmintxfee for ${name}: you already have the best setting</b></p>
    ${young}
    ${feeNumbersHtml(a)}`;
  if (a.state === 'empty') return `<p class="hint">No blockmintxfee advice for ${name}: it sends a job without transactions first, so your miner starts on the new block right away. Leaving out cheap transactions would not win time here.</p>`;
  if (a.state === 'sizes') return `<p class="hint">No blockmintxfee advice for ${name} yet: the templates of the last ${hl(n(a.blocks))} blocks were all about the same size, so it cannot tell yet what fewer transactions would save.</p>`;
  // A block every ten minutes or so: what is left, roughly.
  return `<p class="hint">blockmintxfee advice for ${name}: collecting data, ${hl(n(a.blocks))} of ${n(a.need)} blocks (about ${hl(fmtLong(Math.max(1, a.need - a.blocks) * 600000))} left).</p>`;
}

function renderFeeAdvice(list) {
  feeAdviceList = list;
  // One block per pool app: on a wide card each lays out on its own (11.12.2026).
  const html = list.map((a) => `<div class="fee-one">${feeAdviceHtml(a)}</div>`).join('');
  document.getElementById('fee-advice').hidden = !html;
  setHtml('fee-advice', html);
}

// ---- Choose pools: the public pools by country (lib/pool-catalog.js) ----

let poolPick = null; // the last answer of /api/pools/catalog
let localPoolsFound = []; // pool apps on this Umbrel not yet in the race
let localPoolsSeen = new Set(); // found ones already shown this visit: the fold opens once per page load
let poolPickBusy = 0; // ticks on their way: no redraw under the finger
// Not remembered either (27.11.2026): every visit opens on "Racing" and all countries.
let poolCountry = 'all';
// Every visit starts on the pools in the race: the whole list is long on a
// phone (129 rows, ten screens), and what runs is what one looks at most.
// Not remembered. "racing" falls back to all when no public pool is
// ticked yet, as on a fresh install.
let poolKind = 'racing';
let poolQuery = ''; // the search: not kept, a new visit starts with the whole list
// A routed pool has no country: a globe and "Routed" instead.
const pickFlag = (cc) => (cc ? flagOf(cc) : '\u{1F310}');
const pickCountry = (cc) => (cc ? countryName(cc) : 'Routed');

// What a row's tag means: on hover, and on a tap (a phone shows no title).
// Was a paragraph under the list (27.11.2026).
const TAG_WHY = {
  solo: 'Solo: whoever finds a block keeps it.',
  shared: "Shared: the pool's miners split the reward.",
  routed: 'Routed: the closest server is chosen for you, so where it stands is not fixed.',
  relay: (pool) => `Relay: passes on ${pool}'s jobs from here, so you see what the extra hop costs.`,
  sv2: 'SV2: this pool also offers Stratum V2. The race here measures its V1 server.',
};
// Beside a pool's name in the pools test's result (09.12.2026), not in the race table.
const SV2_TAG = ' <span class="off-tag" title="This pool also offers Stratum V2. The race here measures its V1 server.">SV2</span>';
// The tag sits inside the row's label: a tap on it must not tick the pool.
document.getElementById('pool-pick-list').addEventListener('click', (e) => {
  const t = e.target.closest('.tag[data-why]');
  if (!t) return;
  e.preventDefault();
  showToast(t.dataset.why, 'info');
});

let poolPickSeq = 0;
async function refreshPoolPick() {
  if (poolPickBusy) return;
  const seq = ++poolPickSeq;
  let answer;
  try {
    answer = await api('/api/pools/catalog');
  } catch {
    return; // the list stays as it was; the table above still works
  }
  // A tick sent while this was on its way makes the answer old: the refresh
  // after the tick brings the right one.
  if (seq !== poolPickSeq || poolPickBusy) return;
  poolPick = answer;
  renderPoolPick();
}

// Safari 26 loses the reader's place when rows are swapped far up the page:
// at the foot of the page it jumped 1,360 px up every 20 s as the pool table
// was redrawn (02.12.2026, measured in Safari 26.6). Kept and put back, as
// the peers part does after each render. Not when the move is just what the
// page grew or shrank by: that is Chrome and Firefox keeping the reader's line
// in view on purpose (review), and putting it back would undo it. Safari's
// jump matches nothing (1,425 px up while the page grew 160).
function putHtml(el, html) {
  const y = window.scrollY;
  const h = document.documentElement.scrollHeight;
  el.innerHTML = html;
  const moved = window.scrollY - y;
  if (moved && Math.abs(moved - (document.documentElement.scrollHeight - h)) > 1) window.scrollTo(window.scrollX, y);
}

// What grows or shrinks above the reader moves the page under them in a
// browser without scroll anchoring (Safari before 27): a new block's card
// growing 718 -> 880 px pushed Traffic down step by step (02.12.2026,
// Safari 26.6). There, the part of the page the reader is at is held where it
// is on screen, the way Chrome and Firefox do it themselves.
const LIVE_CARDS = '#slot-fill';
(function holdReaderPlace() {
  if (!window.ResizeObserver || (window.CSS && CSS.supports('overflow-anchor', 'auto'))) return;
  const shown = (el) => !el.hidden && el.offsetParent !== null;
  const onScreen = (el) => {
    if (!shown(el)) return false;
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < window.innerHeight;
  };
  // A long list (an open log, the pool table) is halved down to the part
  // above the screen first, not measured row by row on every scroll (review).
  const firstOnScreen = (els) => {
    let lo = 0;
    if (els.length > 16) {
      let hi = els.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (els[mid].getBoundingClientRect().bottom > 0) hi = mid;
        else lo = mid + 1;
      }
      lo = Math.max(0, lo - 1);
    }
    for (let i = lo; i < els.length; i += 1) if (onScreen(els[i])) return els[i];
    return undefined;
  };
  // From the card at the top of the screen down to the smallest part there
  // (a table row at most), each with its place among its parent's children:
  // a row drawn anew is the new row in the same place, so a table sorted
  // differently holds still and does not follow a pool to its new line.
  // The peer tables count as one block (review): inside them the peers part
  // holds the reader's row itself (3-render.js holdAnchor), and a second hold
  // on top of it would move the page twice.
  let chain = [];
  let scrolled = 0; // window.scrollY when the tops in chain were taken
  const pick = () => {
    chain = [];
    // Not Slot Fill (11.12.2026): its log gains and loses rows every few
    // minutes, and held by its last lines the card below moved with it
    // (336 px in Safari 26). The card after it is held instead; style.css
    // keeps Chrome's own anchoring off it the same way.
    // An earlier block being read is what the peers part holds as well
    // (8-earlier.js readerBlock): two holds on two places pulled at the page.
    const read = window.peerLab.readerBlock && window.peerLab.readerBlock();
    let el = read || firstOnScreen([...document.querySelectorAll('main > section, main > #tables')].filter((s) => !s.matches(LIVE_CARDS)));
    while (el && chain.length < 10) {
      chain.push({ el, at: el.parentElement ? [...el.parentElement.children].indexOf(el) : -1 });
      if (el === read || el.id === 'tables' || el.tagName === 'TR' || el.tagName === 'svg') break;
      el = firstOnScreen([...el.children]);
    }
    for (const link of chain) link.top = link.el.getBoundingClientRect().top;
    scrolled = window.scrollY;
  };
  // The deepest part still there, or its stand-in in the same place.
  const current = () => {
    let found = null;
    let parent = null;
    for (const link of chain) {
      // A stand-in only of the same kind (review): a notice put in above the
      // reader would otherwise stand in for the reader's own part.
      const el = link.el.isConnected ? link.el : parent && parent.children[link.at];
      if (!el || !shown(el) || el.tagName !== link.el.tagName) break;
      found = { el, top: link.top };
      parent = el;
    }
    return found;
  };
  // A scroll moves the part on screen, not in the page: there only what moved
  // it in the page is put right, and nothing when it still sits where it was
  // on screen (the browser's clamp at the page foot took a shrink). A resize
  // comes after the frame's scrolls: where it sits on screen counts.
  let gliding = 0; // a smooth scroll under way: put right once it ends (a scrollBy would stop it)
  let owed = 0;
  let glideEnd = null;
  const check = (resized) => {
    const part = window.scrollY > 0 && current();
    if (part) {
      const top = part.el.getBoundingClientRect().top;
      const moved = top - part.top;
      // Safari scrolls by whole pixels: a place put back twice in a frame can
      // sit just over one off, and that is still where it was (29.12.2026).
      const by = window.scrollY - scrolled;
      const still = Math.abs(moved) < 1 || (Math.abs(moved) < 2 && Math.abs(by) > 2);
      const d = resized || still ? moved : moved + by;
      if (Math.abs(d) >= 1) {
        if (gliding) owed += d;
        else window.scrollBy(0, d);
      }
    }
    pick();
  };
  const settle = () => {
    clearTimeout(glideEnd);
    glideEnd = setTimeout(() => {
      if (Date.now() - gliding < 2000 && scrolledLately()) { settle(); return; }
      gliding = 0;
      const d = owed;
      owed = 0;
      if (Math.abs(d) >= 1) window.scrollBy(0, d);
    }, 150);
  };
  let lastScroll = 0;
  const scrolledLately = () => Date.now() - lastScroll < 150;
  const smooth = (a) => a.some((x) => x && typeof x === 'object' && x.behavior === 'smooth');
  const startGlide = () => { gliding = Date.now(); settle(); };
  for (const [owner, name] of [[window, 'scrollTo'], [window, 'scroll'], [window, 'scrollBy'], [Element.prototype, 'scrollIntoView']]) {
    const f = owner[name];
    if (typeof f !== 'function') continue;
    owner[name] = function glideAware(...a) { if (smooth(a)) startGlide(); return f.apply(this, a); };
  }
  window.addEventListener('scroll', () => { lastScroll = Date.now(); check(false); }, { passive: true });
  const ro = new ResizeObserver(() => check(true));
  document.querySelectorAll('main > section, main > section > *, main > #tables').forEach((el) => ro.observe(el));
  pick();
})();

// Written only when it changed: a redraw every refresh took the keyboard
// focus off a switch and shut an open country list on iOS.
function setHtml(id, html) {
  const el = document.getElementById(id);
  if (el && drawnHtml.get(el) !== html) { putHtml(el, html); drawnHtml.set(el, html); }
}

function renderPoolPick() {
  const box = document.getElementById('pool-pick');
  if (!box || !poolPick) return;
  // The kind and the search first: the countries then count only pools that
  // are left. The search looks in the name, the place and the address.
  const q = poolQuery.trim().toLowerCase();
  // Only public pools are listed here: a race of own or local pools alone starts on All.
  if (poolKind === 'racing' && !box.dataset.seen && !poolPick.pools.some((p) => p.enabled)) poolKind = 'all';
  // A search looks through every pool, also from "Racing": it is how a new one is found.
  const kind = poolKind === 'racing' && q ? 'all' : poolKind;
  const pools = poolPick.pools.filter((p) => (kind === 'all' || (kind === 'racing' ? p.enabled : p.kind === kind))
    && (!q || [p.name, p.host, p.region, pickCountry(p.country), p.routed ? 'routed' : '', p.relay ? 'relay ' + p.relay : ''].some((t) => t && t.toLowerCase().includes(q))));
  const racing = poolPick.racing;
  // Each tab says how many pools it holds, so opening on "Racing" does not
  // look like all there is.
  const tabCount = { racing: poolPick.pools.filter((p) => p.enabled).length, all: poolPick.pools.length };
  for (const p of poolPick.pools) tabCount[p.kind] = (tabCount[p.kind] || 0) + 1;
  for (const b of document.querySelectorAll('#pool-pick-kind button')) {
    if (!b.dataset.label) b.dataset.label = b.textContent;
    const label = `${escapeHtml(b.dataset.label)} <b>${tabCount[b.dataset.kind] || 0}</b>`;
    if (b.dataset.drawn !== label) { putHtml(b, label); b.dataset.drawn = label; }
    // While searching from "Racing" the list shows every pool: "All" says so.
    const on = b.dataset.kind === kind;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
  const counts = new Map();
  for (const p of pools) counts.set(p.country || '', (counts.get(p.country || '') || 0) + 1);
  const countries = [...counts.keys()].filter(Boolean).sort((a, b) => pickCountry(a).localeCompare(pickCountry(b)));
  // A country with nothing left shows all. While searching only for this
  // draw: an empty search gives the country back.
  let cc = poolCountry;
  if (cc !== 'all' && !counts.has(cc === 'routed' ? '' : cc)) {
    cc = 'all';
    if (!q) poolCountry = cc;
  }

  // The own and hand-added pools race too but are not on this list: said, so
  // the count here and the one on "Racing" do not seem to disagree.
  const own = racing - tabCount.racing;
  document.getElementById('pool-pick-sum').textContent =
    `${racing} racing${own > 0 ? ` · ${own} own` : ''} · ${poolPick.pools.length} public pools`;
  // A fresh install has nothing racing: the list is what to do first.
  if (!box.dataset.seen) {
    box.dataset.seen = '1';
    if (!racing) box.open = true;
  }

  const options = [['all', 'All countries', pools.length]]
    .concat(countries.map((c) => [c, `${pickFlag(c)} ${pickCountry(c)}`, counts.get(c)]));
  if (counts.has('')) options.push(['routed', `${pickFlag('')} Routed`, counts.get('')]);
  setHtml('pool-pick-filter', options.map(([k, t, n]) =>
    `<button type="button" data-action="pool-country" data-cc="${escapeHtml(k)}" class="${k === cc ? 'on' : ''}" aria-pressed="${k === cc}">${escapeHtml(t)}<small>${n}</small></button>`).join(''));
  setHtml('pool-pick-select', options.map(([k, t, n]) =>
    `<option value="${escapeHtml(k)}"${k === cc ? ' selected' : ''}>${escapeHtml(t)} (${n})</option>`).join(''));

  const shown = pools
    .filter((p) => cc === 'all' || (cc === 'routed' ? !p.country : p.country === cc))
    .sort((a, b) => (a.country ? 0 : 1) - (b.country ? 0 : 1) || pickCountry(a.country).localeCompare(pickCountry(b.country)) || a.name.localeCompare(b.name));
  const full = racing >= poolPick.max;
  setHtml('pool-pick-list', shown.length ? shown.map((p) => {
    const where = p.country ? [p.region, pickCountry(p.country)].filter(Boolean).join(', ') : 'closest server';
    const tag = (p.relay ? `relay → ${p.relay}` : p.routed ? `${p.kind} · routed` : p.kind) + (p.sv2 ? ' · SV2' : '');
    const why = [p.relay ? TAG_WHY.relay(p.relay) : [TAG_WHY[p.kind], p.routed ? TAG_WHY.routed : ''].filter(Boolean).join(' '), p.sv2 ? TAG_WHY.sv2 : ''].filter(Boolean).join(' ');
    const off = full && !p.enabled;
    return `<li><label class="${p.enabled ? 'on' : ''}"${off ? ` title="At most ${poolPick.max} pools race at once - switch one off first"` : ''}>
      <span class="n">${pickFlag(p.country)} ${escapeHtml(p.name)}</span>
      <span class="w">${p.paused ? '<b class="paused">Paused in the table</b> · ' : ''}${escapeHtml(where)}</span>
      <span class="tag${p.kind === 'shared' ? ' shared' : ''}" title="${escapeHtml(why)}" data-why="${escapeHtml(why)}">${escapeHtml(tag)}</span>
      <input type="checkbox" data-action="pick-pool" data-host="${escapeHtml(p.host)}" data-port="${p.port}" aria-label="${escapeHtml(p.name)}" ${p.enabled ? 'checked' : ''}${off ? ' class="full" aria-disabled="true"' : ''} />
    </label></li>`;
  }).join('') : `<li class="hint">${q ? 'No pool matches.' : kind === 'racing' ? 'No public pool ticked yet - pick some under All.' : 'No pool of this kind here.'}</li>`);
}

function setPoolKind(kind) {
  poolKind = kind;
  renderPoolPick();
}

function setPoolCountry(cc) {
  poolCountry = cc;
  renderPoolPick();
}

// How a pool app of this Umbrel hears of a new block (server: local-pools
// blockPath), beside its "local" tag (12.12.2026).
const PATH_TAGS = Object.fromEntries([
  ['ipc', 'IPC', 'Core tells it about a new block directly and hands it the template over IPC.'],
  ['zmq', 'ZMQ', 'Hears about a new block from Core over ZMQ, then asks for the template (getblocktemplate).'],
  // Bassin's log says ZMQ while the IPC switch is on (lib/bassin-log.js, 21.12.2026).
  ['zmq-missed', 'ZMQ', 'IPC is on in Bitcoin Node, but Bassin started without it: it hears about new blocks over ZMQ. Restart Bassin to switch it to IPC.'],
  ['poll-0.5', 'polls 0.5 s', 'Asks Core every 0.5 s whether there is a new block, so it can start up to 0.5 s late.'],
  ['poll-1', 'polls 1 s', 'Asks Core every second whether there is a new block, so it can start up to 1 s late.'],
].map(([k, text, why]) => [k, ` <span class="off-tag" title="${why}" data-why="${why}">${text}</span>`]));

// A pool on this Umbrel or this network: a container name (no dot, as the
// pool apps are reached), a private address or a .local name. Orange with a
// "local" tag in the table, like "Your pool" on the block card (27.11.2026).
// The same rule as the server's (lib/stratum-auto.js isLocalHost): a public
// IPv6 address has no dot either, "10.example.org" is a name (R-2811-04).
function localPool(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '').replace(/^::ffff:(?=\d+\.)/, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
  if (h.includes(':')) {
    // ::1 in any spelling, fc00::/7, fe80::/10 - by the first group's value.
    const [head, tail = ''] = h.split('::');
    const parts = (x) => (x ? x.split(':') : []);
    const groups = h.includes('::')
      ? [...parts(head), ...Array(Math.max(0, 8 - parts(head).length - parts(tail).length)).fill('0'), ...parts(tail)]
      : parts(h);
    const n = groups.map((g) => parseInt(g, 16));
    if (n.length === 8 && n.slice(0, 7).every((x) => x === 0) && n[7] === 1) return true;
    const first = n[0] || 0;
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return !h.includes('.') || h.endsWith('.local');
}

// ---- Find your fastest pool (lib/stratum-auto.js) ----

let autoStatus = null; // the last answer of /api/pools/auto
// The whole ranking stays open across redraws: the card is drawn anew
// whenever "finished … ago" moves on (review).
// The fastest pools as a list (03.12.2026): each with its numbers and its
// server to copy; one line per pool on a wide card, stacked on a phone. After
// a final - and while it runs - its pools by the final's numbers, five in view
// and the rest one click away.
// A pool whose first job for a block has only the coinbase (04.12.2026).
const EMPTY_TAG = ' <span class="off-tag" title="Most of its first jobs had no transactions yet. The time is the empty job&#39;s.">empty job first</span>';
const EMPTY_SHORT = EMPTY_TAG.replace('>empty job first<', '>empty<');

// The address a miner connects to (02.12.2026); on a phone it breaks after
// "//" and before the port, never inside a word. Shown only: when it does
// not fit, "stratum+tcp://" on one line and the server whole on the next (one
// box); only a server longer than the line breaks, after a dot. Hyphens do
// not break (U+2011). Copy takes the address as it is.
const stratumUrl = (p) => `stratum+tcp://${p.host}:${p.port}`;
const shownUrl = (p) => `stratum+tcp://<wbr><span class="u-host">${escapeHtml(p.host).replace(/-/g, '\u2011').replace(/\./g, '.<wbr>')}:${escapeHtml(String(p.port))}</span>`;
const connectBox = (p) => (p.host && p.port ? `<span class="auto-connect"><code>${shownUrl(p)}</code><button type="button" class="secondary" data-action="copy-text" data-text="${escapeHtml(stratumUrl(p))}">Copy</button></span>` : '');

const QUALIFYING_TAG = ' <span class="off-tag" title="Not in the final: it fills this place with its numbers from the qualifying rounds.">qualifying</span>';
function poolList(pools, isFinal) {
  if (!pools.length) return '';
  // On a phone only the time stays, beside the name (03.12.2026).
  const behind = (p) => (isFinal && p.finalMs != null
    ? `<span class="at-behind hint">${fmtMs(p.finalMs)}<span class="at-words"> behind the first</span></span><span class="at-firsts hint">first on ${num(p.finalFirsts ?? 0)} of ${num(p.finalBlocks ?? 0)}</span>`
    : `<span class="at-behind hint">${fmtMs(p.firstMs)}<span class="at-words"> behind the first</span></span><span class="at-firsts hint">first on ${num(p.firsts ?? 0)} of ${num(p.blocks ?? 0)}</span>`);
  // In the final's list, one that filled a place from the qualifying rounds
  // says so: its numbers are not the final's (review R-1212-05 #16).
  const items = pools.map((p, i) => `<li${isFinal && i >= 5 ? ' class="at-more"' : ''}><div class="at-row"><span class="at-name">${pickFlag(p.country)} ${escapeHtml(p.name)}${p.emptyFirst ? EMPTY_SHORT : ''}${p.sv2 ? SV2_TAG : ''}${isFinal && p.finalMs == null ? QUALIFYING_TAG : ''}</span>${behind(p)}${connectBox(p)}</div></li>`).join('');
  const toggle = isFinal && pools.length > 5
    ? `<button type="button" class="link" data-action="final-all">${autoFinalOpen ? 'Show top 5 only' : `Show all ${pools.length} in the final`}</button>` : '';
  return `<ol class="auto-top${autoFinalOpen ? ' at-all' : ''}">${items}</ol>${toggle}`;
}
let autoAllOpen = false;
// The finished run whose result is folded away, kept across visits.
let foldedRun = (() => { try { return localStorage.getItem('peerlab.testResultFolded') || ''; } catch { return ''; } })();
function resultFolded(run) {
  if (run !== undefined) {
    foldedRun = run;
    try { localStorage.setItem('peerlab.testResultFolded', run); } catch { /* private window */ }
  }
  return foldedRun;
}
// "Without empty" is on for this run (its startedAt), else null (11.12.2026).
let autoNoEmpty = null;
// Rows of the whole ranking opened with a tap, by address: they stay open
// when the card is drawn anew (07.12.2026).
const autoRowsOpen = new Set();
// The final's whole list, folded the same way (03.12.2026).
let autoFinalOpen = false;
// Which pools the next run tests: all, solo or shared. Starts on all each time.
let autoKind = 'all';
let autoKinds = null; // what each would take, from the last answer
const KIND_WORD = { all: '', solo: 'solo ', shared: 'shared ' };

// How long something takes or has left, in the page's one form for
// durations: "10m", "1h 30m", "2d 9h". An estimate, so under a day the
// minutes go in tens and past it only the hours.
function fmtLong(ms) {
  // Under an hour in minutes: "about 1 h left" with ten to go misled (review).
  if (ms < 3_570_000) return `${Math.max(1, Math.round(ms / 60000))}m`;
  if (ms < 86_100_000) {
    const tens = Math.round(ms / 600000);
    const h = Math.floor(tens / 6);
    const m = (tens % 6) * 10;
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  const h = Math.round(ms / 3600000);
  const d = Math.floor(h / 24);
  const r = h % 24;
  return r ? `${d}d ${r}h` : `${d}d`;
}

// A difference: − sooner, + later, and 0 ms with no sign where it rounds to
// nothing ("+0 ms" read as a delay).
function signedMs(ms) {
  if (ms == null) return NONE;
  const n = Math.round(ms);
  if (n === 0) return '0\u00a0ms';
  return `${n < 0 ? '\u2212' : '+'}${fmtMs(Math.abs(n))}`;
}

// The page runs on plain http on the LAN, where navigator.clipboard is not
// there: then the old way, a selected text area and the copy command.
async function copyText(text, button) {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); ok = true; }
  } catch { /* fall through */ }
  if (!ok) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    // 16px: iOS zooms in on a smaller field it focuses (review).
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px;';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    area.remove();
    if (button) button.focus();
  }
  if (button) {
    // Its own label kept once: a second click within the 1.5 s would take
    // "Copied" for it and leave it there (review).
    if (!button.dataset.label) button.dataset.label = button.textContent;
    button.textContent = ok ? 'Copied' : 'Select and copy';
    // Nothing copied: the address beside it is selected, as it is, for the
    // reader to copy by hand (review). Shown with no-break hyphens; plain here.
    const shown = !ok && button.parentElement && button.parentElement.querySelector('code');
    if (shown) {
      shown.textContent = text;
      const range = document.createRange();
      range.selectNodeContents(shown);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
    clearTimeout(button.copyTimer);
    button.copyTimer = setTimeout(() => { button.textContent = button.dataset.label; }, 1500);
  }
}

// Every address box of the final's list as wide as the longest, so the Copy
// buttons line up (07.12.2026). Measured on one line in a hidden copy, folded
// rows too; set from here, as the page's rules block style attributes in the
// HTML. In a folded card nothing has a width: left as it is, and measured
// again when the card opens.
function alignFinalAddrs() {
  for (const ol of document.querySelectorAll('#auto-card .auto-top')) {
    const codes = [...ol.querySelectorAll('.auto-connect code')];
    if (!codes.length) continue;
    const probe = document.createElement('span');
    probe.className = 'auto-connect at-probe';
    const code = probe.appendChild(document.createElement('code'));
    ol.appendChild(probe);
    let widest = 0;
    for (const c of codes) { code.innerHTML = c.innerHTML; widest = Math.max(widest, code.getBoundingClientRect().width); }
    probe.remove();
    if (widest > 0) ol.style.setProperty('--at-addr', `${Math.ceil(widest)}px`);
  }
}

function renderAuto(s) {
  if (!s) return;
  const changed = !autoStatus || autoStatus.state !== s.state;
  autoStatus = s;
  foldSums();
  // The whole ranking starts folded for each finished run.
  if (s.state !== 'done') { autoAllOpen = false; autoRowsOpen.clear(); }
  // The final's list stays as the reader left it, from the standing to the result.
  if (s.state === 'off' || (s.state === 'running' && !s.final)) autoFinalOpen = false;
  // Only a running test takes the card over. Once done, the race is back as it
  // was, with the result above it (22.12.2026: a finished test left standing
  // hid the race for days, and looked as if nothing ran).
  const on = s.state === 'running';
  const sec = document.getElementById('stratum-race');
  sec.classList.toggle('auto-on', on);
  // No local pool: nothing to be "vs", the pools are ranked by their average.
  sec.classList.toggle('auto-noown', on && !s.own);
  const box = document.getElementById('auto-toggle');
  const ask = document.getElementById('auto-ask');
  // Started from another tab meanwhile: the question is old (R-2911-01).
  if (s.state === 'running' && !ask.hidden) ask.hidden = true;
  // Finished or stopped elsewhere meanwhile: nothing left to stop.
  if (s.state !== 'running') document.getElementById('auto-stop-ask').hidden = true;
  if (box && (changed || document.activeElement !== box) && !box.disabled && ask.hidden) box.checked = on;
  const card = document.getElementById('auto-card');
  card.hidden = s.state === 'off';
  if (s.state === 'off') return;
  const own = s.own ? `<b class="local-pool">${escapeHtml(s.own.label)}</b>` : null;
  let html;
  if (s.state === 'running') {
    const lead = s.fastest[0];
    const where = own && s.of > 1 ? ` So far ${own} is <b>${hl(`#${s.rank}`)}</b> of ${hl(s.of)}.`
      : !own && lead ? ` Fastest so far: <b>${escapeHtml(lead.name)}</b>.` : '';
    // The final (03.12.2026): the fastest race once more, on the same blocks.
    const title = s.final
      ? `Final · the fastest ${s.final.pools} head to head · block ${s.final.blocks} of ${s.final.of}`
      : `Testing ${KIND_WORD[s.kind] || ''}pools${s.onTrial ? ` · ${s.onTrial} on trial` : ''} · ${s.tested} of ${s.total} done`;
    html = `<div class="auto-head"><b>${title}</b><span class="hint">about ${fmtLong(s.remainingMs)} left</span></div>
      <progress max="${s.blocksTotal || s.total}" value="${s.blocksTotal ? s.blocksDone : s.tested}"></progress>
      <p class="hint">Watching only: the pools change by themselves.${where}</p>
      ${s.final ? `<p class="auto-sub">Standing so far</p>${poolList(s.ranking.filter((p) => p.status === 'final'), true)}` : ''}
      ${s.coreSilent ? '<p class="hint"><b>Waiting for Core:</b> the last blocks have no announcement from your node\'s Core (ZMQ) on record, and the test is timed on it.</p>' : ''}
      ${s.stalledMin != null ? `<p class="hint"><b>No new block for ${hl(`${s.stalledMin.toLocaleString('en-US')} min`)}.</b> The test goes on with the next one; the time left counts from then.</p>` : ''}`;
  } else {
    const took = s.finishedAt && s.startedAt ? ` in ${fmtLong(s.finishedAt - s.startedAt)}` : '';
    const head = own
      ? `<p class="auto-big">${own} is #${s.rank} of ${s.of}</p>
        <p class="hint">${hl(s.faster)} ${s.faster === 1 ? 'pool was' : 'pools were'} faster than yours, ${hl(s.even)} about even, ${hl(s.slower)} slower${s.silent ? `, ${hl(s.silent)} never sent work` : ''}.</p>`
      : `<p class="hint">No local pool to compare with: ranked by how far behind the first job for each block each pool's job came.${s.silent ? ` ${hl(s.silent)} ${s.silent === 1 ? 'pool' : 'pools'} never sent work.` : ''}</p>`;
    // The top five are the ones the button takes (R-1012-03); the rest of the
    // final with enough answers follows behind "Show all".
    // "Fastest 5" or "Without empty" (11.12.2026): the switch only when an
    // empty one is among the five; the button takes the five shown.
    const anyEmpty = (s.fastest || []).some((p) => p.emptyFirst);
    const noEmpty = anyEmpty && autoNoEmpty === s.startedAt;
    const top = (noEmpty ? s.fastestNoEmpty : s.fastest) || [];
    const sw = anyEmpty ? `<div class="rt-switch auto-kind at-switch" role="group" aria-label="Which five">${[['', 'Fastest 5'], ['1', 'Without empty']].map(([v, t]) =>
      `<button type="button" data-no-empty="${v}" class="${Boolean(v) === noEmpty ? 'on' : ''}" aria-pressed="${Boolean(v) === noEmpty}">${t}</button>`).join('')}</div>` : '';
    const inTop = new Set(top.map((p) => `${p.host}:${p.port}`));
    // "Without empty" holds for the whole list, not only the five (review R-1212-05 #16).
    const inFinal = (s.ranking || []).filter((p) => p.finalMs != null && !p.fewReports && !inTop.has(`${p.host}:${p.port}`)
      && !(noEmpty && p.emptyFirst));
    const finalists = top.filter((p) => p.finalMs != null).length + inFinal.length;
    const list = poolList(finalists ? [...top, ...inFinal] : top, finalists > 0);
    // What the button adds: the five fastest, or fewer when fewer were measured.
    // As many as the server takes: never one with too few answers (R-0912-01).
    const topN = Math.min(5, top.length);
    // Every pool tested, in the same order (R-2911-01): behind the first job,
    // how often first, how many of its 10 blocks it answered and, with a
    // local pool, against yours.
    // In the group order, the numbers it shows: the final has its own list.
    // A pool that answered few of its blocks takes its place by time too,
    // grey and tagged, its "Answered" beside it (12.12.2026): only the top,
    // the final and "Use the top" leave it out.
    const byGroup = (s.ranking || []).slice().sort((a, b) =>
      (a.firstMs == null) - (b.firstMs == null) || (a.firstMs ?? 0) - (b.firstMs ?? 0) || (b.firsts ?? 0) - (a.firsts ?? 0));
    // One row per pool, the whole name always (07.12.2026: nothing cut off),
    // a long one going on under the name, not under the flag. A tap opens the
    // rest: on a phone the numbers that have no column there, then "empty job
    // first" and SV2 in words and the address to copy. On a wide card nothing
    // opens: the address has a column of its own, and "empty" and SV2 say it
    // when pointed at (12.12.2026).
    const cols = own ? 8 : 7;
    const rows = byGroup.map((p, i) => {
      const key = `${p.host}:${p.port}`;
      const open = autoRowsOpen.has(key);
      const name = escapeHtml(p.name).replace(/\.(?=\S)/g, '.<wbr>');
      const narrow = `<p class="ar-narrow">${own ? `vs yours: ${signedMs(p.vsOwnMs)} · ` : ''}Wins: ${num(p.firsts ?? 0)} · Answered: ${num(p.reports ?? 0)} of ${num(p.blocks ?? 0)}</p>`;
      const empty = (p.emptyFirst ? '<p>Empty job first: most of its first jobs had no transactions yet. The time is the empty job’s.</p>' : '')
        + (p.sv2 ? `<p>${TAG_WHY.sv2}</p>` : '');
      return `<tr class="ar-row${p.fewReports ? ' pool-off' : ''}${open ? ' ar-open' : ''}" data-key="${escapeHtml(key)}">
        <td class="c-rank">${i + 1}</td>
        <td class="c-name"><span class="ar-pool"><span class="ar-flag">${pickFlag(p.country)}</span><span class="ar-text">${name}${p.emptyFirst ? ' <span class="off-tag" title="Most of its first jobs had no transactions yet. The time is the empty job&#39;s.">empty</span>' : ''}${p.sv2 ? SV2_TAG : ''}${p.fewReports ? ' <span class="off-tag">few answers</span>' : ''}</span></span></td>
        <td class="c-addr">${p.host && p.port ? `<span class="ar-copy"><code>${escapeHtml(stratumUrl(p))}</code><button type="button" class="secondary" data-action="copy-text" data-text="${escapeHtml(stratumUrl(p))}">Copy</button></span>` : ''}</td>
        <td class="c-ms">${fmtMs(p.firstMs)}</td>
        <td class="c-wins">${p.firsts ?? 0}</td>
        <td class="c-ans">${p.reports ?? 0} of ${p.blocks ?? 0}</td>
        ${own ? `<td class="c-vs">${signedMs(p.vsOwnMs)}</td>` : ''}
        <td class="c-chev" aria-hidden="true"><span>›</span></td>
      </tr>
      <tr class="ar-detail"${open ? '' : ' hidden'} data-key="${escapeHtml(key)}"><td colspan="${cols}">${narrow}${empty}<div class="ar-addr">${connectBox(p)}</div></td></tr>`;
    }).join('');
    const all = rows ? `<details class="auto-all"${autoAllOpen ? ' open' : ''}><summary>All ${s.ranking.length} pools</summary>
      <div class="auto-rank-wrap"><table class="auto-rank"><thead><tr><th class="c-rank">#</th><th class="c-name">Pool</th><th class="c-addr"></th><th class="c-ms">Behind first</th><th class="c-wins">Wins</th><th class="c-ans">Answered</th>${own ? '<th class="c-vs">vs yours</th>' : ''}<th class="c-chev"></th></tr></thead>
      <tbody>${rows}</tbody></table></div></details>` : '';
    // Folded, the line names the fastest; it stays folded for this run.
    html = `<details class="auto-result"${resultFolded() === String(s.startedAt) ? '' : ' open'}><summary><span class="auto-head"><b>Done · ${s.total} ${KIND_WORD[s.kind] || ''}pools tested${took}</b>${s.finishedAt ? `<span class="hint ar-when">finished ${fmtDuration(Date.now() - s.finishedAt)} ago</span>` : ''}${top.length ? `<span class="hint ar-best">Fastest for your node: <b>${escapeHtml(top[0].name)}</b></span>` : ''}</span></summary>
      ${head}
      ${finalists ? `<p class="auto-sub">Final · the fastest ${finalists} head to head on the same ${s.finalBlocks} blocks</p>` : '<p class="auto-sub">Fastest for your node</p>'}
      ${sw}
      ${list}
      ${all}
      <div class="auto-btns">${topN ? `<button type="button" data-action="auto-use">Use the top ${topN}</button>` : ''}<button type="button" class="secondary" data-action="auto-again">Run again</button><button type="button" class="secondary" data-action="auto-remove">Remove result</button></div>
      ${topN ? `<p class="hint">Replaces the pools you raced before.${own ? ' Your own pool stays.' : ''}</p>` : ''}</details>`;
  }
  setHtml('auto-card', html);
  alignFinalAddrs();
}

// Switching it on asks first, with how long the run takes: after that one
// can only watch.
async function askAuto() {
  const ask = document.getElementById('auto-ask');
  let p = autoStatus;
  if (!p || !p.kinds) {
    try { p = await api('/api/pools/auto'); } catch { p = null; }
  }
  autoKinds = p && p.kinds;
  autoKind = 'all';
  autoAsk = p;
  drawAsk();
  ask.hidden = false;
  // From "Run again" too: the switch goes with the question.
  document.getElementById('auto-toggle').checked = true;
  // On a phone the question may open below the screen's edge (11.12.2026).
  ask.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

let autoAsk = null;
function drawAsk() {
  const p = autoAsk;
  const k = autoKinds && autoKinds[autoKind];
  setHtml('auto-kind', autoKinds ? ['all', 'solo', 'shared'].map((kind) =>
    `<button type="button" data-auto-kind="${kind}" class="${kind === autoKind ? 'on' : ''}" aria-pressed="${kind === autoKind}">${kind[0].toUpperCase()}${kind.slice(1)} <b>${autoKinds[kind].total}</b></button>`).join('') : '');
  // No trial place left beside the local pools: said, and no Start (review).
  // Nothing loaded: no Start either, it would not say what it starts (R-2911-01).
  const full = p && p.places != null && p.places <= 0;
  document.getElementById('auto-yes').disabled = Boolean(full) || !autoKinds;
  const est = !autoKinds ? 'Could not load the pool list - try again in a moment.'
    : full ? 'Your local pools fill all 20 places: remove some to test others.'
    : k && k.estimateMs != null ? `Takes about ${fmtLong(k.estimateMs)}. You can only watch while it runs.` : 'You can only watch while it runs.';
  // A pool app on this Umbrel that is not racing: said before the run starts,
  // so it is compared against. Nothing when there is none to add.
  const found = `${localPoolsFound.join(', ')} ${localPoolsFound.length === 1 ? 'is' : 'are'} on this Umbrel: add it below to see where it stands.`;
  const own = p && p.hasOwn === false && localPoolsFound.length ? `<br><b>${escapeHtml(found)}</b>` : '';
  putHtml(document.getElementById('auto-ask-text'), `${escapeHtml(est)}${full ? '' : own}`);
}

document.getElementById('auto-kind').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-auto-kind]');
  if (!b) return;
  autoKind = b.dataset.autoKind;
  drawAsk();
});

async function setAuto(on, use = false) {
  const box = document.getElementById('auto-toggle');
  if (box.disabled) return; // a second tap while the first is under way
  box.disabled = true;
  try {
    // Which run's five: a tab left open on an earlier run is refused (R-1012-03).
    const run = on || use ? autoStatus && autoStatus.startedAt : stopRun;
    const noEmpty = Boolean(run) && autoNoEmpty === run && (autoStatus.fastest || []).some((p) => p.emptyFirst);
    const r = await api('/api/pools/auto', { method: 'POST', body: JSON.stringify(on ? { on, kind: autoKind } : { on, use, run, ...(use ? { noEmpty } : {}) }) });
    // As many as joined: fewer when the race was nearly full (R-2911-01).
    const added = r && r.added;
    const usedText = !added ? 'No pool was added: none had enough answers, or the race is full.'
      : added === 1 ? 'The fastest races from now on.' : `The ${added} fastest race from now on.`;
    // It ended by itself before the tap: nothing was stopped, its result shows.
    if (!r || r.stopped !== false) showToast(on ? 'Testing the pools. The first ones connect within half a minute.' : use ? usedText : 'Stopped. Your pools from before the test are back.', 'success');
  } catch (err) {
    showToast(`Could not change Find your fastest pool: ${err.message}`, 'error');
  } finally {
    box.disabled = false;
    document.getElementById('auto-ask').hidden = true;
    document.getElementById('auto-stop-ask').hidden = true;
    const s = await api('/api/pools/auto').catch(() => null);
    if (s) { box.checked = s.state === 'running'; renderAuto(s); }
    refreshPools();
  }
}

// The result goes, the race and its pools stay. A page left open on an earlier
// run is refused, as with "Use the top 5".
async function removeResult(btn) {
  if (btn.disabled) return;
  btn.disabled = true;
  poolsSeq += 1; // a refresh under way still has the result: it must not draw it again
  try {
    await api('/api/pools/auto', { method: 'POST', body: JSON.stringify({ on: false, remove: true, run: autoStatus && autoStatus.startedAt }) });
  } catch (err) {
    showToast(`Could not change Find your fastest pool: ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    renderAuto(await api('/api/pools/auto').catch(() => null));
    refreshPools();
  }
}

async function setRace(box) {
  const enabled = box.checked;
  box.disabled = true;
  stratumEpoch += 1;
  try {
    const result = await api('/api/stratum/toggle', { method: 'POST', body: JSON.stringify({ enabled }) });
    // What the server stored: the box keeps focus after a click, so the
    // status poll (applyStratumEnabled) would leave it as it is.
    if (box.isConnected) box.checked = Boolean(result.enabled);
    // Switched on: the pool apps are looked for at once, then soon again.
    if (result.enabled) { localPoolsAtMs = 0; localPoolsEmpty = 0; }
    const body = document.getElementById('stratum-body');
    foldInPlace({ anchor: box, box: body.closest('section') || body, open: Boolean(result.enabled), set: (on) => applyStratumEnabled(on) });
    showToast(
      result.enabled
        ? 'Stratum Race turned on. Pool connections open within half a minute.'
        : 'Stratum Race turned off. Pool connections close within half a minute.',
      'success',
    );
    if (result.enabled) refreshPools();
  } catch (err) {
    if (box.isConnected) box.checked = !enabled;
    showToast(`Could not change Stratum Race: ${err.message}`, 'error');
  } finally {
    stratumEpoch += 1;
    box.disabled = false;
  }
}

// The switch goes on at the tap, with the question under it: left off until
// Start, it looked as if it did not work (11.12.2026). Cancel, or the switch
// tapped again while asking, puts it back off; nothing has started then.
function cancelAsk() {
  document.getElementById('auto-ask').hidden = true;
  document.getElementById('auto-toggle').checked = false;
}
document.getElementById('auto-toggle').addEventListener('change', (e) => {
  if (e.target.checked) askAuto();
  else if (!document.getElementById('auto-ask').hidden) cancelAsk();
  else if (autoStatus && autoStatus.state !== 'running') return;
  else {
    // A running test is asked about first: one stray tap on a phone threw a
    // day of testing away (22.12.2026). It still runs, so the switch stays on;
    // a second tap closes the question.
    e.target.checked = true;
    askStop(false);
  }
});
// The race's own switch ends a running test too, so it asks the same
// (review 22.12.2026); "Stop test" then does what that switch was tapped for.
let stopRaceToo = false;
let stopRun = null; // the run the question was asked about
function askStop(race) {
  const ask = document.getElementById('auto-stop-ask');
  ask.hidden = !ask.hidden && stopRaceToo === race;
  stopRaceToo = race;
  stopRun = autoStatus && autoStatus.startedAt;
  if (!ask.hidden) ask.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
document.getElementById('auto-stop-yes').addEventListener('click', () => {
  if (!stopRaceToo) { setAuto(false); return; }
  document.getElementById('auto-stop-ask').hidden = true;
  const box = document.getElementById('stratum-toggle');
  box.checked = false;
  setRace(box);
});
document.getElementById('auto-stop-no').addEventListener('click', () => { document.getElementById('auto-stop-ask').hidden = true; });
document.getElementById('auto-yes').addEventListener('click', () => setAuto(true));
document.getElementById('auto-no').addEventListener('click', cancelAsk);
// At the click, not on 'toggle': that comes later, maybe on a card already
// drawn anew (review).
document.getElementById('auto-card').addEventListener('click', (e) => {
  const sum = e.target.closest('.auto-all > summary');
  if (sum) autoAllOpen = !sum.parentElement.open;
  const res = e.target.closest('.auto-result > summary');
  if (res && autoStatus) resultFolded(res.parentElement.open ? String(autoStatus.startedAt) : '');
  // A row opens with a tap and closes with one on it or on what it opened -
  // but not when that tap was on Copy.
  const row = !e.target.closest('button, code') && e.target.closest('.auto-rank tr[data-key]');
  // On a wide card the address has its column and the tags their tooltips:
  // nothing to open there (an open row still closes).
  const wide = row && row.closest('table').querySelector('td.c-addr')?.offsetParent != null;
  const head = row && (row.classList.contains('ar-detail') ? row.previousElementSibling : row);
  if (row && (!wide || head.classList.contains('ar-open'))) {
    const key = row.dataset.key;
    const tr = row.classList.contains('ar-detail') ? row.previousElementSibling : row;
    const open = !autoRowsOpen.has(key);
    if (open) autoRowsOpen.add(key); else autoRowsOpen.delete(key);
    tr.classList.toggle('ar-open', open);
    tr.nextElementSibling.hidden = !open;
  }
  const fin = e.target.closest('button[data-action="final-all"]');
  if (fin) {
    autoFinalOpen = !autoFinalOpen;
    const ol = fin.parentElement.querySelector('.auto-top');
    if (ol) ol.classList.toggle('at-all', autoFinalOpen);
    const n = ol ? ol.children.length : 0;
    fin.textContent = autoFinalOpen ? 'Show top 5 only' : `Show all ${n} in the final`;
  }
});
document.getElementById('auto-card').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-action]');
  if (!b) return;
  if (b.dataset.action === 'auto-use') setAuto(false, true);
  if (b.dataset.action === 'copy-text') copyText(b.dataset.text, b);
  if (b.dataset.action === 'auto-again') askAuto();
  if (b.dataset.action === 'auto-remove') removeResult(b);
});
document.getElementById('auto-card').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-no-empty]');
  if (!b || !autoStatus) return;
  autoNoEmpty = b.dataset.noEmpty ? autoStatus.startedAt : null;
  renderAuto(autoStatus);
  // The card is drawn anew: the focus goes back to the switch (review).
  document.querySelector(`#auto-card button[data-no-empty="${b.dataset.noEmpty}"]`)?.focus();
});

function renderPools(pools) {
  // This table owns the enabled checkboxes, and a poll landing on a
  // just-clicked one puts it straight back.
  if (deferRender('pools', '#pool-table', () => renderPools(pools))) return;
  const tbody = document.querySelector('#pool-table tbody');
  if (!pools.length) {
    putHtml(tbody, '<tr><td colspan="12" class="hint">No pools yet - tick some under Choose pools, or add your own.</td></tr>');
    foldSums();
    return;
  }
  // Remove on every pool, the list's too: out of the race and the table right
  // here, numbers kept - the same as an untick under "Choose pools" (27.11.2026).
  // During "Find your fastest pool": each pool's part in the run, the local
  // pool first, then the five, then the ones on trial.
  const run = autoStatus && autoStatus.state === 'running' ? autoStatus : null;
  // Nothing opens during a run; a row left open would open again by itself after it.
  if (run && openRow && openRow.startsWith('pool-table ')) openRow = null;
  const part = new Map(run ? run.pools.filter((r) => r.id != null).map((r) => [r.id, r]) : []);
  const order = (p) => (localPool(p.host) ? 0 : part.has(p.id) ? 1 : 2);
  const rows = run ? [...pools].sort((a, b) => order(a) - order(b) || (part.get(a.id)?.vsOwnMs ?? Infinity) - (part.get(b.id)?.vsOwnMs ?? Infinity)) : pools;
  // Five rows show: the local pools, and the best of the rest fill up the five.
  // The rest waits behind "Show all", drawn all the same, so the switches and
  // the count beside the title hold. A fixed five keeps the card from growing
  // when a pool passes a local one (it showed six then, 17.12.2026).
  const locals = rows.filter((p) => localPool(p.host)).length;
  const shown = new Set(rows.filter((p) => !localPool(p.host)).slice(0, Math.max(0, POOL_ROWS_LIMIT - locals)));
  const more = (p) => !localPool(p.host) && !shown.has(p);
  const hiddenRows = rows.filter(more).length;
  document.getElementById('pool-table').closest('.table-wrap').classList.toggle('pools-all', showAllPools);
  const toggle = document.getElementById('pool-table-toggle');
  toggle.hidden = !hiddenRows;
  toggle.textContent = showAllPools ? `Show top ${POOL_ROWS_LIMIT} only` : `Show all ${rows.length}`;
  putHtml(tbody, rows.map((p) => {
    const r = part.get(p.id);
    // On trial: its test blocks, in a column of their own (Blocks); a local
    // pool races through the whole run: all its blocks so far, and the one
    // everything is measured against is 0 ms "vs yours" (29.11.2026).
    const trial = r && r.status === 'probe';
    return `
    <tr data-key="pool:${p.id}"${run ? '' : ' tabindex="0"'} class="${run ? '' : 'can-act'}${p.enabled ? '' : ' pool-off'}${more(p) ? ' pool-more' : ''}">
      <td><b${localPool(p.host) ? ' class="local-pool"' : ''}>${escapeHtml(p.label)}</b>${localPool(p.host) ? ' <span class="off-tag local-tag">local</span>' : ''}${PATH_TAGS[p.path] || ''}${p.emptyFirst ? EMPTY_TAG : ''}${p.wonLastRace ? ' <span class="trophy" title="Won the most recent race">🏆</span>' : ''}${p.enabled ? '' : ' <span class="off-tag">Off</span>'}${p.wonLastRace ? '' : ' <span class="trophy held" aria-hidden="true">🏆</span>'}</td>
      <td class="client">${escapeHtml(`${p.host}:${p.port}`)}</td>
      <td class="auto-col">${localPool(p.host) ? (run && run.own && run.own.id === p.id ? signedMs(0) : run && run.locals && run.locals[p.id] ? signedMs(run.locals[p.id].vsOwnMs) : NONE) : signedMs(r?.vsOwnMs)}</td>
      <td class="pool-wins"><b>${!run ? num(p.wins) : trial ? num(r.firsts ?? 0) : run.own && run.own.id === p.id ? num(run.ownFirsts ?? 0) : run.locals && run.locals[p.id] ? num(run.locals[p.id].firsts ?? 0) : NONE}</b></td>
      <td class="pool-winpct">${fmtPct(p.winPct)}</td>
      <td class="auto-blocks">${trial ? `${num(r.blocks || 0)} of ${num(run.screenBlocks)}` : run && localPool(p.host) ? (run.runBlocks == null ? NONE : num(run.runBlocks)) : NONE}</td>
      <td class="pool-last">${fmtMs(p.lastMs)}</td>
      <td>${fmtMs(p.avgMs)}</td>
      <td>${num(p.seen)}</td>
      <td>${num(p.misses)}</td>
      <td class="pool-enabled pool-act">
        <label class="switch-label"><input type="checkbox" data-action="toggle-pool" data-id="${p.id}" ${p.enabled ? 'checked' : ''} /><span class="sr-only">Enabled</span></label>
      </td>
      <td class="pool-act"><button class="secondary danger" data-action="delete-pool" data-id="${p.id}">Remove</button></td>
    </tr>
  `;
  }).join(''));
  markOpenRow();
  foldSums();
}

// The legend and the explanations fold shut again with a tap anywhere on
// them, not only on their title: on a phone the title has scrolled away by
// then, and it comes back into view.
// Only the panels': the block card's folds belong to the other script.
for (const box of document.querySelectorAll('.panel details.how')) {
  box.addEventListener('click', (e) => {
    // A control, or a row of the pool list (its label switches the pool), is
    // not a tap on the text: it does its own thing and the fold stays open.
    if (!box.open || e.target.closest('summary, a, button, input, select, textarea, label, form, .plist')) return;
    if (String(window.getSelection()).length > 0) return;
    // Its title on screen: it rolls up into it, in place. Scrolled away: shut
    // at once, and the title comes back to the top of the screen.
    const summary = box.querySelector(':scope > summary');
    if (summary.getBoundingClientRect().top >= 0) {
      foldInPlace({ anchor: summary, box, open: false, set: (open) => { box.open = open; } });
      return;
    }
    box.open = false;
    const top = box.getBoundingClientRect().top;
    if (top < 0) window.scrollBy(0, top - 8);
  });
}

// ---------------------------------------------------------------------------
// Traffic

// Grid labels are round numbers, so they get no decimals: "15 GB", not "15.00 GB".
// Steps of 1000, like the totals and every other byte count on the page.
function axisBytes(v, unit) {
  if (v === 0) return '0';
  const name = { 1: 'B', 1000: 'kB', [1000 ** 2]: 'MB', [1000 ** 3]: 'GB', [1000 ** 4]: 'TB' }[unit] || 'B';
  const n = v / unit;
  return `${Number.isInteger(n) ? n : n.toFixed(1)} ${name}`;
}

// Bars per UTC day, as in the approved design: sent as a rounded orange bar,
// received in blue in front of it, on one scale so the two compare by eye.
// The grid keeps its values, quietly; each day says its numbers on hover.
// Drawn at the size it is shown, in pixels: a fixed 1300-wide picture scaled
// down to a phone made its 11px labels 3px, and scaled-up labels then no
// longer fitted beside the axis.
// The record fills a fixed 30-day frame from the left (01.12.2026): a young
// install shows its days at the left and free room to the right, not an
// empty month before its first bar. `slots` is the frame, `days` the days
// from the first one recorded.
function trafficChartSvg(days, W, slots = days.length) {
  const H = W < 600 ? 170 : 220, top = 14, base = H - 20;
  const max = Math.max(1, ...days.map((d) => Math.max(d.sent || 0, d.recv || 0)));
  // A round step for the grid: 1, 2 or 5 times a unit.
  const unit = 1000 ** Math.max(0, Math.floor(Math.log(max) / Math.log(1000)));
  const raw = max / unit / 3;
  const pow = 10 ** Math.floor(Math.log10(raw || 1));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((m) => m >= raw) * unit;
  const top_ = Math.ceil(max / step) * step;
  const y = (v) => base - (base - top) * (v / top_);
  const left = 10 + 6.5 * Math.max(...[0, step, top_].map((v) => axisBytes(v, unit).length));
  const slot = (W - left) / Math.max(slots, days.length);
  // A date label every 5 days, or every 10 where 5 would run into each other.
  const every = slot * 5 >= LABEL_W + 11 ? 5 : 10;
  const bw = slot * 0.64;
  let g = '<defs><linearGradient id="traffic-sent" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffb04a"/><stop offset="1" stop-color="#c26a06"/></linearGradient></defs>';
  for (let v = 0; v <= top_ + 1; v += step) {
    g += `<line class="grid" x1="${left}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/>`;
    g += `<text class="axis" x="${left - 8}" y="${y(v) + 4}" text-anchor="end">${escapeHtml(axisBytes(v, unit))}</text>`;
  }
  // The newest date sits under its bar, or ends at the right edge when the
  // frame is full; the others keep clear of it.
  const lastCx = left + (days.length - 1) * slot + slot / 2;
  const lastAtEdge = lastCx + LABEL_W / 2 > W;
  const lastStart = lastAtEdge ? W - LABEL_W : lastCx - LABEL_W / 2;
  days.forEach((d, i) => {
    const x = left + i * slot + (slot - bw) / 2;
    if (d.sent != null) {
      const tip = `<title>${escapeHtml(`${utcDay(d.day, true)}: ↑ ${fmtBytes(d.sent)} · ↓ ${fmtBytes(d.recv)}`)}</title>`;
      g += `<rect class="sent" x="${x}" y="${y(d.sent)}" width="${bw}" height="${base - y(d.sent)}" rx="3">${tip}</rect>`;
      g += `<rect class="recv" x="${x}" y="${y(d.recv)}" width="${bw}" height="${base - y(d.recv)}" rx="2">${tip}</rect>`;
    }
    const last = i === days.length - 1;
    // A date stands only where it keeps clear of the newest one: counted in
    // days, "11-09" ran into "11-13" on a phone. A label is up to six
    // characters of 11px ("30 Dec"), about 38px wide.
    const cx = left + i * slot + slot / 2;
    if ((i % every === 0 && cx + LABEL_W / 2 + 6 <= lastStart) || last) {
      const edge = last && lastAtEdge;
      g += `<text class="axis" x="${edge ? W : cx}" y="${H - 4}" text-anchor="${edge ? 'end' : 'middle'}">${escapeHtml(utcDay(d.day))}</text>`;
    }
  });
  return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${g}</svg>`;
}

// The periods as far as there is data: with eight days recorded, "Last 30
// days" said the same as "Last 7 days" (21.11.2026). A period longer than
// the record is named by its start instead, and only once.
// A traffic day is a UTC day: "4 Dec" under a bar, "4 Dec 2026" in its tip.
const LABEL_W = 38;
function utcDay(day, year = false) {
  const d = new Date(`${day}T00:00:00Z`);
  const s = `${d.getUTCDate()} ${d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })}`;
  return year ? `${s} ${d.getUTCFullYear()}` : s;
}

function trafficPeriods(t) {
  const since = new Date(`${t.since}T00:00:00Z`);
  const recorded = Math.floor((Date.now() - since.getTime()) / 86400000) + 1;
  const sinceLabel = `Since ${utcDay(t.since)}`;
  if (recorded < 7) return [['Today (UTC)', t.today], [sinceLabel, t.month]];
  if (recorded < 30) return [['Today (UTC)', t.today], ['Last 7 days', t.week], [sinceLabel, t.month]];
  return [['Today (UTC)', t.today], ['Last 7 days', t.week], ['Last 30 days', t.month]];
}

// The card at the top: what this node does for the network (13.12.2026).
// Who caught up from it and the newest template come from /api/network on the
// slow round; which peers take its new blocks unasked (hb_from), their kind
// and their fee floor come with every peer list (window.peerLab.network).
const POOLS_WHY = 'The sooner other pools have your block, the sooner they mine on top of it, and the less likely a rival block takes its place.';
const HB_FROM_WHY = 'They picked your node as a high-bandwidth peer: a block your node gets or finds goes to them before Core has finished checking it.';
let netInfo = null;
let netPeers = null;
async function refreshNetwork() {
  netInfo = await api('/api/network');
  drawNetwork();
}
// About 7,100, not 7,129: the template changes by the second.
const roughly = (n) => num(n >= 1000 ? Math.round(n / 100) * 100 : n >= 100 ? Math.round(n / 10) * 10 : n);
// The fee floor most of the peers above the node's own share, and how many
// of the template's transactions they would not have: those under it.
const FLOOR_MAX = 1000;
function floorLine(hb, t) {
  if (!t || t.minfee == null || !t.tx) return '';
  const byFloor = new Map();
  for (const p of hb) {
    // A node still syncing asks for no transactions at all with a floor of
    // millions of sat/vB (Core's MAX_MONEY feefilter): not a fee floor.
    if (p.min_fee == null || !(p.min_fee > t.minfee + 1e-9) || p.min_fee > FLOOR_MAX) continue;
    byFloor.set(p.min_fee, (byFloor.get(p.min_fee) || 0) + 1);
  }
  const [floor, peers] = [...byFloor].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0] || [];
  if (!peers) return '';
  // What the template carries at that rate; a rate between two steps takes
  // the lower one, which can only count fewer missing.
  const at = t.rates.filter(([rate]) => rate <= floor + 1e-9).pop();
  const missing = at ? t.tx - at[1] : 0;
  const who = hb.length === 1 ? 'That peer takes' : `${hl(num(peers))} of them ${peers === 1 ? 'takes' : 'take'}`;
  const one = peers === 1;
  const head = `${who} no transactions under ${hl(`${satVb(floor)} sat/vB`)}`;
  // A block that takes the cheap ones along leaves none in the template for a
  // while: the line stays and says so, instead of going and coming with the
  // mempool and moving the page under it (Safari 26 has no scroll anchoring).
  // On a phone the short form wraps to one line less: under the shown text
  // lies the long one, unseen, with a wide count, so the line keeps the height
  // of the longer form at every width and for every count up to 9,999.
  const fetchAbout = (n) => `${head}: if you find a block, ${one ? 'it' : 'they'} would have to fetch about ${hl(roughly(n))} transactions from you before ${one ? 'it' : 'they'} can pass it on.`;
  const shown = missing <= 0
    ? `${head}: if you find a block now, ${one ? 'it probably already has' : 'they probably already have'} all its transactions.`
    : fetchAbout(missing);
  return `<span>${shown}</span><span class="net-room" aria-hidden="true">${fetchAbout(9900)}</span>`;
}
function drawNetwork() {
  const card = document.getElementById('netCard');
  const h = netInfo && netInfo.helped;
  const helped = h && h.since && h.nodes
    // Times, not nodes: one that comes back to finish its sync counts again (22.12.2026).
    ? `${h.nodes === 1 ? 'Helped a node catch up with the blockchain' : `Helped nodes catch up with the blockchain ${hl(num(h.nodes))} times`} · ${hl(escapeHtml(fmtBytes(h.bytes)))} since ${escapeHtml(utcDay(h.since, true)).replace(/ /g, '\u00a0')}.`
    : '';
  // Not pool nodes: 9 of 10 had picked this node (13.12.2026), against one in
  // four of the plain Core nodes, and three connections each from one pool -
  // their software asks it of every peer, so it says nothing about who was
  // first. A pool's block relay known by its address (M45Core, pools.go)
  // has no "Pool node" kind but a pool, and counts with them.
  const ofPool = (p) => p.kind === 'Pool node' || !!p.pool;
  const hb = (netPeers || []).filter((p) => p.hb_from && !ofPool(p));
  const hbHtml = hb.length
    ? `Among the first to bring new blocks to <span class="net-hb" tabindex="0" title="${escapeHtml(HB_FROM_WHY)}">${hl(num(hb.length))} ${hb.length === 1 ? 'peer' : 'peers'}</span>.`
    : '';
  const floor = hb.length ? floorLine(hb, netInfo && netInfo.template) : '';
  // They take a block found here at once, whyever they picked this node.
  const pools = (netPeers || []).filter((p) => p.hb_from && ofPool(p)).length;
  const poolsHtml = pools
    ? `If you find a block, your node pushes it unasked to <span class="net-hb" tabindex="0" title="${escapeHtml(POOLS_WHY)}">${hl(num(pools))} ${pools === 1 ? 'node of a mining pool' : 'nodes of mining pools'}</span>.`
    : '';
  // Written only when it changed: the peer list comes every ten seconds.
  const put = (id, text, html) => {
    const el = document.getElementById(id);
    if (el.dataset.was !== (html || text)) {
      el.dataset.was = html || text;
      if (html) putHtml(el, html); else el.textContent = text;
    }
    el.hidden = !(html || text);
  };
  put('netHelped', '', helped);
  put('netHb', '', hbHtml);
  put('netFloor', '', floor);
  put('netPools', '', poolsHtml);
  card.hidden = !(helped || hbHtml || poolsHtml);
}
// A tap shows the why on a phone, where there is no hover.
document.getElementById('netCard').addEventListener('click', (e) => {
  const tip = e.target.closest('.net-hb');
  if (tip) showToast(tip.title, 'info');
});

async function refreshTraffic() {
  const t = await api('/api/traffic');
  // The arrows carry the colours of the bars, so they are the legend too.
  const arrows = (v) => `<span class="up">↑ ${escapeHtml(fmtBytes(v.sent))}</span><span class="down">↓ ${escapeHtml(fmtBytes(v.recv))}</span>`;
  document.getElementById('traffic-sum').textContent = t.since ? `today ↑ ${fmtBytes(t.today.sent)} ↓ ${fmtBytes(t.today.recv)}` : '';
  putHtml(document.getElementById('traffic-totals'), t.since
    ? trafficPeriods(t)
      .map(([l, v]) => `<div class="t"><div class="l">${l}</div><div class="v">${arrows(v)}</div></div>`)
      .join('')
    : '<p class="hint">Nothing recorded yet - the first numbers appear within an hour of the app starting.</p>');
  // From the first day recorded on, in a frame as long as the server's days.
  lastTrafficDays = t.since ? { days: t.days.filter((d) => d.day >= t.since), slots: t.days.length } : null;
  drawTrafficChart();
}

let lastTrafficDays = null;
function drawTrafficChart() {
  const el = document.getElementById('traffic-chart');
  if (!el) return;
  trafficWidth = el.clientWidth; // folded it is 0, so opening draws it again
  putHtml(el, lastTrafficDays && lastTrafficDays.days.length && el.clientWidth
    ? trafficChartSvg(lastTrafficDays.days, el.clientWidth, lastTrafficDays.slots) : '');
}
let trafficWidth = 0;
window.addEventListener('resize', () => {
  const el = document.getElementById('traffic-chart');
  if (!el || el.clientWidth === trafficWidth) return;
  trafficWidth = el.clientWidth;
  drawTrafficChart();
});

async function refreshAll() {
  // Block updates are not in here: they arrive on their own via the
  // /api/events stream, not by polling. Slot Fill is not in here either - it
  // only ever changes on its own ten-minute tick, so it has its own, much
  // slower schedule (see startRefreshLoop).
  const results = await Promise.allSettled([
    refreshStatus(), refreshPools({ strict: true }), refreshHealth(),
    Date.now() - rankingAtMs >= RANKING_MAX_AGE_MS ? refreshPeers() : null,
  ]);
  // A failed refresh used to be completely invisible: allSettled swallowed
  // the rejection, nothing was logged, and the tables simply kept showing
  // whatever they had - hours-old numbers presented exactly like fresh ones.
  const failed = results.filter((r) => r.status === 'rejected');
  foldSums();
  reportRefreshHealth(failed.map((r) => r.reason));
}


// Two consecutive failed rounds before saying anything: a single miss during
// a container restart or a brief RPC hiccup is normal and self-corrects on
// the next pass, and a banner that cries wolf gets ignored when it matters.
let consecutiveFailedRefreshes = 0;
function reportRefreshHealth(errors) {
  const banner = document.getElementById('refresh-banner');
  if (!banner) return;
  if (errors.length === 0) {
    consecutiveFailedRefreshes = 0;
    banner.hidden = true;
    return;
  }
  consecutiveFailedRefreshes += 1;
  console.warn('dashboard refresh failed', errors);
  if (consecutiveFailedRefreshes < 2) return;
  banner.hidden = false;
  banner.textContent = `The dashboard has not been able to refresh for ${consecutiveFailedRefreshes} rounds (${errors[0].message}). The numbers below are stale.`;
}

// A phone shows no title: a tap on the IPC/ZMQ tag says it, and opens no row
// (captured before the row's own tap, 21.12.2026).
document.getElementById('pool-table').addEventListener('click', (e) => {
  const t = e.target.closest('.off-tag[data-why]');
  if (!t) return;
  e.preventDefault();
  e.stopPropagation();
  showToast(t.dataset.why, 'info');
}, true);

document.getElementById('pool-table-toggle').addEventListener('click', (e) => {
  const opening = !showAllPools;
  const button = e.currentTarget; // gone from the event once set runs later
  const wrap = document.getElementById('pool-table').closest('.table-wrap');
  foldInPlace({ anchor: opening ? wrap : button, box: wrap, open: opening, set: (all) => {
    showAllPools = all;
    wrap.classList.toggle('pools-all', all);
    button.textContent = all ? `Show top ${POOL_ROWS_LIMIT} only` : `Show all ${document.querySelectorAll('#pool-table tbody tr[data-key]').length}`;
  } });
});

// A client-side slice of the log already in hand, as for the live peers.
document.getElementById('rotation-log-toggle').addEventListener('click', (e) => {
  const opening = !showAllLog;
  const wrap = document.getElementById('rotation-log-table').closest('.table-wrap');
  foldInPlace({ anchor: opening ? wrap : e.currentTarget, box: wrap, open: opening, set: (all) => {
    showAllLog = all;
    if (lastRotationLog) renderRotationLog(lastRotationLog);
  } });
});

// A tap anywhere on a card folds it or opens it, not only on its title, the
// same on every card (12.11.2026). What does something of its own keeps it:
// buttons, links, fields, the peer rows, a fold inside the card, the map and
// the filters in its head.
// Selecting text folds nothing, and neither does a tap on something a redraw
// has just taken off the page.
// A table's head too: its headers were sort buttons, and as plain text a tap
// on one folded the card away (21.12.2026).
const OWN_TAP = 'a, button, input, select, textarea, label, summary, details, .fold-title, [role="button"], thead, tbody, svg, .map-wrap, .unplaced, .head-extra';
// A card's title folds it, through a real button inside the heading: the
// heading stays a heading to a screen reader, and the button is reached with
// Tab and pressed with Enter or Space like any other. Returns the button, for
// its aria-expanded.
function foldTitle(title) {
  title.classList.add('fold-title');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'fold-btn';
  // A .head-extra (the map's filters) stays beside the button, not in it:
  // its own × buttons cannot sit inside another button.
  btn.append(...[...title.childNodes].filter((n) => !(n.classList && n.classList.contains('head-extra'))));
  title.prepend(btn);
  return btn;
}

function foldsOnTap(card, flip) {
  card.addEventListener('click', (e) => {
    if (!card.contains(e.target)) return;
    const own = e.target.closest(OWN_TAP);
    if (own && own !== card) return;
    if (String(window.getSelection()).length > 0) return;
    flip(e);
  });
}

// A card that folds to its title, on a tap anywhere on it or with its title's
// button, for every card of both scripts. `folded` is the set of folded ids,
// written back with `save`. `onShow` runs before each draw of the state,
// `onOpened` when an opening fold has rolled out, `onOpening` as it starts.
function foldable({ card, title, id, folded, save, onShow, onOpened, onOpening }) {
  const btn = foldTitle(title);
  const show = () => {
    if (onShow) onShow();
    card.classList.toggle('folded', folded.has(id));
    btn.setAttribute('aria-expanded', String(!folded.has(id)));
  };
  const flip = (e) => {
    if (e.target.closest('a, input, button:not(.fold-btn), .head-extra')) return;
    // What is on screen: a card opened for a peer link is open, whatever the
    // stored state says.
    const opening = card.classList.contains('folded');
    foldInPlace({ anchor: title, box: card, open: opening, set: (open) => {
      if (open) folded.delete(id); else folded.add(id);
      show();
      if (open && onOpened) onOpened();
    } });
    // Kept as the reader left it, not as it is half way: closing rolls up
    // from open and is folded only at the end.
    if (opening) folded.delete(id); else folded.add(id);
    save();
    if (opening && onOpening) onOpening();
  };
  title.addEventListener('click', flip);
  foldsOnTap(card, flip);
  show();
}

// Every card folds to its title on a tap and stays so on this device: open
// unless the reader closed it (28.10.2026). Storage keeps its own <details>.
const FOLD_KEY = 'peerlab.panelsFolded';
const folded = (() => { try { return new Set(JSON.parse(localStorage.getItem(FOLD_KEY) || '[]')); } catch { return new Set(); } })();
// The first time, every card is folded (09.12.2026): the page opens as a list
// of titles, each with its short line. Once, on every device, then as left.
const firstFold = (() => { try { return localStorage.getItem('peerlab.panelsAllFolded') == null; } catch { return false; } })();
for (const card of document.querySelectorAll('main > section.panel')) {
  const title = card.querySelector(':scope > h2');
  if (!title) continue;
  const id = card.id || title.firstChild.textContent.trim();
  if (firstFold) folded.add(id);
  foldable({
    card, title, id, folded,
    save: () => { try { localStorage.setItem(FOLD_KEY, JSON.stringify([...folded])); } catch { /* private window */ } },
    onShow: foldSums,
    // The traffic chart measures its width.
    onOpening: () => window.dispatchEvent(new Event('resize')),
    // So do the final's address boxes, once the card is open.
    onOpened: alignFinalAddrs,
  });
}
if (firstFold) {
  try {
    localStorage.setItem(FOLD_KEY, JSON.stringify([...folded]));
    localStorage.setItem('peerlab.panelsAllFolded', '1');
  } catch { /* private window */ }
}
{
  const storage = document.getElementById('storage-card');
  foldsOnTap(storage, () => foldInPlace({ anchor: storage.querySelector(':scope > summary'), box: storage,
    open: !storage.open, set: (open) => { storage.open = open; } }));
}

// A folded card still says the one thing worth knowing about it, beside its
// title: the switches and how many pools race. Traffic writes its own.
function foldSums() {
  const rot = document.getElementById('rotation-toggle');
  // Folded, the card says what Slot Fill is doing in a few words.
  // Off, the folded line also says what switching it on is for (14.12.2026).
  document.getElementById('rotation-sum').textContent = !rot.checked ? 'off \u00b7 fills free manual slots'
    : lastSlotStatus && lastSlotStatus.enabled ? slotStatusText(lastSlotStatus.status, Date.now()).short : 'on';
  const pools = document.querySelectorAll('#pool-table input[data-action="toggle-pool"]:checked').length;
  // During a pools test, its progress instead (04.12.2026).
  const a = autoStatus;
  const test = !a || a.state !== 'running' ? null
    : a.final ? `testing · final · block ${a.final.blocks} of ${a.final.of}`
      : `testing · ${a.tested} of ${a.total} done`;
  document.getElementById('stratum-sum').textContent = !document.getElementById('stratum-toggle').checked ? 'off \u00b7 pool race \u00b7 no miner or pool needed'
    : test || `on · ${pools} ${pools === 1 ? 'pool' : 'pools'}${a && a.state === 'done' ? ' · test done' : ''}`;
}

// Add and Test share the same input and the same result line, and both take
// seconds (a version probe against each candidate port, with a 3s timeout
// each), so both disable the form while they run - otherwise a second click
// starts a second probe against the same address and the two results
// overwrite each other in whichever order they happen to finish.
function manualAddBusy(busy, message) {
  const resultEl = document.getElementById('manual-add-result');
  document.getElementById('manual-test-button').disabled = busy;
  document.querySelector('#manual-add-form button[type=submit]').disabled = busy;
  resultEl.className = busy ? 'hint' : resultEl.className;
  if (message != null) resultEl.textContent = message;
}

function manualAddResult(text, kind) {
  const resultEl = document.getElementById('manual-add-result');
  resultEl.textContent = text;
  resultEl.className = kind === 'error' ? 'hint result-error' : 'hint result-ok';
}

// A tap on a region: the whole set goes to the node, which keeps it.
document.getElementById('slot-book-regions').addEventListener('click', async (e) => {
  const btn = e.target.closest('button.region-pick');
  if (!btn || btn.disabled || !lastSlotStatus) return;
  const r = btn.dataset.region;
  if (picksSending) return;
  const now = new Set(lastSlotStatus.picked || []);
  if (r === 'AUTO') {
    if (!now.size) return; // already the usual pick
    now.clear();
  } else if (now.has(r)) now.delete(r); else now.add(r);
  picksSending = true;
  picksEpoch += 1;
  renderSlotBook();
  try {
    const result = await api('/api/rotation/regions', { method: 'POST', body: JSON.stringify({ regions: [...now] }) });
    lastSlotStatus.picked = result.picked;
  } catch (err) {
    showToast(`Could not change the regions: ${err.message}`, 'error');
  } finally {
    picksSending = false;
    picksEpoch += 1;
  }
  renderSlotBook();
});

document.getElementById('manual-test-button').addEventListener('click', async () => {
  const input = document.getElementById('manual-add-input');
  if (!input.value.trim()) return;
  manualAddBusy(true, 'testing…');
  try {
    const result = await api('/api/peers/probe', { method: 'POST', body: JSON.stringify({ host: input.value }) });
    // Naming the port is the useful half of the answer for an inbound peer:
    // it is the port that peer's node actually listens on, which is never the
    // one its inbound connection to us came from.
    // Reached through Tor or I2P: not tested, and the answer says why.
    if (result.untested) manualAddResult(result.message, 'ok');
    else manualAddResult(`reachable - a node answered at ${result.address}. Nothing was added.`, 'ok');
  } catch (err) {
    // Refused before any test (a Tor name, a proxied network): "not reachable" would claim something nobody checked.
    const untested = /cannot be tested|doesn't use|can't tell|your own node/.test(err.message);
    // A typo is said as one, not as "not reachable" (21.11.2026).
    const invalid = /not a valid|is not a name that exists|not a valid port/.test(err.message);
    manualAddResult(invalid ? err.message : `${untested ? 'not tested' : 'not reachable'} - ${err.message}`, 'error');
  } finally {
    manualAddBusy(false);
  }
});

document.getElementById('manual-add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('manual-add-input');
  manualAddBusy(true, 'connecting…');
  try {
    const result = await api('/api/peers/manual-add', { method: 'POST', body: JSON.stringify({ host: input.value }) });
    justGone.delete(result.address);
    const said = result.note || `added ${result.address}`;
    manualAddResult(result.warning ? `${said} - ${result.warning}` : said, 'ok');
    input.value = '';
    refreshPeers().catch(() => {});
    refreshRotation();
  } catch (err) {
    manualAddResult(err.message, 'error');
  } finally {
    manualAddBusy(false);
  }
});

document.getElementById('pool-add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const label = document.getElementById('pool-label');
  const host = document.getElementById('pool-host');
  const port = document.getElementById('pool-port');
  const resultEl = document.getElementById('pool-add-result');
  // One request at a time: a double click added the pool, then failed on it.
  const submit = e.target.querySelector('button[type="submit"]');
  if (submit.disabled) return;
  submit.disabled = true;
  clearTimeout(poolResultTimer);
  try {
    await api('/api/pools', {
      method: 'POST',
      body: JSON.stringify({ label: label.value, host: host.value, port: Number(port.value) }),
    });
    resultEl.textContent = 'added';
    label.value = ''; host.value = ''; port.value = '';
    // The "✓ found" mark follows at once, not after the five-minute wait.
    localPoolsAtMs = 0;
    refreshPools();
    poolResultTimer = setTimeout(() => { resultEl.textContent = ''; }, 5000);
  } catch (err) {
    resultEl.textContent = err.message;
  } finally {
    submit.disabled = false;
  }
});
let poolResultTimer = null;

// Each action only refreshes the table(s) it can actually affect, rather
// than re-fetching /api/status, /api/peers/ranking, /api/pools and
// /api/blocks/latest on every single click - those already refresh on
// their own schedule (REFRESH_MS above) or arrive on the event stream.
const PEER_ACTIONS = new Set(['add-manual', 'untrust', 'disconnect', 'keep']);
const POOL_ACTIONS = new Set(['delete-pool']);

// A successful "Add as Manual" used to give ZERO on-screen feedback: the
// peer just silently moved out of the Outbound table into the Manual Peers
// panel on the next refresh. If you weren't looking at that panel, it
// looked exactly like the button did nothing at all - even though it
// worked. This toast makes every row action (pending -> success/error)
// explicit and visible, wherever on the page you're looking.
let toastTimer = null;
function showToast(message, kind) {
  const el = document.getElementById('action-toast');
  clearTimeout(toastTimer);
  el.textContent = message;
  el.className = `action-toast ${kind}`;
  el.hidden = false;
  if (kind !== 'pending') {
    toastTimer = setTimeout(() => { el.hidden = true; }, kind === 'error' ? 9000 : 5000);
  }
}

// On a phone there is no hover, so a tooltip never showed: some sixty
// explanations (tags, column heads, the trophy) were out of reach there
// (review 14.12.2026). A tap on one shows it as a toast, as the net card's
// and the pool list's tags already did. Only a small mark or a column head:
// a tap on a row cell still opens the row, and a button, a link or a switch
// does what it does. A tag inside a row shows its word and leaves the row.
// The marks by name, not any element with a title: the peer list gives a
// cut-off address or place its title on mouseover, which a touch browser
// sends just before the tap - matched by tag, a tap on a peer's address
// showed a toast and no longer opened the peer (review 14.12.2026). Not the
// number on a peer's card ("35 of 70") either; its label "First/Blocks" says it.
const TAP_TIP = ['.hb', '.star', '.kind', '.kind-first', '.syncing', '.net', '.miss', '.off-tag', '.trophy', '.net-hb', '.pc-sub', 'th']
  .map((s) => `${s}[title]:not(.fit)`).join(', ');
const TAP_ACTS = 'button, a, input, select, textarea, label, summary, [data-action]';
if (window.matchMedia && window.matchMedia('(hover: none)').matches) {
  document.addEventListener('click', (e) => {
    const tip = e.target.closest && e.target.closest(TAP_TIP);
    if (!tip || !tip.title || tip.dataset.why || tip.closest(TAP_ACTS) || e.target.closest(TAP_ACTS)) return;
    e.preventDefault();
    e.stopPropagation();
    showToast(tip.title, 'info');
  }, true);
}

// Quick-fill for the solo pools available in the Umbrel app store. The list,
// with the container name and internal stratum port of each and why those
// differ from what a miner on the LAN uses, lives in src/lib/local-pools.js;
// /api/pools/local hands it over together with which of them are installed.
// A pool app found on this Umbrel and not yet added stands out in the same
// row ("✓ found") and is added with one tap; the others fill the form.
// A separate "Found on this Umbrel" note above the row was overlooked.
let localPoolTemplates = {};

async function refreshLocalPools() {
  let list;
  localPoolsAtMs = Date.now();
  try { list = await api('/api/pools/local'); } catch { localPoolsAtMs = 0; return; }
  localPoolTemplates = Object.fromEntries(list.map((p) => [p.key, p]));
  localPoolsAny = list.some((p) => p.installed);
  localPoolsEmpty = localPoolsAny ? 0 : localPoolsEmpty + 1;
  // Named in the folded line too: the buttons that say so are inside the fold.
  localPoolsFound = list.filter((p) => p.installed && !p.added).map((p) => p.label);
  // A pool app just found opens the fold, so its orange button is seen.
  if (localPoolsFound.some((l) => !localPoolsSeen.has(l))) document.getElementById('pool-own').open = true;
  localPoolsSeen = new Set(localPoolsFound);
  renderPoolPick();
  document.querySelectorAll('#pool-templates button[data-template]').forEach((btn) => {
    const t = localPoolTemplates[btn.dataset.template];
    const found = Boolean(t && t.installed && !t.added);
    btn.classList.toggle('secondary', !found);
    btn.dataset.action = found ? 'add-found-pool' : 'fill-pool-template';
    btn.textContent = found ? `${t.label} ✓ found` : (t ? t.label : btn.textContent);
    if (found) btn.title = `Found on this Umbrel - tap to add ${t.label} to Stratum Race`;
    else btn.removeAttribute('title');
  });
}

document.body.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const { action, address, id, template } = btn.dataset;

  if (action === 'pool-country') {
    setPoolCountry(btn.dataset.cc);
    return;
  }
  if (action === 'pool-kind') {
    setPoolKind(btn.dataset.kind);
    return;
  }

  if (action === 'add-found-pool') {
    const p = localPoolTemplates[template];
    if (!p) return;
    btn.disabled = true;
    try {
      await api('/api/pools', { method: 'POST', body: JSON.stringify({ label: p.label, host: p.host, port: p.port }) });
      showToast(`Added ${p.label} to Stratum Race.`, 'success');
      // As the form says it: DATUM sends no work until it has an address.
      document.getElementById('pool-add-result').textContent = template === 'datum'
        ? 'DATUM sends work only once a Bitcoin address is set in its Config tab.' : '';
    } catch (err) {
      showToast(`Could not add ${p.label}: ${err.message}`, 'error');
    }
    btn.disabled = false;
    // The list is cached for five minutes on the server, but "added" is
    // worked out fresh from the pools on every call.
    await refreshLocalPools();
    refreshPools();
    return;
  }
  if (action === 'fill-pool-template') {
    if (!localPoolTemplates[template]) await refreshLocalPools();
    const t = localPoolTemplates[template];
    if (!t) return;
    document.getElementById('pool-label').value = t.label;
    document.getElementById('pool-host').value = t.host;
    document.getElementById('pool-port').value = t.port;
    // DATUM hands out no work until it has a payout address (Umbrel's own
    // setup notes for the app), the other four run as installed (theirs):
    // said here, or DATUM's misses look like a fault.
    document.getElementById('pool-add-result').textContent = template === 'datum'
      ? 'The other pool apps work straight away. DATUM sends work only once a Bitcoin address is set in its Config tab.' : '';
    document.getElementById('pool-add-form').querySelector('button[type="submit"]').focus();
    return;
  }
  const isPeerOrPoolAction = PEER_ACTIONS.has(action) || POOL_ACTIONS.has(action);
  const peerAction = PEER_ACTIONS.has(action) && address;
  if (peerAction) {
    if (pendingPeers.has(address)) return;
    pendingPeers.add(address);
  }
  const originalLabel = btn.textContent;
  const actionAt = Date.now();
  if (isPeerOrPoolAction) {
    btn.disabled = true;
    // The lock is an icon, not a label - replacing its text with an ellipsis
    // would leave an empty-looking cell for the moment the request takes.
    if (action !== 'keep') btn.textContent = '…';
    // Hold off the periodic re-render for the duration. Without this a poll
    // landing mid-action replaced this very button with a fresh, enabled one
    // - so the action could be fired a second time, and the reset in the
    // finally block below wrote to an element no longer in the document.
    actionsInFlight += 1;
  }

  // Probing a host on 8333 then 9333 can take up to ~6s (3s timeout per
  // port) - show what's actually happening instead of leaving the UI
  // looking frozen/unresponsive during that wait.
  if (action === 'add-manual') {
    showToast(`Adding ${address} as manual peer…`, 'pending');
  }
  if (action === 'untrust') showToast(`Removing ${address}…`, 'pending');
  if (action === 'disconnect') showToast(`Disconnecting ${address}…`, 'pending');
  if (action === 'delete-pool') showToast('Removing pool…', 'pending');

  try {
    if (action === 'add-manual') {
      const result = await api('/api/peers/add-manual', { method: 'POST', body: JSON.stringify({ address }) });
      // Added back within the wait after a removal: it belongs in the tables again.
      justGone.delete(address);
      justGone.delete(result.address);
      leaving.delete(address);
      leaving.delete(result.address);
      showToast(
        result.note
          ? `${result.note}${result.warning ? ` ${result.warning}` : ''}`
          : result.warning
            ? `Added and locked as manual peer: ${result.address} - ${result.warning}`
            : `Added and locked as manual peer: ${result.address}. It now shows in the Manual Peers panel below.`,
        'success',
      );
    }
    if (action === 'untrust') {
      await api('/api/peers/untrust', { method: 'POST', body: JSON.stringify({ address }) });
      justGone.set(address, Date.now());
      markLeaving(address, 'Removed', rowTop(address), actionAt);
      recheckGone();
      showToast(`Removed ${address} as manual peer and disconnected it.`, 'success');
    }
    if (action === 'disconnect') {
      await api('/api/peers/disconnect', { method: 'POST', body: JSON.stringify({ address }) });
      // A manual peer stays manual and Core dials it again, so only a non-manual one leaves the tables.
      const was = (lastPeerRanking || []).find((p) => p.address === address);
      if (!was || !was.trusted) { justGone.set(address, Date.now()); markLeaving(address, 'Disconnected', rowTop(address), actionAt); }
      recheckGone();
      showToast(`Disconnected ${address}.`, 'success');
    }
    if (action === 'keep') {
      const kept = btn.dataset.kept !== '1';
      await api('/api/peers/keep', { method: 'POST', body: JSON.stringify({ address, kept }) });
      showToast(
        kept
          ? `${address} is locked: once it has connected, it keeps its slot, even offline.`
          : `${address} is unlocked: it gives up its slot if it stays offline.`,
        'success',
      );
    }
    if (action === 'delete-pool') {
      await api(`/api/pools/${id}`, { method: 'DELETE' });
      showToast('Pool removed - its numbers are kept.', 'success');
      // A removed pool app is marked "✓ found" again at once.
      localPoolsAtMs = 0;
    }

    // The Slot Fill log notes a hand-made change at once; without this it would
    // wait for the slow two-minute round.
    if (PEER_ACTIONS.has(action)) {
      refreshPeers().catch(() => {});
      refreshRotation();
      window.dispatchEvent(new Event('peerlab:acted'));
    }
    if (POOL_ACTIONS.has(action)) refreshPools();
  } catch (err) {
    showToast(
      action === 'add-manual' ? `Could not add ${address} as manual: ${err.message}` : err.message,
      'error',
    );
  } finally {
    if (peerAction) pendingPeers.delete(address);
    if (isPeerOrPoolAction) {
      actionsInFlight -= 1;
      if (btn.isConnected) {
        btn.disabled = false;
        // Only what was replaced: the lock's two spans would come back as plain text.
        if (action !== 'keep') btn.textContent = originalLabel;
      }
      flushDeferredRenders();
    }
  }
});

// Every letter narrows the list at once; Escape empties the search.
document.getElementById('pool-pick-search')?.addEventListener('input', (e) => {
  poolQuery = e.target.value;
  renderPoolPick();
});
document.getElementById('pool-pick-search')?.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && e.target.value) {
    e.preventDefault();
    e.target.value = '';
    poolQuery = '';
    renderPoolPick();
  }
});

document.body.addEventListener('change', async (e) => {
  if (e.target.id === 'pool-pick-select') {
    setPoolCountry(e.target.value);
    return;
  }
  const pick = e.target.closest('input[data-action="pick-pool"]');
  if (pick) {
    const enabled = pick.checked;
    // Full: the switch stays tappable, so a tap says why rather than doing
    // nothing (a disabled one gave no word on a phone, 26.11.2026).
    if (enabled && pick.classList.contains('full')) {
      pick.checked = false;
      showToast(`At most ${poolPick.max} pools race at once - switch one off first.`, 'error');
      return;
    }
    poolPickBusy += 1;
    actionsInFlight += 1;
    try {
      await api('/api/pools/catalog', { method: 'POST', body: JSON.stringify({ host: pick.dataset.host, port: Number(pick.dataset.port), enabled }) });
      showToast(enabled ? 'Pool added to the race.' : 'Pool removed from the race.', 'success');
      const row = pick.closest('label');
      if (row) row.classList.toggle('on', enabled);
    } catch (err) {
      if (pick.isConnected) pick.checked = !enabled;
      showToast(`Could not change the pool: ${err.message}`, 'error');
    } finally {
      poolPickBusy -= 1;
      actionsInFlight -= 1;
      refreshPools();
      flushDeferredRenders();
    }
    return;
  }
  const chk = e.target.closest('input[data-action="toggle-pool"]');
  if (chk) {
    const enabled = chk.checked;
    actionsInFlight += 1;
    try {
      await api(`/api/pools/${chk.dataset.id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) });
      deferredRenders.delete('pools'); // drawn from before the tap
      showToast(enabled ? 'Pool enabled.' : 'Pool disabled.', 'success');
      refreshPools();
    } catch (err) {
      // Was an alert(), the one blocking dialog in the whole app - it also
      // froze the refresh loop until someone clicked it away.
      if (chk.isConnected) chk.checked = !enabled;
      showToast(`Could not change the pool: ${err.message}`, 'error');
    } finally {
      actionsInFlight -= 1;
      flushDeferredRenders();
    }
    return;
  }

  if (e.target.id === 'stratum-toggle' || e.target.id === 'rotation-toggle' || e.target.dataset.action === 'toggle-pool') foldSums();
  // Each switch takes no second click while its answer is out: two POSTs
  // finishing in the wrong order left the box and the server apart.
  if (e.target.id === 'stratum-toggle') {
    if (!e.target.checked && autoStatus?.state === 'running') {
      e.target.checked = true;
      askStop(true);
      return;
    }
    await setRace(e.target);
    return;
  }

  if (e.target.id === 'rotation-toggle') {
    rotationToggleEpoch += 1;
    const box = e.target;
    const enabled = box.checked;
    box.disabled = true;
    try {
      // The server answers with the state it actually stored - use that
      // rather than assuming the click won.
      const result = await api('/api/rotation/toggle', { method: 'POST', body: JSON.stringify({ enabled }) });
      rotationToggleEpoch += 1;
      if (e.target.isConnected) e.target.checked = Boolean(result.enabled);
      showToast(result.enabled ? 'Slot Fill turned on.' : 'Slot Fill turned off.', 'success');
      refreshRotation();
      if (result.enabled) watchFirstCheck();
    } catch (err) {
      rotationToggleEpoch += 1;
      if (e.target.isConnected) e.target.checked = !enabled;
      showToast(`Could not change Slot Fill: ${err.message}`, 'error');
      // An answer asked before the click was thrown away: ask again.
      refreshRotation().catch(() => {});
    } finally {
      box.disabled = false;
    }
    return;
  }

});

document.getElementById('stratum-range').addEventListener('click', (e) => {
  const pick = e.target.closest('button[data-range]');
  if (!pick || pick.classList.contains('on')) return;
  for (const b of pick.parentElement.children) {
    b.classList.toggle('on', b === pick);
    b.setAttribute('aria-pressed', String(b === pick));
  }
  refreshPools();
});

// Background services (peer-profiler, relay-profiler, stratum-race) have no
// HTTP port of their own, so a crashed or wedged one used to be invisible
// here - the tables simply stopped changing. Each writes a heartbeat, and
// this surfaces a stale one where it will actually be seen.
async function refreshHealth() {
  const banner = document.getElementById('service-banner');
  if (!banner) return;
  let report;
  try {
    report = await api('/api/health');
  } catch (err) {
    // Can't reach our own API - the refresh banner covers that case, and
    // hiding this one avoids two banners saying the same thing.
    banner.hidden = true;
    throw err;
  }
  const down = Object.entries(report.services || {})
    .filter(([, v]) => !v.ok)
    .map(([name]) => name);
  if (down.length > 0) {
    banner.hidden = false;
    banner.textContent = down.length === 1
      ? `The ${down[0]} service is not reporting in. Check its container logs - data it collects is not being recorded right now.`
      : `${down.length} background services are not reporting in (${down.join(', ')}). Check the app's container logs.`;
    return;
  }

  // Every service alive and still nothing arriving. Reported before
  // attribution, because a stalled subscription means no new blocks at all -
  // the attribution check is then frozen on old data and would say nothing.
  const zmq = report.zmq;
  if (zmq && zmq.ok === false) {
    const hours = Math.floor(zmq.quietMs / 3600000);
    banner.hidden = false;
    banner.textContent = zmq.everReceived
      ? `No block has arrived from Bitcoin Core for ${hours} hours. The connection reports itself as fine, `
        + 'which it always does - check that Bitcoin Node is running and still publishing over ZMQ.'
      : 'No block has ever arrived from Bitcoin Core. Nothing is being measured - check that Bitcoin Node '
        + 'is running and that its ZMQ block notifications are switched on.';
    return;
  }

  // The clocks, read straight off Core's Date header rather than inferred from
  // the damage. Ahead of the attribution warning because it is the cause of it,
  // it is the more accurate of the two, and it can be said before First % has
  // had a chance to stick at zero.
  const clock = report.coreClock;
  if (clock && clock.ok === false) {
    const seconds = (Math.abs(clock.offsetMs) / 1000).toFixed(1);
    banner.hidden = false;
    banner.textContent = `Bitcoin Core's clock is about ${seconds} seconds `
      + `${clock.offsetMs < 0 ? 'behind' : 'ahead of'} this app's. Block attribution needs them within `
      + 'a couple of seconds, so First/Blocks will stay at 0 until they agree.';
    return;
  }

  // Every service alive and still nothing being measured. Attribution matches
  // Core's last_block against the instant ZMQ delivered the block, so a few
  // seconds of disagreement between the two clocks credits nobody, ever, while
  // every other part of the page looks perfectly normal.
  const attribution = report.attribution;
  if (attribution && attribution.ok === false) {
    const seconds = attribution.skewMs == null ? null : Math.abs(attribution.skewMs) / 1000;
    banner.hidden = false;
    banner.textContent = attribution.reason === 'clock'
      ? `No peer has been credited with any of the last ${num(attribution.blocks)} blocks. `
        + `Bitcoin Core's clock looks about ${seconds.toFixed(1)} seconds `
        + `${attribution.skewMs < 0 ? 'behind' : 'ahead of'} this app's.`
      : `No peer has been credited with any of the last ${num(attribution.blocks)} blocks, `
        + 'so First/Blocks cannot fill up. Check the relay profiler\'s logs.';
    return;
  }

  banner.hidden = true;
}

/**
 * Self-scheduling refresh loop.
 *
 * Two things setInterval got wrong here. It kept firing while a previous
 * pass was still in flight, so a slow response let requests pile up on top
 * of each other; and it kept polling forever in a background tab, so a
 * dashboard left open in some window went on querying the node all day.
 * This waits for each pass to finish before scheduling the next, pauses
 * entirely while the page is hidden, and refreshes once immediately when it
 * becomes visible again so it is never showing stale data on return. It also
 * rests while the peer list is paused after 30 minutes without input
 * (peerlab:paused from the other script): the banner says the page is not
 * updating, and this half asked Core every 20 seconds all the same.
 */
function startRefreshLoop() {
  let timer = null;
  let rotationTimer = null;
  let paused = false;
  const resting = () => document.hidden || paused;

  const schedule = () => {
    clearTimeout(timer);
    if (resting()) return;
    timer = setTimeout(run, REFRESH_MS);
  };

  // One round at a time (R-0312-02): waking the tab while a round still
  // waits on an answer used to start a second one beside it.
  let running = false;
  let rotating = false;
  const run = async () => {
    if (resting() || running) return;
    running = true;
    try {
      await refreshAll();
    } finally {
      running = false;
      schedule();
    }
  };

  // The Slot Fill panel changes at most once per Slot Fill pass - ten minutes -
  // so it does not belong in the 20-second round with the live tables. It was
  // fetching and re-rendering fifty log rows thirty times per possible change,
  // into a panel that starts collapsed.
  const runRotation = async () => {
    if (resting() || rotating) return;
    rotating = true;
    let failed = false;
    try {
      // Traffic is written once an hour, so it rides on this slow round too.
      await Promise.all([refreshRotation(), refreshTraffic(), refreshNetwork()]);
    } catch (err) {
      failed = true;
      console.warn('Slot Fill or traffic refresh failed', err);
    } finally {
      rotating = false;
      clearTimeout(rotationTimer);
      // While a candidate is on trial the answer comes within minutes, and
      // its row should show it then: every 20 s instead of every 2 min.
      // The same after a failed round: a page opened while the app restarts
      // missed lines at its top for two minutes.
      if (!resting()) rotationTimer = setTimeout(runRotation, failed || trialRunning() ? ROTATION_TRIAL_REFRESH_MS : ROTATION_REFRESH_MS);
    }
  };

  // A trial seen between two slow rounds (the manual set changed): the next
  // round comes in 20 s, not in what is left of the two minutes.
  window.addEventListener('peerlab:slotstatus', (e) => {
    if (!trialRunning() || resting()) return;
    clearTimeout(rotationTimer);
    rotationTimer = setTimeout(runRotation, ROTATION_TRIAL_REFRESH_MS);
  });

  const wake = () => {
    if (resting()) {
      clearTimeout(timer);
      clearTimeout(rotationTimer);
    } else {
      run();
      runRotation();
    }
  };
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('peerlab:paused', (e) => {
    paused = Boolean(e.detail);
    wake();
  });

  run();
  runRotation();
}

/**
 * Live block events. EventSource reconnects on its own after a dropped or
 * ended stream (the server ends each one after a few minutes), and the server
 * replays the current block on connect, so no state is lost across a drop.
 *
 * What it does not retry is a refusal: an answer that is not a stream at all -
 * 503 when every slot is taken, or the proxy's error page while the app
 * restarts - closes the source for good. Without this the page went on showing
 * new heights from the status poll but never played the wave again.
 */
const EVENT_STREAM_RETRY_MS = 30 * 1000; // matches the server's Retry-After

function startEventStream() {
  const source = new EventSource('/api/events');
  source.addEventListener('block', (e) => {
    try {
      applyBlockUpdate(JSON.parse(e.data));
    } catch (err) {
      /* malformed frame - the next event supersedes it */
    }
  });
  // The Stratum race while it is open, pool by pool: the block card (the
  // peer list's script) lays it in until the recorded race arrives.
  // Kept on window too: this script opens the stream before the peer list's
  // (deferred) script is there to listen, and the replay on connect would be
  // lost; the block card reads it from here when it starts.
  source.addEventListener('stratum', (e) => {
    try {
      const detail = JSON.parse(e.data);
      window.peerLabLiveRace = detail;
      window.dispatchEvent(new CustomEvent('peerlab:stratum', { detail }));
    } catch (err) {
      /* malformed frame - the next event supersedes it */
    }
  });
  source.addEventListener('error', () => {
    if (source.readyState !== EventSource.CLOSED) return; // reconnecting by itself
    setTimeout(startEventStream, EVENT_STREAM_RETRY_MS);
  });
}

/**
 * Storage panel. Its numbers come from their own endpoint because getting them
 * exactly means walking every page of the database - too expensive to poll, so
 * it is fetched when the panel is opened and again after a reset.
 */
async function refreshStorage() {
  let s;
  try {
    s = await api('/api/storage');
  } catch (err) {
    return; // the panel simply shows nothing rather than breaking the page
  }
  const set = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  set('storage-total', fmtBytes(s.totalBytes));
  set('reset-peers-size', `${fmtBytes(s.peerData.bytes)} · ${s.peerData.rows.toLocaleString('en-US')} rows`);
  set('reset-pools-size', `${fmtBytes(s.poolHistory.bytes)} · ${s.poolHistory.rows.toLocaleString('en-US')} rows`);
  set('reset-peers-detail', `${s.peerData.rows.toLocaleString('en-US')} rows, ${fmtBytes(s.peerData.bytes)}, will be deleted.`);
  set('reset-pools-detail', `${s.poolHistory.rows.toLocaleString('en-US')} rows, ${fmtBytes(s.poolHistory.bytes)}, will be deleted.`);
}

// Two steps rather than a browser confirm(): the warning can then say what is
// actually about to go, in rows and megabytes, instead of asking whether the
// user is sure about something unspecified.
function wireReset(scope) {
  const ask = document.getElementById(`reset-${scope}`);
  const panel = document.getElementById(`reset-${scope}-confirm`);
  const yes = document.getElementById(`reset-${scope}-yes`);
  const no = document.getElementById(`reset-${scope}-no`);
  if (!ask || !panel || !yes || !no) return;

  // At the page's end the question could open below the screen: brought up
  // only as far as it needs.
  ask.addEventListener('click', () => { panel.hidden = false; ask.hidden = true; panel.scrollIntoView({ block: 'nearest', behavior: glide() }); });
  no.addEventListener('click', () => { panel.hidden = true; ask.hidden = false; });
  yes.addEventListener('click', async () => {
    yes.disabled = true;
    try {
      await api('/api/reset', { method: 'POST', body: JSON.stringify({ scope }) });
    } catch (err) {
      // Said out loud: a silent failure here read as data that was deleted.
      // Not "nothing was deleted": a timeout can come after the delete.
      showToast(`Reset failed: ${err.message}`, 'error');
      refreshStorage();
      return;
    } finally {
      yes.disabled = false;
      panel.hidden = true;
      ask.hidden = false;
    }
    await refreshStorage();
    await refreshStatus();
    // What each reset empties: peer data includes the slot fill log, pool
    // history the pool table.
    if (scope === 'pools') await refreshPools();
    else await Promise.all([refreshPeers(), refreshRotation()]);
  });
}

// Every <details> folds in place too: its summary stays, its text rolls out
// below and back up.
document.addEventListener('click', (e) => {
  const summary = e.target.closest && e.target.closest('.panel details > summary, details.panel > summary');
  if (!summary || e.target.closest('a, button, input')) return;
  e.preventDefault();
  const details = summary.parentElement;
  foldInPlace({ anchor: summary, box: details, open: !details.open, set: (open) => { details.open = open; } });
});
document.getElementById('storage-card').addEventListener('toggle', (e) => {
  if (e.target.open) refreshStorage();
});
wireReset('peers');
wireReset('pools');

// The fixed bars at the foot (paused, errors) say how tall they are, so the
// page makes room for them and the corner jump bar stands above them.
try {
  const bars = document.querySelector('.bottom-bars');
  new ResizeObserver(() => {
    const h = bars.offsetHeight;
    document.documentElement.style.setProperty('--bars-h', h ? `${h + 12}px` : '0px');
  }).observe(bars);
} catch { /* no ResizeObserver: the bars only cover the page's foot */ }

startRefreshLoop();
startEventStream();


// Esc closes what a click opened, one thing per press, as in a desktop app:
// the reset question, an open pool row, what the peer list has open (a
// peer's panel, then its filters), then the storage card. The one handler on
// the page, so one press never closes two things.
const escapeSteps = [];
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || (e.target.closest && e.target.closest('input, textarea, select'))) return;
  const confirm = [...document.querySelectorAll('.reset-confirm')].find((c) => !c.hidden);
  if (confirm) {
    confirm.querySelector('[id$="-no"]')?.click();
    e.preventDefault();
    return;
  }
  if (openRow) {
    openRow = null;
    markOpenRow();
    e.preventDefault();
    return;
  }
  for (const step of escapeSteps) {
    if (step()) { e.preventDefault(); return; }
  }
  const storage = document.getElementById('storage-card');
  if (storage && storage.open) { storage.open = false; e.preventDefault(); }
});

// ---- A cut line on a touch screen ----
// There is no hover on a phone, so the tooltip with the whole text never
// shows. A tap on a line cut with "…" opens it in full, the next tap closes
// it (29.11.2026) - and does nothing else: the row under it does not open.
// The lists are drawn anew all the time; an opened line is found again by
// its kind and text and stays open.
if (window.matchMedia && window.matchMedia('(hover: none)').matches) {
  const opened = new Set(); // "class|row|text" of the lines open now
  // The row is in the key, so a tap opens only this line, not every line
  // with the same text in other rows (review).
  const rowOf = (el) => {
    const row = el.closest('[data-key], [data-id]');
    return row ? row.dataset.key || row.dataset.id || '' : '';
  };
  const keyOf = (el) => `${el.className.replace(/\s*\bunclip\b/, '')}|${rowOf(el)}|${el.textContent}`;
  const cutLine = (from) => {
    for (let el = from; el && el !== document.body; el = el.parentElement) {
      if (el.classList.contains('unclip')) return el;
      if (getComputedStyle(el).textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1) return el;
    }
    return null;
  };
  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('a, button, input, select, textarea, label, summary, [role="button"]')) return;
    const el = cutLine(e.target);
    if (!el) return;
    e.stopPropagation();
    e.preventDefault();
    const key = keyOf(el);
    if (el.classList.toggle('unclip')) opened.add(key);
    else opened.delete(key);
  }, true);
  let pending = false;
  new MutationObserver(() => {
    if (!opened.size || pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      for (const key of opened) {
        const cls = key.slice(0, key.indexOf('|'));
        if (!cls) continue;
        const sel = `.${cls.trim().split(/\s+/).map((c) => CSS.escape(c)).join('.')}`;
        for (const el of document.querySelectorAll(sel)) if (!el.classList.contains('unclip') && keyOf(el) === key) el.classList.add('unclip');
      }
    });
  }).observe(document.body, { childList: true, subtree: true });
}
