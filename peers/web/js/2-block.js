  // ---------- the block that just landed ----------

  // The server says which block arrived last, who mined it, and
  // which peer here delivered it. The mark lasts two minutes - long enough to
  // see on a dashboard somebody just opened, short enough that a star stays a
  // piece of news instead of turning into decoration.
  function liveBlock() {
    const b = state.data && state.data.last_block;
    if (!b || !b.mark_for_ms) return null;
    const age = b.age_ms + Math.max(0, Date.now() - state.receivedAt);
    return age < b.mark_for_ms ? b : null;
  }

  // Refreshed once per render and read by the table and the map, so both
  // always show the same peers starred.
  let deliveredNow = new Set();
  let deliveredEver = new Set();
  // What the measurements know of a peer (window.peerLab, set by the page's
  // other script): blocks delivered first, blocks connected for, the buttons.
  const dashboard = () => window.peerLab;
  // A row for a manual peer Core is not connected to, built from the
  // dashboard's record of it: where it is, what it last called itself.
  const offlinePeer = (r) => ({
    addr: r.address, group: "manual", type: "manual", offline: true, offline_ms: r.offlineSinceMs,
    network: /\.onion/.test(r.address) ? "onion" : /\.i2p/.test(r.address) ? "i2p" : r.address.startsWith("[") ? "ipv6" : "ipv4",
    cc: (r.where && r.where.country) || "", region: "", operator: (r.where && r.where.operator) || "",
    kind: "Offline", subver: r.client || "", services: [], bytes_sent: 0, bytes_recv: 0, min_ping_ms: null, conntime: 0,
    about: dashboard().onTrial?.(r.address) ? "Core is connecting to it."
      : "Not connected right now. It still holds its manual slot" + (r.kept ? ", and it is locked." : "."),
  });
  const rankOf = (p) => dashboard().peer(p.addr);
  // Has this peer brought a block first: the same count as its "× first",
  // so an inbound peer back on a new port is green when its IP has delivered
  // before (26.11.2026) - the port is chance, the IP is the peer.
  const hasDelivered = (p) => {
    if (deliveredEver.has(p.addr)) return true;
    const r = dashboard() && rankOf(p);
    return Boolean(r && r.first > 0);
  };
  // "Never first" is a forecast from the software; a peer that has delivered
  // a block first is shown as what it did, not as what it could not (review
  // R-1212-05 #13: a btcd-library client with no services did deliver one).
  const neverFirst = (p) => Boolean(p.no_relay) && !hasDelivered(p);

  function deliveredSet() {
    const b = liveBlock();
    return new Set(b && b.first_peers ? b.first_peers : []);
  }

  // The block card: one block, and the three roles it has here.
  // Mined by (from the server's coinbase reading), delivered by (the peers
  // Core credited), raced by (the pools that turned it into work). Each of the
  // three can be missing, and then it says so rather than leaving a gap.
  // Who brought the block and how the own pool did, in two lines (12.11.2026,
  // "I was 2 ms behind him and cannot see it anywhere"). The route, the
  // compact block and every pool are under "Details".
  const ordinal = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");
  function renderVerdict(box, b) {
    box.textContent = "";
    const row = (label, ...value) => {
      const r = document.createElement("div");
      r.className = "b-row";
      const l = document.createElement("span");
      l.className = "b-label";
      l.textContent = label;
      const v = document.createElement("span");
      v.className = "b-value";
      v.append(...value);
      r.append(l, v);
      box.appendChild(r);
      return v;
    };
    const span = (cls, text, title) => { const e = document.createElement("span"); if (cls) e.className = cls; e.textContent = text; if (title) e.title = title; return e; };

    const firsts = b.first_peers || [];
    const known = new Map(((state.data && state.data.peers) || []).map((p) => [p.addr, p]));
    const lead = firsts.map((a) => known.get(a)).find(Boolean);
    // More than one peer fit the moment: nobody is credited, and the block
    // says why rather than leave it at "nobody".
    if (!firsts.length) row("Brought by", span("miss", b.first_count > 1 ? `${b.first_count} peers at once, nobody credited` : "nobody credited"));
    else {
      const where = lead ? (HIDDEN_FLAG[lead.network] ? HIDDEN_FLAG[lead.network] + " " + netLabel(lead.network)
        : lead.cc ? flagOf(lead.cc) + " " + regionName(lead.cc) : netLabel(lead.network)) : "a peer no longer connected";
      // A peer still connected is a way to its row: open, in view, lit up.
      let shown = span("", where, firsts[0]);
      if (lead) {
        shown = document.createElement("button");
        shown.type = "button";
        shown.className = "b-peer";
        shown.textContent = where;
        shown.title = firsts[0] + "\nShow this peer";
        shown.addEventListener("click", () => revealPeer(lead.addr));
      }
      const v = row("Brought by", shown);
      if (b.first_hb === 1) v.append(" ", span("hb", "\u26a1", HB_TITLE));
    }

    const entries = ((b.stratum && b.stratum.entries) || []).filter((e) => !e.miss && e.latency_ms != null)
      .sort((x, y) => x.latency_ms - y.latency_ms);
    const own = ((b.stratum && b.stratum.entries) || []).find((e) => e.own);
    if (own) {
      const v = row("Your pool", span("b-own", own.label), " ");
      if (own.miss || own.latency_ms == null) v.append(span("miss", "no job for this block"));
      // Alone in the race: first of one says nothing (08.12.2026).
      else if (entries.length > 1) {
        const place = entries.indexOf(entries.find((e) => e === own)) + 1;
        const best = entries[0], next = entries.find((e) => e !== own);
        const ms = (x) => window.peerLab.fmtMs(Math.max(0, x));
        v.append(span("b-place", ordinal(place)),
          place === 1
            ? (next ? ` \u00b7 ${ms(next.latency_ms - own.latency_ms)} ahead of ${next.label.replace(/ /g, "\u00a0")}` : "")
            : ` \u00b7 ${ms(own.latency_ms - best.latency_ms)} behind ${best.label.replace(/ /g, "\u00a0")}`);
      }
    } else if (entries.length) {
      row("First job", span("", entries[0].label));
    } else if (poolRowSeen && Date.now() - firstSeenAt(b.hash) < POOL_ROW_WAIT_MS && !(dashboard() && dashboard().raceOn && dashboard().raceOn() === false)) {
      // With the race off the row would wait in vain and then go, and the card
      // shrank under the reader 90 s after each block (20.12.2026).
      // The race is written seconds after the block: its row waits here
      // rather than appear late and push the whole page down (16.11.2026).
      // On a phone "\u2026 behind CKPool Solo France" takes two lines where "\u2026"
      // takes one: the row keeps the last block's height while it waits
      // (15.12.2026, 21 px on a 390 px phone), if the width is still the same.
      const r = row(own0Label || "Your pool", span("miss", "\u2026")).parentElement;
      if (poolRowSize && poolRowSize.w === window.innerWidth) r.style.minHeight = poolRowSize.h + "px";
    }
    // Measured once the layout is done, never here: reading a size in the
    // middle of this rebuild made Safari lay out the half-built card, and at
    // the foot of the page that cut the scroll position by 169 px for good.
    if (own || entries.length) {
      box.lastElementChild.dataset.poolRow = "1";
      if (!poolRowWatch) {
        poolRowWatch = new ResizeObserver(() => {
          const r = box.querySelector(".b-row[data-pool-row]");
          if (r && r.isConnected) poolRowSize = { w: window.innerWidth, h: r.getBoundingClientRect().height };
        });
        poolRowWatch.observe(box);
      }
    }
    if (own) { poolRowSeen = true; own0Label = "Your pool"; }
    else if (entries.length) { poolRowSeen = true; own0Label = "First job"; }
  }
  let poolRowSize = null;
  let poolRowWatch = null;
  // Whether the blocks before had a pool row, and when each block was first
  // seen here, for the placeholder above. A minute and a half covers the race
  // (eight seconds) and a check with Core; after that no row is a fact.
  const POOL_ROW_WAIT_MS = 90 * 1000;
  let poolRowSeen = false;
  let own0Label = "";
  const seenAt = new Map();
  function firstSeenAt(hash) {
    if (!seenAt.has(hash)) {
      seenAt.set(hash, Date.now());
      if (seenAt.size > 20) seenAt.delete(seenAt.keys().next().value);
    }
    return seenAt.get(hash);
  }

  // The Stratum race while it is still open, from the dashboard's event
  // stream (peerlab:stratum): each pool as its job arrives, instead of all of
  // them once the race has been written, eight seconds and a refresh later.
  // Only ever for the block the card shows, and only until the recorded race
  // is there - that one is what stays.
  // The dashboard's script may have heard the race before this one was
  // loaded: it keeps the last one on window (peerLabLiveRace).
  const validLive = (d) => Boolean(d && Array.isArray(d.hashes) && d.stratum && Array.isArray(d.stratum.entries));
  let liveRace = validLive(window.peerLabLiveRace) ? window.peerLabLiveRace : null;
  let liveAt = liveRace ? Date.now() : 0;
  // A live race that is never recorded (a reset, a write that failed) is not
  // kept on screen past the block's moment: two minutes, as on the server.
  const LIVE_RACE_MS = 2 * 60 * 1000;
  window.addEventListener("peerlab:stratum", (e) => {
    const d = e.detail;
    if (!validLive(d)) return;
    liveRace = d;
    liveAt = Date.now();
    const b = state.data && state.data.last_block;
    // Outside render(), which holds the page: here the card's own redraw
    // must not leave the reader somewhere else.
    if (b && !b.stratum && d.hashes.includes(String(b.hash || "").toLowerCase())) {
      const y = window.scrollY;
      renderBlockCard();
      if (window.scrollY !== y) window.scrollTo(0, y);
    }
  });
  function withLiveRace(b) {
    if (!b || b.stratum || !liveRace || Date.now() - liveAt > LIVE_RACE_MS || !liveRace.hashes.includes(String(b.hash || "").toLowerCase())) return b;
    return { ...b, stratum: liveRace.stratum };
  }

  function renderBlockCard() {
    const card = $("blockCard");
    if (!card) return;
    if (!state.data) { card.hidden = true; return; }
    const b = withLiveRace(state.data.last_block);
    // No block since Peer Lab started - a fresh install: the card says what
    // will come, rather than leave the page to begin with the map. Only when
    // the dashboard said so: a dashboard that did not answer (restarting,
    // slow) leaves the card out, as before, not "waiting" on a node with
    // hundreds of blocks.
    if (!b && !state.data.no_block_yet) { card.hidden = true; return; }
    card.hidden = false;
    $("blockWait").hidden = Boolean(b);
    const verdictBox = $("blockVerdict");
    for (const el of [$("blockSummary"), $("blockRoute"), $("blockRecon"), $("blockMore"), $("blockEarlier"), verdictBox]) if (el && !b) el.hidden = true;
    if (!b) return;
    if (verdictBox) verdictBox.hidden = false;
    $("blockMore").hidden = false;
    const more = $("blockMore");
    // The route and the compact block line belong to the details.
    for (const id of ["blockRoute", "blockRecon"]) if ($(id).parentElement !== more) more.insertBefore($(id), $("blockBody"));
    $("blockSummary").hidden = false;
    fillSummary($("blockSummary"), b);
    let verdict = $("blockVerdict");
    if (!verdict) { verdict = document.createElement("div"); verdict.id = "blockVerdict"; verdict.className = "b-verdict"; $("blockSummary").after(verdict); }
    renderVerdict(verdict, b);
    more.classList.add("minor");
    $("blockMoreLabel").textContent = "Details";
    const own = routeStops(b), typical = medianStops(b);
    const view = state.routeView === "median" && typical ? "median" : "block";
    const stops = own || typical ? (view === "median" ? typical : own || typical) : null;
    $("blockRoute").hidden = !stops;
    if (stops) {
      // The route without the winning pool: only your own path, to scale on a wide screen and down a line on a phone, the
      // same stretches and times on both.
      renderRoute($("blockRoute"), b, stops.filter((s) => s.kind !== "win"),
        { view: stops === typical ? "median" : "block", canSwitch: Boolean(own && typical) });
    }
    // Who brought it is in the head; the details need not list it again.
    renderBlockBody(b);
    renderRecon($("blockRecon"), b, own && typical ? view : null);
    followEarlier(state.data.last_block);
  }

  // How Core put the block together from its compact form (BIP152), as
  // The server read it from getpeerinfo: from the mempool alone, or after
  // asking a peer for the transactions it did not have - a full round trip -
  // or downloaded in full. This block, or the share over the last hundred
  // blocks - the same "typical" as the route's, and the same switch.
  const RECON_WHY = "A new block arrives as a compact block: short ids for its transactions, " +
    "which your node fills in from its mempool and from transactions it recently turned down. " +
    "Whatever it does not have, it asks the peer for - one more round trip before the block is complete.";
  // No-break spaces keep a number and its unit on one line on a phone.
  const kB = (bytes) => (bytes < 1000 ? "under 1\u00a0kB" : Math.round(bytes / 1000).toLocaleString("en-US") + "\u00a0kB");

  // What was missing as a share of the whole block, once its size is known.
  function shareOfBlock(b) {
    if (!b.block_size || b.recon_missing_bytes == null) return "";
    const p = (100 * b.recon_missing_bytes) / b.block_size;
    return ", " + (p < 1 ? "under 1%" : Math.round(p) + "%") + " of the block";
  }

  // tip: false leaves out the setting that can spare some of it - an earlier
  // block has only its own line.
  function renderRecon(box, b, routeView, { tip: withTip = true } = {}) {
    const last = b.recon_last100;
    const has = b.recon || last;
    box.hidden = !has;
    box.textContent = "";
    if (!has) return;
    // The route's switch decides where there is one; otherwise the same
    // choice, remembered the same way, on a switch of the line's own.
    const view = (routeView || state.routeView) === "median" && last ? "median" : "block";

    const head = document.createElement("span");
    head.className = "recon-head";
    head.textContent = "Compact block";
    head.title = RECON_WHY;
    box.appendChild(head);
    if (!routeView && last) {
      const sw = document.createElement("div");
      sw.className = "rt-switch";
      for (const [v, label] of [["block", "This block"], ["median", "Last 100 blocks"]]) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = label;
        btn.className = v === view ? "on" : "";
        btn.setAttribute("aria-pressed", String(v === view));
        btn.addEventListener("click", () => setRouteView(v));
        sw.appendChild(btn);
      }
      box.appendChild(sw);
    }
    const line = document.createElement("p");
    line.className = "recon-line";
    line.title = RECON_WHY;
    if (view === "block") {
      line.textContent = {
        mempool: "This block was rebuilt from what your node already had, nothing was missing",
        asked: `For this block, your node had to ask for missing transactions: ${kB(b.recon_missing_bytes || 0)}` + shareOfBlock(b),
        full: "This block was downloaded in full, not rebuilt",
        unclear: "Not clear for this block",
      }[b.recon] || "Not measured for this block";
    } else {
      const w = last;
      const pct = (n) => Math.round((100 * n) / w.blocks) + "%";
      const parts = [`${pct(w.mempool)} rebuilt from what your node had`];
      if (w.asked) parts.push(`${pct(w.asked)} needed missing transactions` + (w.asked_avg_bytes != null ? `, ${kB(w.asked_avg_bytes)} on average` : ""));
      if (w.full) parts.push(`${pct(w.full)} downloaded in full`);
      line.textContent = parts.join(" \u00b7 ") + " ";
      const n = document.createElement("small");
      n.textContent = `\u00b7 ${w.blocks.toLocaleString("en-US")} of the last 100 blocks measured`;
      if (w.blocks < 100) line.appendChild(n);
    }
    box.appendChild(line);
    if (!withTip) return;
    // What asking cost here, and the setting that can spare some of it:
    // always there, whichever view (02.12.2026).
    const tip = document.createElement("p");
    tip.className = "recon-tip";
    // How often, as a count: "45 of the last 100", not only a share (02.12.2026).
    // What asking cost here: one round trip to the peer that sent the block,
    // its ping (03.12.2026) - not how much later such blocks came, which is
    // mostly how full they are. This node's own numbers stand out, in the
    // text's colour like in every grey sentence (07.12.2026).
    const ping = last && last.asked_ping_ms;
    const hl = (t) => { const b = document.createElement("span"); b.className = "hl"; b.textContent = t; return b; };
    if (last && last.asked != null) {
      tip.append("Core had to ask for missing transactions (getblocktxn) on ", hl(last.asked.toLocaleString("en-US")), " of the last ", hl(last.blocks.toLocaleString("en-US")), " blocks");
      // The ping and a little more: Core still checks what came back.
      if (ping != null) tip.append(": each time one more round trip to the peer, a ping of about ", hl(window.peerLab.fmtMs(ping)), " here plus checking the missing transactions");
      tip.append(". ");
    }
    tip.append("Bitcoin Core keeps only 100 rejected or replaced transactions for rebuilding blocks by default (blockreconstructionextratxn). A larger value, e.g. 10000, can save some of these requests. Not set yet? Bitcoin Node app \u2192 Settings \u2192 Advanced, add ");
    const code = document.createElement("code");
    code.textContent = "blockreconstructionextratxn=10000";
    tip.append(code, ". Saving restarts Bitcoin Core.");
    box.appendChild(tip);
  }

  // The line is parts, not words: "mined by Foundry USA" moves to the next
  // line as one, and the dot in front of a part that starts a line is clipped
  // (see .b-parts), so no line begins with a stray "·" on a phone.
  function fillSummary(sum, b) {
    sum.textContent = "";
    const line = document.createElement("span");
    line.className = "b-line";
    const parts = document.createElement("span");
    parts.className = "b-parts";
    line.appendChild(parts);
    sum.appendChild(line);
    const part = () => {
      const el = document.createElement("span");
      el.className = "b-part";
      parts.appendChild(el);
      return el;
    };
    const add = (into, cls, text, title) => {
      const el = document.createElement("span");
      if (cls) el.className = cls;
      el.textContent = text;
      if (title) el.title = title;
      into.appendChild(el);
      return el;
    };

    add(part(), "b-height", b.height ? "Block " + b.height.toLocaleString("en-US") : "Last block", b.hash || "");
    // Who mined it, without "mined by": the orange name says it, and on a
    // phone the words were what pushed the line to wrap.
    if (b.pool || b.pool_tag) {
      const mined = part();
      // A miner's own text stays on one line and ends in … when it is too long.
      if (!b.pool) mined.classList.add("b-cut");
      // The full name, as on mempool.space: "Foundry USA", not "Foundry".
      const name = b.pool_name || b.pool;
      add(mined, "b-pool" + (name ? "" : " raw"), name || `"${b.pool_tag}"`,
        name ? `Mined by ${name}` : `Mined by a pool we do not know - this is the text in its coinbase: "${b.pool_tag}"`);
    } else if (b.pool_source === "none") {
      // Only once the server has read the coinbase and found nothing: before
      // that, or when it could not read it, nothing was checked yet.
      add(part(), "b-unknown", "Unknown", "Mined by a pool we do not know: neither the payout address nor the coinbase text matched");
    }
    add(part(), "miss", ago(blockAgeMs(b) / 1000) + " ago", "How long ago your node saw this block");
  }

  const blockAgeMs = (b) => b.age_ms + Math.max(0, Date.now() - state.receivedAt);

  // ---------- the route of one block ----------
  //
  // Where the time between "this block exists" and "your pool has a job for
  // it" goes, drawn to scale. The zero is the first new job any pool sent
  // here: when the block was found cannot be known - the header's time is the
  // miner's own, in whole seconds - and the first job is the earliest moment
  // it is visible from this node. After that everything is measured by one
  // clock on one machine, except the last hop into Core, which is estimated
  // as the delivering peer's ping.
  //
  // How many pings, as BIP152 counts them (hopPings): a high-bandwidth peer
  // sends the block unasked, half a ping; any other announces it and is
  // asked, a ping and a half; asking for missing transactions adds one.
  // The server says which kind of peer it was just before the block. It
  // only moves the peer's dot - Core and the pools stand where they were
  // measured.
  const ROUTE_STUB = 140;  // the miner's dashed lead-in, not to scale
  // Not known whether the peer was high-bandwidth (older blocks): one ping,
  // the middle. The typical route counts the same way.
  const hopPings = (hb, recon) => (hb === 1 ? 0.5 : hb === 0 ? 1.5 : 1) + (recon === "asked" ? 1 : 0);
  const HOP_WHY = "Estimated from the peer's ping, as BIP152 counts it: a high-bandwidth peer sends a new block " +
    "without being asked, half a ping; any other announces it first, a ping and a half. Asking for missing " +
    "transactions adds a ping. These are minimums - more missing data or a slow line take longer, and a peer " +
    "still busy with the block - checking it, sending it to others - answers only after that. Your node's own check of the block is not in it: Core reports a block " +
    "only once it has checked it, so that time is counted in the stretch before, to your peer.";
  // Text cut off with an ellipsis is readable on hover - and only then, a
  // tooltip that repeats what is on screen says nothing. Whether it is cut
  // depends on the screen, so it is decided when the pointer gets there.
  // `tip` is what the element says on hover anyway, cut or not.
  function fit(e, full, tip) {
    e.classList.add("fit");
    e.dataset.full = full;
    if (tip) e.dataset.tip = tip;
    return e;
  }
  document.addEventListener("mouseover", (ev) => {
    const e = ev.target.closest && ev.target.closest(".fit");
    if (!e) return;
    const cut = e.scrollWidth > e.clientWidth;
    const link = e.querySelector("a[data-tip]");
    const lines = [cut ? e.dataset.full : "", e.dataset.tip || ""];
    if (link) link.title = [...lines, link.dataset.tip].filter(Boolean).join("\n");
    // No title at all rather than an empty one: an empty title hides the
    // cell's own (the Tor exit explanation on the operator).
    else if (lines.some(Boolean)) e.title = lines.filter(Boolean).join("\n");
    else e.removeAttribute("title");
  });

  const ROUTE_GAP = 150;   // the closest two stops may sit, so labels never touch

  const hostOf = (a) => (a.startsWith("[") ? a.slice(1, a.indexOf("]")) : a.replace(/:\d+$/, ""));
  // A stop says no time counted from the first job: with the owner's own
  // pool first, every stop before it read "−206 ms" (04.11.2026). The line
  // between two stops says how long that stretch took; the first job is no
  // station, so it says where it stands against your node instead.
  const firstJobWords = (win, stops) => {
    const core = stops.find((st) => st.kind === "core");
    const d = core ? Math.round(core.t - win.t) : 0;
    return d === 0 ? "same moment as your node" : window.peerLab.fmtMs(Math.abs(d)) + " " + (d > 0 ? "before" : "after") + " your node";
  };

  // Which route the card shows: this block, or the typical one. Remembered
  // per browser, because somebody tuning a setup wants the median every time.
  const ROUTE_VIEW_KEY = "peerlab.routeView";
  state.routeView = (() => { try { return localStorage.getItem(ROUTE_VIEW_KEY) || "block"; } catch { return "block"; } })();
  function setRouteView(v) {
    state.routeView = v;
    try { localStorage.setItem(ROUTE_VIEW_KEY, v); } catch { /* private window: fine */ }
    renderBlockCard();
  }

  function routeStops(b) {
    const s = b.stratum;
    if (!s || s.core_ms == null || !(s.entries || []).length) return null;
    const winner = s.entries.find((e) => e.rank === 1 && e.latency_ms != null);
    if (!winner) return null;
    // A pool app on this Umbrel only: a pool on another machine builds its
    // job from another node, so it is not on this node's route.
    const own = s.entries.find((e) => e.own && e.local && e.latency_ms != null) || null;

    const stops = [];
    // The winner is the zero. When it is the owner's own pool the two are one
    // stop, and it is drawn as his.
    if (own !== winner) stops.push({ kind: "win", t: 0, name: winner.label, sub: "first job" });

    const known = new Map(((state.data && state.data.peers) || []).map((p) => [p.addr, p]));
    const credited = (b.first_peers || []).map((addr) => ({ addr, peer: known.get(addr) }));
    // The ping taken from the snapshot that credited the peer is
    // the right one - it is from the moment the block arrived. Only a block
    // from before the server stored it falls back to what Core says now.
    const pingOf = (c) => (c.peer ? (c.peer.min_ping_ms != null ? c.peer.min_ping_ms : c.peer.ping_ms) : null);
    const lead = credited.filter((c) => pingOf(c) != null).sort((x, y) => pingOf(x) - pingOf(y))[0]
      || (credited.length && b.first_ping_ms != null ? credited[0] : null);
    const ping = b.first_ping_ms != null ? b.first_ping_ms : (lead ? pingOf(lead) : null);
    if (lead && ping != null) {
      const p = lead.peer;
      const where = p ? p.region || (p.cc ? regionName(p.cc) : "") : "";
      const more = credited.length > 1 ? ` +${credited.length - 1}` : "";
      stops.push({
        kind: "peer", group: p ? p.group : "", t: s.core_ms - ping * hopPings(b.first_hb, b.recon),
        pings: hopPings(b.first_hb, b.recon), asked: b.recon === "asked", hb: b.first_hb,
        name: hostOf(lead.addr) + more,
        sub: p ? [where, p.operator, p.tor_exit ? "Tor exit" : ""].filter(Boolean) : ["no longer connected"],
        title: credited.map((c) => c.addr).join("\n"),
      });
    }
    stops.push({
      kind: "core", t: s.core_ms, name: "Core",
      // Credited, but with no ping to place it by: named rather than drawn.
      sub: [!(lead && ping != null) && credited.length ? "via " + hostOf(credited[0].addr) : "your node"],
    });
    // No "Template ready" stop since 12.12.2026: Peer Lab reads the template
    // only after the pool has its job, so it has no time of its own. The
    // stretch from Core to the job keeps the template's size.
    if (own) stops.push({ kind: "own", t: own.latency_ms, name: own.label, sub: ["your job"], ...(b.template_tx != null ? { tplTx: b.template_tx } : {}) });
    for (const st of stops) if (typeof st.sub === "string") st.sub = [st.sub];
    return byTime(ownAfterCore(stops));
  }

  // A pool that hears of the block inside Core (IPC) can have its job before
  // Core's signal reaches Peer Lab. Its job cannot come before Core has the
  // block, so it is drawn right after Core, with no time of its own for the
  // stretch (17.12.2026: Bassin stood before Core, and the template's size
  // went with the stretch it lost).
  function ownAfterCore(stops) {
    const core = stops.find((st) => st.kind === "core"), own = stops.find((st) => st.kind === "own");
    if (core && own && own.t < core.t) { own.ahead = core.t - own.t; own.t = core.t; delete own.gap; }
    return stops;
  }
  const IPC_WHY = "Your pool hears of the block inside Bitcoin Core (IPC), so its job is ready the moment Core has the block.";
  // On the wide route a job that came with Core sits right beside it, with
  // no stretch between the two: the dots nearly touch, Core's label ends at
  // its dot and the job's starts at its own (17.12.2026).
  const JOINED = 22;
  const joinedOwn = (stops) => stops.find((st) => st.kind === "own" && st.ahead != null) || null;
  function joinedLines(s) {
    return ["your job · IPC", ...(s.tplTx != null ? [Math.round(s.tplTx).toLocaleString("en-US") + " tx"] : [])];
  }

  function byTime(stops) {
    return stops.sort((x, y) => x.t - y.t);
  }

  // The typical block: every stop at its median over the last hundred, each
  // counted from its own first job. Stops are medians of their own, so they
  // are not one real block - they are where each stop usually is, which is
  // the thing that moves when something is changed.
  function medianStops(b) {
    const m = b.route_median;
    if (!m || !m.core) return null;
    const n = (st) => `median of ${st.n} ${st.n === 1 ? "block" : "blocks"}`;
    const stops = [{ kind: "win", t: 0, name: "First pool", sub: ["first job"] }];
    if (m.peer) stops.push({ kind: "peer", t: m.peer.ms, name: "Your peer", sub: ["has the block"], title: n(m.peer), plain: true });
    // gap: the stretch into this stop as its own median over the blocks (review
    // R-1212-05 #11), not the difference of two medians.
    const gaps = m.gaps || {};
    stops.push({ kind: "core", t: m.core.ms, name: "Core", sub: ["your node"], title: n(m.core), ...(gaps.core ? { gap: gaps.core.ms } : {}) });
    if (m.own) stops.push({ kind: "own", t: m.own.ms, name: m.own_label || "Your pool", sub: ["your job"], title: n(m.own), ...(m.tx ? { tplTx: m.tx.ms } : {}), ...(gaps.own ? { gap: gaps.own.ms } : {}) });
    return byTime(ownAfterCore(stops));
  }

  // To scale, but never so close that two labels touch: a stop that would
  // sit nearer than ROUTE_GAP to the one before is pushed along, and the
  // whole row pulled back in from the right. Too narrow for that at all - a
  // phone - and it is a list instead, which says the same thing.
  function placeStops(stops, left, right, need) {
    const gap = (i) => (need && need[i]) || ROUTE_GAP;
    const t0 = stops[0].t, span = Math.max(1, stops[stops.length - 1].t - t0);
    const x = stops.map((s) => left + ((s.t - t0) / span) * (right - left));
    for (let i = 1; i < x.length; i++) x[i] = Math.max(x[i], x[i - 1] + gap(i));
    x[x.length - 1] = Math.min(x[x.length - 1], right);
    for (let i = x.length - 2; i >= 0; i--) x[i] = Math.min(x[i], x[i + 1] - gap(i + 1));
    return x;
  }
  // How far apart two stops must be for the stretch label between them.
  let measureCtx = null;
  let measureFamily = "";
  function segNeeds(box, stops) {
    measureCtx = measureCtx || document.createElement("canvas").getContext("2d");
    measureCtx.font = "12px " + getComputedStyle(box).fontFamily;
    const need = stops.map(() => ROUTE_GAP);
    const journey = stops.filter((st) => st.kind !== "win");
    const win = stops.find((st) => st.kind === "win");
    const pairs = [];
    if (win && journey.length && win.t <= journey[0].t) pairs.push([win, journey[0]]);
    for (let i = 1; i < journey.length; i++) pairs.push([journey[i - 1], journey[i]]);
    for (const [a, z] of pairs) {
      const w = measureCtx.measureText(segLabel(a, z)[0]).width + 24;
      const ia = stops.indexOf(a), iz = stops.indexOf(z);
      for (let k = ia + 1; k <= iz; k++) need[k] = Math.max(need[k], w / (iz - ia));
    }
    return need;
  }

  // One stretch, the same words on every width: what happens on it, how
  // long it took, and the longer why for the tooltip. The hop into Core says
  // why it is that long - sent unasked (⚡) or announced first, and whether
  // Core had to ask for missing transactions; "at least" then, because the
  // round trip is only the floor.
  function stretch(a, z) {
    // The typical route's stretch into Core or the own job has its own median
    // (gap), taken only when the stretch starts where it was measured from.
    const measured = z.gap != null && ((z.kind === "core" && a.kind === "peer") || (z.kind === "own" && a.kind === "core"));
    const ms = window.peerLab.fmtMs(measured ? z.gap : z.t - a.t);
    if (a.kind === "peer" && z.kind === "core") {
      // The typical route mixes half pings and longer ones: only its time, not
      // "ping", which the text below gives as another number (22.12.2026).
      const kind = a.hb === 1 ? "⚡" : a.hb === 0 ? "announced" : "";
      const what = kind && a.asked ? kind + " + asked" : kind || (a.asked ? "asked" : measured ? "" : "ping");
      return [what, (a.asked ? "at least\u00a0" : "~") + ms, HOP_WHY];
    }
    // Your peer's stop is Core's moment less the round trips of the last hop;
    // the time Core spent checking the block before it said so is in this
    // stretch, not that one - it cannot be told apart (review 13.12.2026).
    if (a.kind === "win" && z.kind === "peer") return ["reaches your peer", ms, "Includes the time Bitcoin Core takes to check the block."];
    // The template's size is most of the reason this stretch varies: the
    // pool handles every transaction in it before it can send the job.
    if (a.kind === "core" && z.kind === "own") {
      const tx = z.tplTx != null ? " · " + Math.round(z.tplTx).toLocaleString("en-US") + " tx" : "";
      return ["template + job" + tx, ms, "Core builds a new block template (getblocktemplate), your pool notices the block and turns it into a job" +
        (tx ? " - the more transactions the template carries, the longer that takes" : "")];
    }
    return ["", ms, ""];
  }
  // The wide route's label: first what, then how long - as on a phone.
  function segLabel(a, z) {
    const [what, time, why] = stretch(a, z);
    return [what ? what + " · " + time : time, why];
  }




  function renderRoute(box, b, stops, { view, canSwitch }) {
    // The width before the route is taken down: read on the emptied box, it
    // laid out a page without the route, and at the foot of the page Safari
    // cut the scroll position to that shorter page (169 px, 15.12.2026).
    const W = box.clientWidth - 12;
    box.textContent = "";
    const median = view === "median";
    const n = (b.route_median && b.route_median.blocks) || 0;
    if (canSwitch) routeSwitch(box, view, n);
    const miner = median ? "Miner" : b.pool || (b.pool_tag ? `"${b.pool_tag}"` : "unknown miner");
    // The last label is centred on its dot like the others, so the dot keeps
    // room for half of it - at the edge it looked squeezed.
    // The first stop's label is centred on its dot, the miner's starts at
    // the edge: the dot stands far enough in that the two never touch - a
    // close peer pushed its address into the miner's name (22.11.2026).
    const half = labelWidth(box, stops[0]) / 2;
    const minerW = Math.min(200, textWidth(box, "600 14px", miner));
    const left = Math.max(ROUTE_STUB, 6 + minerW + LABEL_GAP + half);

    // A joined job is placed with Core: the rest of the row is laid out
    // without it, Core keeps room on its right for the job's label, and
    // Core's own label, which ends at its dot, keeps clear of the stop before.
    const joined = joinedOwn(stops);
    const placed = joined ? stops.filter((st) => st !== joined) : stops;
    const right = joined ? W - JOINED - joinedWidth(box, joined) - 24 : W - 60;
    const need = segNeeds(box, placed);
    if (joined && placed.length > 1) {
      const k = placed.length - 1;
      need[k] = Math.max(need[k], labelWidth(box, placed[k - 1]) / 2 + labelWidth(box, placed[k]) + LABEL_GAP);
    }
    if (need.slice(1).reduce((x, y) => x + y, 0) > right - left) { routeDown(box, stops, miner, median); return; }
    const xs = placeStops(placed, left, right, need);
    if (joined) xs.push(xs[xs.length - 1] + JOINED);
    routeAcross(box, stops, miner, xs, half);
  }
  function joinedWidth(box, s) {
    return Math.max(textWidth(box, "600 14px", s.name), ...joinedLines(s).map((line) => textWidth(box, "12px", line)));
  }

  // How wide a stop's label is on the wide route, as the CSS draws it: the
  // name and every line under it, each at most 200px.
  const LABEL_GAP = 14;
  function textWidth(box, font, text) {
    measureCtx = measureCtx || document.createElement("canvas").getContext("2d");
    // The family once: asked for on every redraw it laid out the card while
    // the route was down (see renderRoute).
    measureFamily = measureFamily || getComputedStyle(box).fontFamily;
    measureCtx.font = font + " " + measureFamily;
    return measureCtx.measureText(text).width;
  }
  function labelWidth(box, s) {
    const mono = s.kind === "peer" && !s.plain;
    measureCtx = measureCtx || document.createElement("canvas").getContext("2d");
    measureCtx.font = "600 13px ui-monospace, SFMono-Regular, Menlo, monospace";
    const name = mono ? measureCtx.measureText(s.name).width : textWidth(box, "600 14px", s.name);
    const lines = s.sub.map((line) => textWidth(box, "12px", line));
    return Math.max(...[name, ...lines].map((w) => Math.min(200, w)));
  }

  // The switch between this block's route and the typical one.
  function routeSwitch(box, view, n) {
    const sw = document.createElement("div");
    sw.className = "rt-switch";
    for (const [v, label] of [["block", "This block"], ["median", "Typical \u00b7 last "]]) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = label;
      // Room for three digits: from 99 to 100 blocks the button grew 8 px and
      // the one beside it moved (wackel check, 14.12.2026).
      if (v === "median") btn.appendChild(document.createElement("span")).textContent = n;
      btn.className = v === view ? "on" : "";
      btn.setAttribute("aria-pressed", String(v === view));
      btn.addEventListener("click", () => setRouteView(v));
      sw.appendChild(btn);
    }
    box.appendChild(sw);
  }

  // Narrow: the same stops down a line. Between two stops, what that
  // stretch is and - on the right, flush - how long it took. One rule
  // for every stretch: from the stop above, so never negative. The hop
  // into Core says in short how the compact block went; the compact
  // block line under the route says it in full, as on a wide screen.
  function routeDown(box, stops, miner, median) {
    const ol = document.createElement("ol");
    ol.className = "rt-v";
    const li = (cls, parts, title) => {
      const e = document.createElement("li");
      e.className = cls;
      for (const [text, c] of parts) {
        const s = document.createElement(c === "name" ? "b" : "span");
        s.textContent = text;
        if (c && c !== "name") s.className = c;
        e.appendChild(s);
      }
      if (title) e.title = title;
      ol.appendChild(e);
    };
    li("stop pool", [[miner, "name"], ["mined it"]]);
    // The first job is the zero, not a station (as on the wide route):
    // when it falls inside the hop into Core - a far peer, a long hop -
    // it stands up here with how far before your node it was, and the
    // hop stays whole underneath.
    const win = stops.find((st) => st.kind === "win");
    // As on the wide route: the first job against the first station after
    // it, the peer or - with no peer to place - Core (review 11.11.2026).
    const firstStation = stops.find((st) => st.kind !== "win");
    const line = win && firstStation && win.t > firstStation.t ? stops.filter((st) => st !== win) : stops;
    if (line !== stops) {
      li("gap lead", []);
      li("stop win", [[win.name, "name"], ["first job"]]);
      li("gap lead", [[firstJobWords(win, stops)]]);
    } else li("gap lead", []);
    // A job that came with Core follows it with no stretch between, and its
    // line says how, as on the wide route.
    const joined = joinedOwn(line);
    line.forEach((s, i) => {
      if (s === joined) {
        li("stop own", [[s.name, "name"], [joinedLines(s).join(" · ")]], [IPC_WHY, s.title].filter(Boolean).join("\n"));
        return;
      }
      if (i > 0) {
        const prev = line[i - 1];
        // The first job's stretch to the peer says only its time here:
        // the first job's own line says what it is.
        const [what, time, why] = prev.kind === "win" ? ["", ...stretch(prev, s).slice(1)] : stretch(prev, s);
        li("gap", [[what || " "], [time, "t"]], why);
      }
      // Where the peer is stands on the card's first line; here only
      // which one, so every stop fits one line.
      const peer = s.kind === "peer" && !median;
      li("stop " + s.kind + (s.group ? " " + s.group : ""),
        [[peer ? "Your peer" : s.name, "name"], peer ? [s.name, "addr"] : [s.sub.join(" · ")]], s.title);
    });
    box.appendChild(ol);
    // "at least" in words; where it would squeeze its stretch's text past
    // two lines, the sign - a bare number would read as the estimate.
    for (const t of ol.querySelectorAll(".gap .t")) {
      if (!t.textContent.startsWith("at least")) continue;
      const what = t.previousElementSibling;
      const cs = getComputedStyle(what);
      const lh = parseFloat(cs.lineHeight) || 1.3 * parseFloat(cs.fontSize);
      if (what.getBoundingClientRect().height > 2.5 * lh) {
        t.textContent = t.textContent.replace("at least\u00a0", "≥");
      }
    }
  }

  // Wide: the stops along one line, at the places xs (placeStops).
  function routeAcross(box, stops, miner, xs, half) {
    const rt = document.createElement("div");
    rt.className = "rt";
    box.appendChild(rt);
    const el = (cls, x, html) => {
      const e = document.createElement("div");
      e.className = cls;
      if (x != null) e.style.left = x + "px"; // CSSOM, which the CSP allows
      if (html) e.append(...html);
      rt.appendChild(e);
      return e;
    };
    const txt = (tag, text, cls) => {
      const e = document.createElement(tag);
      e.textContent = text;
      if (cls) e.className = cls;
      return e;
    };

    const stub = el("rt-stub", 6);
    stub.style.width = (xs[0] - 6) + "px";
    const track = el("rt-track", xs[0]);
    track.style.width = (xs[xs.length - 1] - xs[0]) + "px";
    el("rt-dot pool", 6);
    // A raw coinbase text can be long; it stops short of the first stop's
    // label instead of running underneath it.
    const minerLab = el("rt-lab pool first", 0, [fit(txt("b", miner), miner), txt("small", "mined it")]);
    minerLab.style.maxWidth = (xs[0] - half - LABEL_GAP - 6) + "px";

    const joined = joinedOwn(stops);
    stops.forEach((s, i) => {
      el("rt-dot " + s.kind + (s.group ? " " + s.group : ""), xs[i]);
      const title = s === joined ? [IPC_WHY, s.title].filter(Boolean).join("\n") : s.title;
      const name = fit(txt("b", s.name), s.name, title);
      const side = joined ? (s === joined ? " start" : s.kind === "core" ? " end" : "") : "";
      const lab = el("rt-lab " + s.kind + (s.plain ? " plain" : "") + side, xs[i],
        // A line cut short (a long operator name) shows in full on hover,
        // with what the label says anyway (29.11.2026).
        [name, ...(s === joined ? joinedLines(s) : s.sub).map((line) => fit(txt("small", line), line, title)), ...(s.kind === "win" ? [txt("small", firstJobWords(s, stops))] : [])]);
      if (title) lab.title = title;
    });

    // Stretches run between the stations the block actually passes -
    // peer, Core, template, your pool. The first job is the zero the times
    // are counted from, not a station: when the peer had the block before
    // any pool sent a job, the zero falls inside the ping, and splitting the
    // ping there would only produce two pieces nobody can read. So the zero
    // keeps its dot and its label below, and the stretch above it stays
    // whole. Only when the zero comes before the peer is there a stretch
    // from it to the peer.
    const at = (st) => xs[stops.indexOf(st)];
    const seg = (a, z) => {
      const [label, why] = segLabel(a, z);
      const e = el("rt-seg", (at(a) + at(z)) / 2, [txt("span", label)]);
      if (why) e.title = why;
    };
    const journey = stops.filter((st) => st.kind !== "win");
    const win = stops.find((st) => st.kind === "win");
    if (win && journey.length && win.t <= journey[0].t) seg(win, journey[0]);
    for (let i = 1; i < journey.length; i++) if (journey[i] !== joined) seg(journey[i - 1], journey[i]);
  }

  // A new block's race fills in over a second or two, pool by pool: drawn at
  // first with the eight that had answered, the list shrank from thirteen
  // and grew back row by row, and everything below the card went up and
  // down with it (wackel check, 13.12.2026: 139 px). For a new block the
  // rows of the last one are held, empty, while the others come in - a
  // minute at most, for a pool taken out of the race since.
  const RACE_HOLD_MS = 60_000;
  const raceRows = { height: null, n: 0, hold: 0, since: 0 };
  function heldRows(b, n) {
    if (b.height !== raceRows.height) {
      Object.assign(raceRows, { height: b.height, hold: raceRows.height == null ? 0 : raceRows.n, n: 0, since: Date.now() });
    }
    raceRows.n = Math.max(raceRows.n, n);
    return Date.now() - raceRows.since < RACE_HOLD_MS ? Math.max(0, raceRows.hold - n) : 0;
  }

  function renderBlockBody(b) {
    const body = $("blockBody");
    body.textContent = "";
    const n = ((b.stratum && b.stratum.entries) || []).length;
    // Counted with the rows held for the last block: a new block drawn
    // before its race came in had none, opened the fold by itself and kept
    // it open (review, 14.12.2026).
    const held = heldRows(b, n);
    const byDefault = n + held <= 4;
    const race = poolFold(b, held);
    race.open = state.poolsOpen != null ? state.poolsOpen : byDefault;
    // A toggle event fires for the code's own setting too, after this: only
    // the reader's choice is kept. Taken as the default, a first block with
    // four pools or fewer kept the fold open for good (review 16.12.2026).
    race.addEventListener("toggle", () => {
      if (state.poolsOpen != null || race.open !== byDefault) state.poolsOpen = race.open;
    });
    body.appendChild(race);
  }

  // The pools of one block's race, each against the fastest.
  function poolFold(b, held) {
    // --- who turned it into work ---------------------------------------
    // The list folds (12.11.2026): with every public pool in it
    // it is long. Open by default up to four pools, folded above that, and
    // kept as the reader set it while the page refreshes.
    const n = ((b.stratum && b.stratum.entries) || []).length;
    const race = document.createElement("details");
    const h2 = document.createElement("summary");
    race.className = "pool-fold";
    h2.textContent = `Pools \u00b7 relative to the fastest${n ? " \u00b7 " + n : ""}`;
    race.appendChild(h2);
    if (!n && !held) {
      const p = document.createElement("p");
      p.className = "note";
      p.textContent = "No race recorded for this block.";
      race.appendChild(p);
    } else {
      const t = document.createElement("table");
      // Places counted in the list as it stands: the stored rank keeps the
      // number of a pool deleted since, and the list skipped it (21.11.2026).
      let place = 0;
      for (const e of (b.stratum && b.stratum.entries) || []) {
        const tr = document.createElement("tr");
        const rank = document.createElement("td");
        rank.className = "num miss";
        rank.textContent = e.rank ? ++place + "." : "\u2013";
        const label = document.createElement("td");
        label.textContent = e.label;
        if (e.own) {
          label.className = "own";
          label.title = "Your own pool";
        }
        if (e.with_txs === false) {
          const c = document.createElement("span");
          c.className = "miss";
          c.textContent = "empty job first";
          c.title = "Its first job had no transactions yet. The time is the empty job's.";
          label.append(" ", c);
        }
        const delta = document.createElement("td");
        delta.className = "num" + (e.miss ? " miss" : "");
        delta.textContent = e.miss
          ? "no job"
          : e.latency_ms === 0 ? "first" : "+" + window.peerLab.fmtMs(e.latency_ms);
        tr.append(rank, label, delta);
        t.appendChild(tr);
      }
      for (let i = 0; i < held; i++) {
        const tr = document.createElement("tr");
        tr.className = "race-held";
        tr.setAttribute("aria-hidden", "true");
        for (let c = 0; c < 3; c++) tr.appendChild(document.createElement("td")).textContent = " ";
        t.appendChild(tr);
      }
      race.appendChild(t);
    }
    return race;
  }

  // Every <details> folds in place: its summary stays, its text rolls out
  // below and back up.
  document.addEventListener("click", (ev) => {
    const summary = ev.target.closest && ev.target.closest("details > summary");
    // The panels under the peer list fold by the other script: two handlers
    // on one fold opened it and shut it again (12.11.2026).
    // So does the list of earlier blocks, which fetches before it opens.
    if (!summary || summary.closest(".panel, #blockEarlier") || ev.target.closest("a, button, input")) return;
    ev.preventDefault();
    const box = summary.parentElement;
    foldInPlace({ anchor: summary, box, open: !box.open, set: (open) => { box.open = open; } });
  });

  // The block card opens its details, and folds them shut again, with a tap
  // anywhere on it, like every other card - not only on "Details": on a
  // phone that has scrolled away by the time the reader is done, and it
  // comes back into view.
  {
    const card = $("blockCard"), box = $("blockMore");
    card.addEventListener("click", (ev) => {
      if (!card.contains(ev.target) || ev.target.closest("#blockEarlier, summary, a, button, input, select, textarea, label")) return;
      if (!$("blockWait").hidden) return; // nothing to open before the first block
      if (String(window.getSelection()).length > 0) return;
      // Inside an open fold of its own (Pools): that one shuts, as a tap in
      // any other fold does. It shut the whole Details instead, and left
      // Pools open inside it (14.11.2026).
      const inner = ev.target.closest("details");
      if (inner && inner !== box && box.contains(inner) && inner.open) {
        const own = inner.querySelector(":scope > summary");
        foldInPlace({ anchor: own, box: inner, open: false, set: (open) => { inner.open = open; } });
        return;
      }
      const summary = box.querySelector(":scope > summary");
      if (!box.open) {
        foldInPlace({ anchor: summary, box, open: true, set: (open) => { box.open = open; } });
        return;
      }
      // Its title on screen: it rolls up into it, in place. Scrolled away:
      // shut at once, and the title comes back to the top of the screen.
      if (summary.getBoundingClientRect().top >= 0) {
        foldInPlace({ anchor: summary, box, open: false, set: (open) => { box.open = open; } });
        return;
      }
      box.open = false;
      const top = card.getBoundingClientRect().top;
      if (top < 0) window.scrollBy(0, top - 8);
    });
  }

