  // All inbound peers or the top ten. Opening, what is above stays and the
  // rest rolls out below it; closing from the button at the end, the button
  // stays under the finger and the list rolls up into it. From the bar at
  // the top there is no button there to keep: the list closes, and the
  // card's head comes back to the top of the screen.
  const inboundWrap = () => document.querySelector("#group-inbound .scroll");
  const moreButton = () => document.querySelector("#group-inbound > button.more");
  function showAllInbound(all) {
    foldInPlace({ anchor: all ? inboundWrap : moreButton, box: inboundWrap, open: all, set: (o) => {
      state.showAllInbound = o;
      renderTables();
    } });
  }
  function topOnly() {
    state.showAllInbound = false;
    renderTables();
    const c = $("group-inbound");
    if (c && c.getBoundingClientRect().top < 0) c.scrollIntoView({ block: "start", behavior: glide() });
  }
  function stickOn() {
    const stick = document.querySelector("#tables .stick");
    if (!stick) return;
    const card = stick.parentElement;
    stick.classList.toggle("on", card.querySelector(".group-head").getBoundingClientRect().bottom < 0
      && card.getBoundingClientRect().bottom > 140);
  }
  window.addEventListener("scroll", stickOn, { passive: true });

  function renderTables() {
    // A row reached with the arrow keys keeps the focus through a redraw, and
    // so does the button that redrew it (a sort, "Show all").
    const focused = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.anchor;
    const focusKey = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.focusKey;
    const headFocus = document.activeElement && document.activeElement.matches(":focus-visible") ? headKey(document.activeElement) : "";
    // A panel left open for a peer that is gone must not pop open when its address comes back.
    const live = new Set(state.data.peers.map((p) => p.group + " " + p.addr));
    // An offline manual peer is a row too, and stays open like any other.
    for (const r of dashboard().offlineManual(new Set(state.data.peers.map((p) => p.addr)))) live.add("manual " + r.address);
    for (const k of state.openRows) if (!live.has(k)) state.openRows.delete(k);
    const root = $("tables");
    root.textContent = "";
    root.removeAttribute("aria-busy");
    let picksShown = false;
    const shown = new Map();
    for (const g of GROUPS) {
      const { peers, all, kindPool } = groupPeers(g);
      // A row removed or disconnected a moment ago stands where it was, as
      // it was last shown, saying so (see markLeaving in app.js).
      // Not under a filter: a slim row there would stand outside it.
      // A row with an action on its way holds its place too (11.12.2026): while
      // Remove was under way the dashboard's numbers already left the peer
      // out, the table sorted it five rows down with its panel open, and the
      // slim row then stood there - the page was moved 300 px to follow it.
      const held = (p) => dashboard().pending && dashboard().pending(p.addr) && lastShown.has(p.addr) && lastShown.get(p.addr).g === g
        ? { ...p, held: true, leftAt: lastShown.get(p.addr).i } : p;
      const rows = (state.place || state.group ? peers : peers.concat([...lastShown.values()].filter((r) => r.g === g && !peers.some((p) => p.addr === r.p.addr)
        && dashboard().leaving && dashboard().leaving(r.p.addr)).map((r) => ({ ...r.p, leaving: dashboard().leaving(r.p.addr), leftAt: r.i })))).map(held);
      const card = document.createElement("section");
      card.className = "card group-card";
      card.id = "group-" + g;
      const head = groupHead(card, g, peers, all, kindPool);
      if (head.picksShown) picksShown = true;

      if (peers.length) {
        const spread = document.createElement("p");
        spread.className = "kinds spread";
        // 📡: peers that picked your node as one of their three
        // high-bandwidth peers, counted in this group's own rows - not
        // "take blocks from you first": your node pushes to them unasked,
        // whoever else is faster.
        const fed = peers.filter((p) => p.hb_from).length;
        // How spread the connections are now: a manual peer that is away
        // holds its slot but is not counted here (11.12.2026).
        spread.textContent = [spreadText(peers.filter((p) => !p.offline)), g === "manual" ? dashboard().manualSummary() : "",
          fed ? "\ud83d\udce1 " + fed + (fed === 1 ? " gets" : " get") + " new blocks from you unasked" : ""].filter(Boolean).join(" \u00b7 ");
        card.appendChild(spread);
      }

      if (!rows.length) {
        const p = document.createElement("p");
        p.className = "empty";
        // No inbound at all is what an Umbrel node has out of the box
        // (umbrel-bitcoin: Incoming Peer Connections default to none); say
        // what brings them. Tor and I2P need no port on the router.
        // Before Core's first answer nothing is known about any group.
        p.textContent = !state.data.fetched_at ? "Loading peers\u2026"
          : state.place || state.group
          ? "None here."
          : g === "inbound" ? "No inbound peers. Turn on Incoming Peer Connections in your Bitcoin Node app (Peer Settings). Tor and I2P work without opening a port."
          : "No " + LABEL[g].toLowerCase() + " peers.";
        card.appendChild(p);
        root.appendChild(card);
        continue;
      }

      // Inbound runs to a couple of hundred rows and pushed Outbound and Manual
      // far down the page, so it shows its top ten - in the order of the
      // current sort - with a toggle for the rest. The others never get long.
      const limited = g === "inbound" && peers.length > INBOUND_LIMIT;
      orderRows(g, rows);
      rows.forEach((p, i) => shown.set(p.addr, { g, p, i }));
      const build = () => {
        card.appendChild(peerTable(g, rows, limited && !state.showAllInbound));
        if (limited) showAllButton(card, head.summary, g, peers);
      };
      // A folded group shows its head only: its table, a few hundred rows
      // for Inbound, is drawn as the group opens (unbuilt, see foldable),
      // from these same rows, and not on every refresh while nobody sees it.
      if (card.classList.contains("folded")) unbuilt.set(card, build);
      else build();
      root.appendChild(card);
    }
    lastShown = shown;
    // A second kind turned up since a name was picked: no card shows the name
    // chips any more, so the pick goes too rather than filter two kinds unseen.
    // Asked of all cards together: the pick sits in one of them, and asked of
    // each card, any other card without its chips dropped every pick the
    // moment it was made (2.5.0).
    if (state.group && !special(state.group) && !picksShown && (state.sub || state.label)) {
      state.sub = state.label = null;
      queueMicrotask(applyFilters);
    }
    for (const row of root.querySelectorAll(".one-line")) fitOneLine(row);
    fitTables();
    stickOn();
    restoreFocus(root, focused, focusKey, headFocus);
  }

  // "Brought by" in a block's details leads here: the peer's row, open, in
  // view and lit up once, whatever hid it - a filter, a folded card or the
  // inbound top ten. The open row is a history entry like any other, so
  // swiping back closes it. False when the peer is gone.
  function revealPeer(addr) {
    const p = state.data.peers.find((x) => x.addr === addr);
    if (!p) return false;
    const g = p.group;
    const key = g + " " + addr;
    if (!groupPeers(g).peers.some((x) => x.addr === addr)) {
      state.group = state.kind = state.sub = state.label = state.place = null;
    }
    if (folded.delete("group-" + g)) store.set(FOLD_KEY, JSON.stringify([...folded]));
    state.openRows.clear();
    state.openRows.add(key);
    const find = () => document.querySelector(`#tables tr[data-anchor="${CSS.escape(key)}"]`);
    applyFilters();
    if (!find() && g === "inbound") { state.showAllInbound = true; renderTables(); }
    const tr = find();
    if (!tr) return false;
    tr.scrollIntoView({ block: "center", behavior: glide() });
    tr.classList.remove("jumped");
    void tr.offsetWidth; // restart the light-up on a second click
    tr.classList.add("jumped");
    return true;
  }

  // The peers of one group as the filters leave them: `all` before any
  // filter, `kindPool` before this group's own kind filter (its chips count
  // those), `peers` what the table shows.
  function groupPeers(g) {
    let peers = state.data.peers.filter((p) => p.group === g);
    const all = peers.length;
    if (state.place) peers = peers.filter(peerMatchesPlace);
    const kindPool = peers;
    if (state.group) peers = peers.filter(matchesKind);
    // A manual peer that is not connected still holds its slot: it stands
    // in the list with the others, from what the dashboard knows of it.
    // Connected again by the time this list was asked for, though the
    // dashboard's picture is older: it stands once, as connected.
    if (g === "manual" && !state.place && !state.group) {
      const here = new Set(state.data.peers.map((p) => p.addr));
      peers = peers.concat(dashboard().offlineManual(here).filter((r) => !here.has(r.address)).map(offlinePeer));
    }
    return { peers, all, kindPool };
  }

  // The group's head: its name, the count, the chips of its kinds, and under
  // it the picks of a kind's names. Says whether those picks are shown.
  function groupHead(card, g, peers, all, kindPool) {
    let picksShown = false;
    const summary = document.createElement("div");
    summary.className = "group-head";
    const h = document.createElement("h2");
    const sw = document.createElement("span");
    sw.className = "swatch s-" + g;
    h.append(sw, LABEL[g]);
    foldable(card, h, "group-" + g);
    // The count beside the name - it picks nothing, so it is not among the
    // chips below. Those are the mix of kinds, counted before this group's
    // own kind filter, so a group the filter emptied still offers the way
    // back - and switching kinds is one click.
    const count = document.createElement("span");
    count.className = "kinds chips head-count";
    const n = document.createElement("span");
    n.className = "chip count";
    const ni = document.createElement("i");
    ni.textContent = state.place || state.group ? `${peers.length} of ${all}` : String(all);
    n.append(ni, " peers");
    count.appendChild(n);
    // Outbound and Manual are a handful of rows: no filter chips there, each
    // row says its software (11.12.2026).
    if (g === "outbound" || g === "manual") {
      summary.append(h, count);
      card.appendChild(summary);
      return { summary, picksShown };
    }
    const mix = document.createElement("span");
    mix.className = "kinds chips";
    // How many are catching up from this node right now, and what they took.
    const syncing = kindPool.filter((p) => p.sync_mb);
    let sc = null;
    // A chip that would pick every peer of the card picks nothing: left out.
    if (syncing.length && (state.group === SYNCING || (!state.group && syncing.length < kindPool.length))) {
      sc = document.createElement("button");
      sc.type = "button";
      sc.className = "chip kind-pick syncing" + (state.group === SYNCING ? " on" : "");
      const taken = `${syncing.length} syncing from this node, ${mbText(syncing.reduce((t, p) => t + p.sync_mb, 0))} of blocks taken so far`;
      sc.title = state.group === SYNCING ? "Show every kind again" : taken + " - click to show only these";
      sc.setAttribute("aria-pressed", String(state.group === SYNCING));
      const si = document.createElement("i");
      si.textContent = syncing.length;
      const ico = document.createElement("span");
      ico.className = "sync-ico";
      ico.setAttribute("aria-hidden", "true");
      ico.textContent = "\u21bb";
      sc.append(ico, si, " syncing");
      sc.addEventListener("click", () => steady(sc, () => setGroup(SYNCING)));
    }
    const forked = kindPool.filter(offChain);
    let fc = null;
    if (forked.length && (state.group === FORKED || (!state.group && forked.length < kindPool.length))) {
      fc = document.createElement("button");
      fc.type = "button";
      fc.className = "chip kind-pick forked" + (state.group === FORKED ? " on" : "");
      fc.title = state.group === FORKED ? "Show every kind again"
        : `${forked.length} not on your chain (${[...new Set(forked.map((p) => p.fork || OTHER_CHAIN))].join(", ")}) - click to show only these`;
      fc.setAttribute("aria-pressed", String(state.group === FORKED));
      const fi = document.createElement("i");
      fi.textContent = forked.length;
      fc.append(fi, " other chain");
      fc.addEventListener("click", () => steady(fc, () => setGroup(FORKED)));
    }
    // Only one group here (Outbound and Manual are often all nodes): no chip
    // for it, and its kinds, or their names, show straight away instead.
    const only = kindPool.length ? renderKindMix(mix, kindPool) : null;
    // "other chain" comes and goes as such a peer connects or leaves: at the
    // end of the row, so the kinds before it stay put (11.12.2026). "syncing"
    // does too, but is what one looks for: beside "Nodes" (24.12.2026).
    if (fc) mix.appendChild(fc);
    if (sc) {
      const nodes = mix.querySelector('[data-group="Nodes"]');
      if (nodes) nodes.after(sc); else mix.prepend(sc);
    }
    summary.append(h, count);
    if (mix.childElementCount) summary.appendChild(mix);
    card.appendChild(summary);
    const topLevel = !mix.childElementCount;
    const group = state.group && !special(state.group) ? state.group : only;
    if (group) {
      const inGroup = kindPool.filter((p) => groupOf(p.kind) === group);
      renderKindPicks(card, inGroup, group);
      // The names belong to one kind: the one picked, or the only one there is.
      const kinds = new Set(inGroup.map((p) => p.kind));
      const kind = state.kind || (kinds.size === 1 ? [...kinds][0] : null);
      if (kind) {
        picksShown = true;
        renderSubMix(card, kind, inGroup.filter((p) => p.kind === kind), group);
        renderLabelMix(card, inGroup.filter((p) => p.kind === kind), group);
      }
      if (topLevel) card.querySelector(".pool-picks")?.classList.add("top-level");
    }
    return { summary, picksShown };
  }

  // A group's rows by blocks delivered first, in place: one order for every
  // table. A header to sort by was there for each column - Operator, Place,
  // Client - and only added to a full page (21.12.2026).
  function orderRows(g, peers) {
    const col = COLS.find((c) => c.key === "first");
    peers.sort((a, b) => {
      const x = col.val(a), y = col.val(b);
      return x < y ? -1 : x > y ? 1 : 0;
    });
    // A leaving row keeps its place, not where the sort would put it now:
    // among equals it fell to the end of the group. So does a row with an
    // action on its way (held).
    const back = peers.filter((p) => p.leaving || p.held).sort((a, b) => a.leftAt - b.leftAt);
    if (back.length) {
      const rest = peers.filter((p) => !p.leaving && !p.held);
      for (const p of back) rest.splice(Math.min(p.leftAt, rest.length), 0, p);
      peers.splice(0, peers.length, ...rest);
    }
  }

  // The table of one group, its rows in order (orderRows); `top` shows only
  // the first INBOUND_LIMIT rows.
  function peerTable(g, peers, top) {
    const wrap = document.createElement("div");
    wrap.className = "scroll";
    const table = document.createElement("table");
    table.className = "peers";
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const c of COLS) {
      const th = document.createElement("th");
      th.scope = "col";
      th.className = "k-" + c.key + (c.cls ? " " + c.cls : "");
      // The most blocks first, as a reader sees the column.
      if (c.key === "first") th.setAttribute("aria-sort", "descending");
      th.textContent = c.label;
      if (c.title) th.title = c.title;
      hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);
    const tbody = document.createElement("tbody");
    for (const p of top ? peers.slice(0, INBOUND_LIMIT) : peers) peerRow(tbody, g, p);
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  // A row removed or disconnected here stays where it stood on screen, slim,
  // and the card with it (11.12.2026: it came to stand where its button was
  // tapped, and with each removal the card jumped up to 433 px - deleting
  // several, the reader lost their place). The next row stands right below.
  // A reader who scrolled by hand since the tap keeps their own place; the
  // page's own scrolling (scroll anchoring as the panel closes) does not count.
  function placeLeaving() {
    const pl = dashboard().leavingPlace && dashboard().leavingPlace(false);
    if (!pl) return;
    if (dashboard().scrolledSince && dashboard().scrolledSince(pl.at)) { dashboard().leavingPlace(true); return; }
    const tr = [...document.querySelectorAll("#tables tr.leaving")].find((t) => t.dataset.anchor.endsWith(" " + pl.address));
    if (!tr) return;
    dashboard().leavingPlace(true);
    const d = tr.getBoundingClientRect().top - pl.top;
    if (Math.abs(d) >= 1) window.scrollBy(0, d);
  }

  // The rows of the last drawing, by address: what a leaving row looks like.
  let lastShown = new Map();

  // One peer's row, and its open detail below it if it was left open.
  function peerRow(tbody, g, p) {
    const tr = document.createElement("tr");
    tr.dataset.anchor = g + " " + p.addr;
    if (p.leaving) {
      // Closed and slim: the address and what happened to it.
      tr.className = "leaving" + (dashboard().leavingOut && dashboard().leavingOut(p.addr) ? " out" : "");
      const td = document.createElement("td");
      td.colSpan = COLS.length;
      td.className = "leave-cell";
      const div = document.createElement("div");
      div.className = "leave";
      const a = document.createElement("span");
      a.textContent = HIDDEN[p.network] ? HIDDEN[p.network].via : p.addr;
      div.append(a, " \u00b7 " + p.leaving);
      td.appendChild(div);
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    // The peer that brought the newest block, for as long as the star
    // is up - one rule for "just delivered", in the row and on the map.
    if (deliveredNow.has(p.addr)) tr.className = "delivered-now";
    // A peer that has brought this node a block, at least once (by IP when inbound, like its "× first"): its address in green, also on an orange row.
    if (hasDelivered(p) || deliveredNow.has(p.addr)) tr.classList.add("delivered-ever");
    if (neverFirst(p) || p.offline) tr.classList.add("weak");
    for (const c of COLS) {
      const td = document.createElement("td");
      if (c.cls) td.className = c.cls;
      td.classList.add("k-" + c.key);
      td.dataset.label = c.label;
      if (c.cell) {
        c.cell(td, p);
      } else {
        const text = c.show ? c.show(p) : c.val(p);
        td.textContent = text === "" ? "–" : text;
        if (text === "") td.classList.add("dim");
      }
      tr.appendChild(td);
    }
    const rowKey = g + " " + p.addr;
    if (arrivedAt.has(rowKey)) tr.classList.add("arrived");
    const reopen = state.openRows.has(rowKey);
    if (reopen) {
      tr.classList.add("open");
      tr.querySelector(".chev")?.setAttribute("aria-expanded", "true");
    }
    // With a mouse, the row's place lights up on the map.
    tr.addEventListener("mouseenter", () => hoverPlace(p, true));
    tr.addEventListener("mouseleave", () => hoverPlace(p, false));
    tr.tabIndex = -1;
    tr.addEventListener("click", (ev) => {
      // Links and buttons keep doing their own thing; so does selecting text.
      if (ev.target.closest("a, button, input, select, textarea") && !ev.target.closest(".chev")) return;
      if (String(window.getSelection()).length > 0) return;
      toggleDetail(tr, p, rowKey);
    });
    tbody.appendChild(tr);
    if (reopen) tbody.appendChild(detailRow(tr, p, rowKey));
  }

  // Inbound's "Show all", and with the whole list open the bar that rides
  // along at the top of the screen.
  function showAllButton(card, summary, g, peers) {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "more";
    more.dataset.focusKey = "more " + g;
    more.textContent = state.showAllInbound ? `Show top ${INBOUND_LIMIT} only` : `Show all ${peers.length}`;
    more.addEventListener("click", () => showAllInbound(!state.showAllInbound));
    card.appendChild(more);
    // The whole list open: its name and the way back to the top ten ride
    // along at the top of the screen once the head has scrolled away, so
    // nobody has to scroll to the end to close it.
    if (state.showAllInbound) {
      const stick = document.createElement("div");
      stick.className = "stick";
      const bar = document.createElement("div");
      const name = document.createElement("span");
      const ssw = document.createElement("span");
      ssw.className = "swatch s-" + g;
      name.append(ssw, `${LABEL[g]} · ${peers.length}`);
      const back = document.createElement("button");
      back.type = "button";
      back.className = "btn";
      back.textContent = `Top ${INBOUND_LIMIT}`;
      back.addEventListener("click", topOnly);
      bar.append(name, back);
      stick.appendChild(bar);
      summary.after(stick);
    }
  }

  // A card's title and its chips are drawn anew each time: known again by
  // their card and their words, without the count (keyboard focus only).
  const headKey = (el) => {
    const card = el && el.closest && el.closest(".group-card");
    if (!card || !el.matches("h2, h2 *, .kind-pick")) return "";
    const words = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(" ");
    return `${card.id} ${el.tagName} ${words}`;
  };
  function restoreFocus(root, focused, focusKey, head) {
    if (head) {
      const back = [...root.querySelectorAll(".group-card h2, .group-card h2 *, .group-card .kind-pick")].find((el) => !el.hidden && headKey(el) === head);
      if (back) back.focus({ preventScroll: true });
    } else if (focused) {
      const back = root.querySelector(`tr[data-anchor="${CSS.escape(focused)}"]`);
      if (back) back.focus({ preventScroll: true });
    } else if (focusKey) {
      const back = root.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`);
      if (back) back.focus({ preventScroll: true });
    }
  }

  // A table that does not fit its card turns each row into a small card of
  // its own (see .scroll.cards in style.css) instead of scrolling sideways:
  // every value stays, below each other rather than beside. Decided by
  // measuring, not by a fixed screen width - the columns are as wide as
  // their content, and a closed group has no width to measure until it opens.
  // All groups switch together: one group as cards and the next as a table
  // looked like two different pages.
  // Measuring takes the cards away for a moment, and on a phone the page is
  // then far shorter: Safari clamps the scroll position to it and keeps it
  // there, so a reader far down was thrown up on every refresh. The position
  // is put back before anything is painted.
  //
  // Before that, a tight table gives up what matters least, a step at a time
  // (see [data-drops] in style.css): Connected, then Ping, then Net. The
  // first steps are also taken when the tables would fit but the kind's text
  // would be cut. From CARD_LEVEL on (it would lose its net and First/Blocks)
  // the peers become cards, so the fourth step - Operator - is never shown as
  // a table. The address always stays.
  const DROP_LEVELS = 4, KIND_LEVEL = 3, CARD_LEVEL = 3;
  // The columns hold still between refreshes (14.11.2026: every ten seconds
  // a peer with a longer name came or went, and every column of all three
  // tables moved, wider or narrower). They are measured anew only when the
  // reader changes something: the page's width, a filter, a group opened or
  // closed. Between those a longer text is cut, whole on hover, until then.
  // Held both ways: a table that gave up a column, or became cards, for a
  // long text stays so until then too - a column coming back is a jump as well.
  // The card's own width, not the window's: a scrollbar that comes and goes
  // changes the one and not the other.
  let held = null;
  const cardWidth = (wraps) => (wraps.find((w) => w.querySelector("table.peers")?.offsetWidth) || wraps[0] || {}).clientWidth || 0;
  const layoutKey = (wraps) => [cardWidth(wraps), JSON.stringify([state.group, state.sub, state.label, state.place && state.place.key]),
    wraps.map((w) => (w.querySelector("table.peers")?.offsetWidth ? 1 : 0)).join("")].join("|");
  function reuseLayout(wraps, key) {
    if (!held || held.key !== key) return false;
    const tables = wraps.map((w) => w.querySelector("table.peers")).filter((t) => t && t.offsetWidth);
    for (const w of wraps) { w.dataset.drops = String(held.level); w.classList.toggle("cards", held.cards); }
    if (held.cards) return true;
    for (const t of tables) {
      const cells = [...t.tHead.rows[0].cells];
      if (cells.some((th) => !held.widths.has(colKey(th)))) return false;
      cells.forEach((th) => { th.style.width = held.widths.get(colKey(th)) + "px"; });
      t.classList.add("aligned");
    }
    // Whatever was missed above: a table past its card is measured anew.
    return !overflows(wraps);
  }
  function fitTables() {
    const y = window.scrollY;
    const wraps = [...document.querySelectorAll("#tables .scroll")];
    const key = layoutKey(wraps);
    // A second reason never decides which columns go: measured with the first
    // alone, and put back below where it fits whole.
    const seconds = [...document.querySelectorAll("#tables [data-one]")];
    for (const e of seconds) e.textContent = e.dataset.one;
    const unalign = () => { for (const w of wraps) w.querySelector("table.peers")?.classList.remove("aligned"); };
    if (reuseLayout(wraps, key)) {
      finishFit(wraps, held.cards, seconds);
      if (window.scrollY !== y) window.scrollTo(0, y);
      return;
    }
    for (const w of wraps) w.classList.remove("cards");
    // Tight when the shared widths (alignColumns) together are wider than
    // the card. Each table is measured there too; asking whether one table
    // overflows on its own counted Kind at its full length again.
    const tight = () => {
      unalign();
      return sharedTooWide(wraps);
    };
    let level = 0;
    for (; ; level++) {
      for (const w of wraps) w.dataset.drops = String(level);
      if (level === DROP_LEVELS) break;
      if (tight()) continue;
      // The sum above is a forecast. What the laid-out table really needs
      // decides: a forecast a few pixels short let Crawler and Core 22.x
      // run 2-3px past the card at 960px.
      alignColumns(wraps);
      if (overflows(wraps)) continue;
      if (level < KIND_LEVEL && kindCut(wraps)) continue;
      break;
    }
    let cards = level === DROP_LEVELS && tight();
    if (!cards) {
      alignColumns(wraps);
      cards = level === DROP_LEVELS && overflows(wraps);
      if (cards) unalign();
    }
    // Cards come as soon as a table would lose its net and First/Blocks
    // (CARD_LEVEL): a card that wide shows more than the three columns left
    // (12.11.2026).
    if (level >= CARD_LEVEL && !cards) { cards = true; unalign(); }
    for (const w of wraps) w.classList.toggle("cards", cards);
    const first = wraps.map((w) => w.querySelector("table.peers")).find((t) => t && t.offsetWidth);
    held = { key, level, cards, widths: new Map(first && !cards ? [...first.tHead.rows[0].cells].map((th) => [colKey(th), parseFloat(th.style.width) || 0]) : []) };
    finishFit(wraps, cards, seconds);
    if (window.scrollY !== y) window.scrollTo(0, y);
  }
  // Each step below writes to every row, then reads every row, then writes
  // again, rather than row by row: a read after a write lays the page out
  // anew, and row by row that was once or twice per row. The rows do not
  // reach into each other (each its own card, or a fixed-layout table row),
  // and each row is read in the same state as before, so the outcome is the
  // same.
  function finishFit(wraps, cards, seconds) {
    // A second reason only where it fits whole, never cut short (09.11.2026):
    // on a card its own line, in the wide list the grey line it sits in.
    for (const e of seconds) e.textContent = e.dataset.full;
    const cut = seconds.filter((e) => {
      const box = e.closest("small") || e;
      return box.scrollWidth > box.clientWidth + 1;
    });
    for (const e of cut) e.textContent = e.dataset.one;
    // A phone puts the kind beside the place. Reserve its actual width,
    // including either or both relay marks, instead of a fixed pill-sized gap.
    const rows = wraps.flatMap((w) => [...w.querySelectorAll("tr[data-anchor]")]);
    const heads = rows.map((row) => row.querySelector(".kind-head"));
    const space = heads.map((head) => (cards && head ? Math.ceil(head.getBoundingClientRect().width) + 12 + "px" : ""));
    rows.forEach((row, i) => {
      if (space[i]) row.style.setProperty("--kind-space", space[i]);
      else row.style.removeProperty("--kind-space");
      row.style.removeProperty("--addr-max");
    });
    // "82× first" under the pill: the address line beneath gives way only
    // as far as it would run into it, 8px short of it.
    // A width it may not pass, not padding: a line as wide as its text
    // only grew by the padding and still ran into it.
    const limit = rows.map((row, i) => {
      const bar = cards && heads[i] && heads[i].querySelector(".kind-first");
      const addr = bar && row.querySelector("td.k-peer .who-text > small");
      if (!addr) return "";
      const box = addr.getBoundingClientRect();
      const stop = bar.getBoundingClientRect().left - 8;
      return Math.min(box.left + addr.scrollWidth, box.right) > stop ? Math.floor(stop - box.left) + "px" : "";
    });
    rows.forEach((row, i) => { if (limit[i]) row.style.setProperty("--addr-max", limit[i]); });
  }
  const overflows = (wraps) => wraps.some((w) => w.clientWidth && w.scrollWidth > w.clientWidth + 1);
  const kindCut = (wraps) => wraps.some((w) =>
    [...w.querySelectorAll("td.k-kind small.ua")].some((e) => e.offsetWidth && e.scrollWidth > e.clientWidth + 1));

  // Inbound, Outbound and Manual have the same columns, and each table sized
  // them to its own content: Operator, Kind, Net and Ping stood in a
  // different place in every group, so the page read as three. Each column
  // now gets the widest of the three natural widths, the same in every
  // table, and fixed layout spreads the rest of the card's width the same way
  // in each. A closed group has no width to measure and is left out until it
  // opens (the toggle listener runs this again).
  const colKey = (th) => [...th.classList].find((c) => c.startsWith("k-")) || String(th.cellIndex);
  function sharedWidths(wraps) {
    const tables = wraps.map((w) => w.querySelector("table.peers")).filter((t) => t && t.offsetWidth);
    const widths = new Map();
    for (const t of tables) {
      t.classList.add("measure");
      for (const th of t.tHead.rows[0].cells) th.style.width = "";
    }
    for (const t of tables) {
      for (const th of t.tHead.rows[0].cells) {
        widths.set(colKey(th), Math.max(widths.get(colKey(th)) || 0, th.getBoundingClientRect().width));
      }
      t.classList.remove("measure");
    }
    return { tables, widths };
  }
  // For the question whether columns must go, Kind counts as wide as an
  // ordinary entry needs (a pill and a line of what Core saw): one long text
  // among two hundred peers took Operator, Net, Ping and Connected away from
  // all three tables and left Outbound and Manual mostly empty. A longer
  // text is cut and shown whole on hover.
  const KIND_MIN = 200;
  function sharedTooWide(wraps) {
    const { tables, widths } = sharedWidths(wraps);
    let sum = 0;
    // alignColumns never gives Kind less than KIND_MIN, so that is what it
    // counts here too: a short kind (a filter showing only the reason line)
    // passed as fitting and then pushed the table past the card's edge.
    // The others are rounded up the way alignColumns rounds them.
    for (const [k, v] of widths) sum += k === "k-kind" ? KIND_MIN : Math.ceil(v);
    return tables.some((t) => sum > t.parentElement.clientWidth + 1);
  }
  // Kind gets what it needs - cut, and whole on hover, only when there is
  // truly no room - and what the card has left over is shared by every
  // column in proportion to its width. Kind used to take all of it, which was
  // right while it carried the peer's own name; without that it stood half
  // empty across a wide screen (28.10.2026).
  function alignColumns(wraps) {
    const { tables, widths } = sharedWidths(wraps);
    let others = 0;
    for (const [k, v] of widths) if (k !== "k-kind") others += Math.ceil(v);
    for (const t of tables) {
      const spare = t.parentElement.clientWidth - others;
      const kind = Math.max(KIND_MIN, Math.min(spare, Math.ceil(widths.get("k-kind") || 0)));
      const total = others + kind;
      const grow = spare > kind ? (t.parentElement.clientWidth) / total : 1;
      let used = 0;
      const cells = [...t.tHead.rows[0].cells];
      // The last one on screen: the rounding given to a hidden column was
      // spread over the others, but not while a peer was open - its columns
      // stood 1-3px off the other tables' (22.12.2026).
      const last = cells.findLastIndex((th) => widths.get(colKey(th)) > 0);
      cells.forEach((th, i) => {
        const k = colKey(th);
        const base = k === "k-kind" ? (spare > kind ? kind : Math.max(KIND_MIN, spare)) : Math.ceil(widths.get(k));
        // It takes the rounding, so the row ends at the card's edge.
        const w = i === last && grow > 1 ? t.parentElement.clientWidth - used : Math.floor(base * grow);
        used += w;
        th.style.width = w + "px";
      });
      t.classList.add("aligned");
    }
  }
  let fitTimer = null;
  // Only a change of width can change whether the tables fit; on an iPhone the
  // height changes all the time while Safari's toolbar shrinks and grows.
  let fitWidth = window.innerWidth;
  window.addEventListener("resize", () => {
    if (window.innerWidth === fitWidth) return;
    fitWidth = window.innerWidth;
    clearTimeout(fitTimer); fitTimer = setTimeout(fitTables, 100);
  });
  // Only a fold of the tables, or one around them, can change what fits: the
  // dashboard's own folds (Pools, Details) were measuring all tables again
  // after every refresh (review 16.12.2026).
  document.addEventListener("toggle", (e) => {
    const tables = document.getElementById("tables");
    if (tables && e.target instanceof Element && (e.target.contains(tables) || tables.contains(e.target))) fitTables();
  }, true);


  // ---------- start ----------
  setupPanZoom();
  // Asked again until it is there: a page opened while the app restarts (an
  // update) kept the message, and no map, until it was reloaded (22.12.2026).
  const WORLD_RETRY_MS = 10_000;
  function startWorld() {
    loadWorld()
      .then(() => {
        if (state.worldError) { state.worldError = ""; refresh(); }
        if (state.data) renderMarkers();
      })
      .catch((e) => {
        state.worldError = "The world map could not be loaded: " + e.message;
        showError(state.worldError);
        // Loaded but not drawn is no matter of asking again.
        if (!state.world) setTimeout(startWorld, WORLD_RETRY_MS);
      });
  }
  startWorld();
  startTicker();
  refresh();
  // A link to a section (#group-manual, #slot-fill): the browser looks for
  // it before the tables are drawn and stays at the top, so the page goes
  // there once they are.
  if (location.hash.length > 1) {
    let id = location.hash.slice(1);
    try { id = decodeURIComponent(id); } catch { /* a broken escape: taken as it stands */ }
    const wait = setInterval(() => {
      const el = document.getElementById(id);
      if (!el || !document.querySelector("#tables:not([aria-busy]) > .group-card")) return;
      clearInterval(wait);
      requestAnimationFrame(() => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 8));
    }, 200);
    setTimeout(() => clearInterval(wait), 15000);
  }
