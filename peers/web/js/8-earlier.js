  // ---------- the blocks before the newest ----------
  //
  // "Earlier blocks" in the block card (28.12.2026): the last seven days, one
  // line per day, its blocks under it, and under a block what "Details" says
  // of the newest one. The dashboard keeps every block; the list is asked for
  // when it is opened and again with each new block while it stays open.
  const EARLIER_DAYS = 7;
  const EARLIER_ROWS = 8;
  const earlierBox = $("blockEarlier");
  // Which newest block the list was fetched under; "" when it was not.
  const earlier = { rows: [], under: "", busy: null, days: new Map(), items: new Map() };

  const elem = (tag, cls, ...children) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    e.append(...children);
    return e;
  };
  const dashboardGet = async (path) => {
    const r = await fetch(path, { cache: "no-store", signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.json();
  };

  const midnight = (daysAgo) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo).getTime(); };
  const newestBlock = () => (state.data && state.data.last_block) || null;

  // One fetch at a time; a block that lands meanwhile is asked for after it.
  function loadEarlier() {
    if (earlier.busy) return earlier.busy;
    const under = (newestBlock() || {}).hash || "";
    earlier.busy = dashboardGet("api/blocks/earlier?since=" + midnight(EARLIER_DAYS - 1))
      .then((rows) => { earlier.rows = rows; earlier.under = under; })
      .finally(() => { earlier.busy = null; });
    return earlier.busy;
  }

  // Called with every redraw of the card.
  function followEarlier(b) {
    if (!earlierBox) return;
    earlierBox.hidden = false;
    if (!earlierBox.open || !b || b.hash === earlier.under || earlier.busy || document.hidden) return;
    // Not reached: the next redraw asks again, ten seconds later.
    loadEarlier().then(() => holdingRow(drawEarlier), () => {});
  }

  // A block added on top moves the ones below down a line. What the reader is
  // at stays where it is on screen: an open block, or - with the head of the
  // list scrolled away - the first line in view, or the card after the list
  // when all of it is above: left to the page's own place-keeping, Safari drew
  // a frame a line too low first (29.12.2026). With the head in view the new
  // block simply comes in under it.
  function holdingRow(draw) {
    takeSecondHold();
    const head = earlierBox.querySelector(".eb-day > summary");
    const at = readerBlock() || (head && head.getBoundingClientRect().bottom < 0 ? $("mapCard") : null);
    const top = at && at.getBoundingClientRect().top;
    draw();
    if (!at || !at.isConnected) return;
    const moved = at.getBoundingClientRect().top - top;
    if (Math.abs(moved) >= 1) window.scrollBy(0, moved);
  }

  // The listed block the reader is at. A refresh holds it too (3-render.js
  // readAnchor): the newest block's lines above can wrap differently.
  function readerBlock() {
    if (!earlierBox || !earlierBox.open) return null;
    const onScreen = (el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.bottom > 0 && r.top < window.innerHeight; };
    const rows = [...earlierBox.querySelectorAll(".eb-row")];
    const head = earlierBox.querySelector(".eb-day > summary");
    return rows.find((el) => el.open && onScreen(el))
      || (head && head.getBoundingClientRect().bottom < 0 && rows.find(onScreen)) || null;
  }

  window.peerLab.readerBlock = readerBlock;

  const groupDot = (g) => elem("i", "eb-dot" + (g ? " " + g : ""));
  function placeName(r) {
    if (r.network) return HIDDEN_FLAG[r.network] + " " + netLabel(r.network);
    return r.country ? flagOf(r.country) + " " + regionName(r.country) : "Unknown place";
  }

  function fillRow(summary, r) {
    const time = elem("span", "eb-time", new Date(r.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }));
    const height = elem("span", "eb-height", r.height ? r.height.toLocaleString("en-US") : "\u2013");
    const pool = elem("span", "eb-pool" + (r.pool || !r.poolTag ? "" : " raw"), r.pool || (r.poolTag ? `"${r.poolTag}"` : "Unknown"));
    fit(pool, pool.textContent);
    const from = r.credited ? elem("span", "eb-from", groupDot(r.group), placeName(r)) : elem("span", "eb-from miss", "nobody credited");
    const size = r.missingBytes >= 1000 ? kB(r.missingBytes) : "<\u00a01\u00a0kB"; // in a sentence: "under 1 kB"
    const missing = elem("span", "eb-missing", r.recon === "asked" ? size + " missing" : "");
    summary.replaceChildren(time, height, pool, from, missing);
  }

  // The same element for the same block for as long as it is listed, so what
  // the reader opened stays open when a block is added above it.
  function rowFor(r) {
    let it = earlier.items.get(r.id);
    const key = JSON.stringify(r);
    if (!it) {
      const summary = document.createElement("summary");
      const more = elem("div", "eb-more");
      it = { el: elem("details", "eb-row", summary, more), summary, more, id: r.id, block: null, key: "" };
      it.el.earlierRow = it;
      earlier.items.set(r.id, it);
    }
    if (it.key !== key) { it.key = key; fillRow(it.summary, r); }
    return it;
  }

  // The dashboard's reply in the shape the card's own drawing reads (the
  // peers service turns the newest block into it, peers/dashboard.go).
  function asCardBlock(d) {
    const s = d.stratum;
    return {
      hash: d.hash, height: d.height, pool: d.pool || "", pool_name: d.poolName || "", pool_tag: d.poolTag || "", pool_source: d.poolSource || "",
      first_peers: d.firstPeers || [], first_count: d.firstCount, first_ping_ms: d.firstPingMs, first_hb: d.firstHb,
      template_tx: d.templateTx, recon: d.recon || "", recon_missing_bytes: d.reconMissingBytes, block_size: d.blockSize,
      stratum: s && {
        core_ms: s.createdAt > 0 ? d.detectedAt - s.createdAt : null,
        entries: s.entries.map((e) => ({ label: e.label, own: e.own, local: e.local, latency_ms: e.latencyMs, rank: e.rank, miss: e.miss, with_txs: e.withTxs })),
      },
    };
  }

  // What "Details" shows of the newest block: the route, how Core rebuilt it
  // and the pools. Drawn with the row open, because the route needs its width.
  function drawBlock(it) {
    const b = it.block;
    if (!b) return;
    const route = elem("div", "block-route"), recon = elem("div", "block-recon"), body = elem("div", "block-body");
    const old = it.more.querySelector(".pool-fold");
    it.more.replaceChildren(route, recon, body);
    const stops = routeStops(b);
    route.hidden = !stops;
    if (stops) renderRoute(route, b, stops.filter((s) => s.kind !== "win"), { view: "block", canSwitch: false });
    renderRecon(recon, b, null, { tip: false });
    const pools = poolFold(b, 0);
    pools.open = old ? old.open : ((b.stratum && b.stratum.entries) || []).length <= 4;
    body.appendChild(pools);
    it.width = window.innerWidth;
  }

  function dayTitle(at) {
    const d = new Date(at).toDateString();
    if (d === new Date().toDateString()) return "Today";
    if (d === new Date(midnight(1)).toDateString()) return "Yesterday";
    return new Date(at).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  }

  // Puts `want` into the box in that order and moves nothing that is already
  // in its place: an element taken out and put back loses the focus.
  function arrange(box, want) {
    const keep = new Set(want);
    for (const c of [...box.children]) if (!keep.has(c)) c.remove();
    want.forEach((el, i) => { if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null); });
  }

  // groups: the ones that brought a block on any of the days. Each has its
  // place in every day's line, empty where it has none, so the numbers stand
  // under each other. The words can go on a phone (design.css).
  function drawDay(key, rows, first, groups) {
    let day = earlier.days.get(key);
    if (!day) {
      const summary = document.createElement("summary");
      const list = elem("div", "eb-list");
      const more = elem("button", "secondary eb-all");
      more.type = "button";
      day = { el: elem("details", "eb-day", summary, list, more), summary, list, more, all: false };
      day.el.open = first;
      more.addEventListener("click", () => {
        const all = !day.all;
        window.peerLab.foldInPlace({ anchor: all ? day.list : more, box: day.list, open: all, set: (v) => { day.all = v; drawEarlier(); } });
      });
      earlier.days.set(key, day);
    }
    const asked = rows.filter((r) => r.recon === "asked").length;
    const counts = elem("span", "eb-counts");
    for (const g of groups) {
      const n = rows.filter((r) => r.group === g).length;
      counts.append(n ? elem("span", "", groupDot(g), String(n), elem("span", "eb-word", " " + g)) : elem("span", "eb-empty"));
    }
    counts.append(elem("span", "eb-asked", `${asked} with missing tx`));
    const text = [dayTitle(rows[0].at), String(rows.length), rows.length === 1 ? " block" : " blocks"];
    const now = text.join() + groups.join() + counts.textContent;
    if (day.now !== now) {
      day.now = now;
      day.summary.replaceChildren(elem("b", "", text[0]), elem("span", "eb-n", text[1], elem("span", "eb-word", text[2])), counts);
    }
    // A block the reader has open is not pushed off the end by newer ones.
    const lastOpen = rows.findLastIndex ? rows.findLastIndex((r) => earlier.items.get(r.id)?.el.open) : -1;
    const shown = day.all ? rows : rows.slice(0, Math.max(EARLIER_ROWS, lastOpen + 1));
    arrange(day.list, shown.map((r) => rowFor(r).el));
    day.more.hidden = rows.length <= EARLIER_ROWS;
    day.more.textContent = day.all ? `Show latest ${EARLIER_ROWS} only` : `Show all ${rows.length}`;
    return day.el;
  }

  function drawEarlier() {
    const box = $("earlierDays");
    // The newest block has the card above to itself.
    const newest = newestBlock();
    const top = newest && newest.height;
    const from = midnight(EARLIER_DAYS - 1);
    const rows = earlier.rows.filter((r) => r.at >= from && (!top || r.height == null || r.height < top));
    const days = new Map();
    for (const r of rows) {
      const key = new Date(r.at).toDateString();
      if (!days.has(key)) days.set(key, []);
      days.get(key).push(r);
    }
    const ids = new Set(rows.map((r) => r.id));
    for (const id of earlier.items.keys()) if (!ids.has(id)) earlier.items.delete(id);
    for (const key of earlier.days.keys()) if (!days.has(key)) earlier.days.delete(key);
    if (!days.size) { box.replaceChildren(elem("p", "eb-none", "No blocks yet.")); return; }
    const groups = ["manual", "inbound", "outbound"].filter((g) => rows.some((r) => r.group === g));
    box.classList.toggle("three", groups.length === 3);
    let i = 0;
    arrange(box, [...days].map(([key, list]) => drawDay(key, list, i++ === 0, groups)));
  }

  // Shut with its title scrolled away: at once, and the title comes back to
  // the top of the screen, as the card's own details do.
  function shutFold(box) {
    const summary = box.querySelector(":scope > summary");
    if (summary.getBoundingClientRect().top >= 0) {
      window.peerLab.foldInPlace({ anchor: summary, box, open: false, set: (open) => { box.open = open; } });
      return;
    }
    box.open = false;
    window.scrollBy(0, summary.getBoundingClientRect().top - 8);
  }

  async function openFold(box) {
    if (box.dataset.opening) return; // a second tap while the first still asks
    const it = box.earlierRow;
    box.dataset.opening = "1";
    try {
      // Asked anew each time: a race can be written after the block.
      if (it) it.block = asCardBlock(await dashboardGet("api/blocks/detail?id=" + it.id));
      else if (box === earlierBox) {
        if (!earlier.under || earlier.under !== (newestBlock() || {}).hash) await loadEarlier();
        drawEarlier();
      }
    } catch (e) {
      showError("Block list not reachable: " + e.message);
      return;
    } finally {
      delete box.dataset.opening;
    }
    window.peerLab.foldInPlace({
      anchor: box.querySelector(":scope > summary"), box, open: true,
      set: (open) => { box.open = open; if (open && it) drawBlock(it); },
    });
  }

  if (earlierBox) {
    earlierBox.addEventListener("click", (ev) => {
      if (ev.target.closest("a, button, input")) return;
      const summary = ev.target.closest("summary");
      if (summary) {
        ev.preventDefault();
        const box = summary.parentElement;
        if (box.open) shutFold(box);
        else openFold(box);
        return;
      }
      // A tap inside an open block, or its pools, shuts that one.
      if (String(window.getSelection()).length > 0) return;
      const inner = ev.target.closest("details");
      if (inner && inner.matches(".eb-row, .pool-fold")) shutFold(inner);
    });
    // The route is drawn to the width it has.
    let redraw = 0;
    window.addEventListener("resize", () => {
      clearTimeout(redraw);
      redraw = setTimeout(() => {
        for (const it of earlier.items.values()) if (it.el.open && it.el.isConnected && it.width !== window.innerWidth) drawBlock(it);
      }, 150);
    });
  }
