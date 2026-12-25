# Changelog

## 1.6.0 – 2026-12-25

- Find your fastest pool: when the test is done, the result gets a card of its own and your race is back right away. Stopping a running test asks first. "Remove result" clears the test result and leaves your pools as they are. With several local pools, the fastest one is the yardstick.
- Block route: a pool that gets its job from Bitcoin Core over IPC sits right beside Core. Bassin's IPC or ZMQ tag comes from its own log.
- Stratum Race: a pool alone in a race no longer wins it, so some wins and averages change. The folded pool table always shows five rows.
- Peer detail: how often a peer brought new transactions, and when last.
- Peer tables: always sorted by blocks delivered first.
- Slot Fill: pauses while the internet is away, and your manual peers keep their slots.
- blockmintxfee advice: "you already have the best setting" where a higher one would not help.
- Inbound: says how to get inbound peers; Tor and I2P work without an open port.
- Phone: a tap on a mark (⚡ 📡 ★ …) explains it; larger tap areas.
- Faster: a reload fetches only what changed, and the database takes less space.
- Pools: Hashora and LEPool gone, Solo100 and SoloPool.fr listed as solo. Seven more that send no work are gone. DownUnderPool moves to its new port by itself and is listed as shared. 198 pools.
- Peers: BLVM, btc-listener, the min-btc-node wallet and rbitcoin.space's crawler named. A word in a node's comment no longer changes what it is. Fewer peers are called Disguised just for staying quiet.
- Fixes: the page is fresh again after a long time in the background, the peer list no longer gets stuck on "Loading peers…" or "busy", and the foot of the page stays put in Safari 26.
- Tor exits as of 25 December 2026.

## 1.5.0 – 2026-12-14

- New card "Your node for the network": how many nodes synced from yours, to how many peers it brings new blocks among the first, and to how many pool nodes it pushes a block you find.
- blockmintxfee advice: worked out from the mempool a few minutes after a block, and only when it beats chance.
- Block template: read only after your own pool has its job.
- Block route: one own pool again, each stretch with its own typical time.
- Pools test: groups of even size; "empty job first" judged on a pool's ten test blocks.
- Pools: CKPool Germany and France instead of "EU CKPool"; a ticked EU CKPool becomes France and keeps its numbers. 207 pools.
- Peers: Zig SoloPool and Luxor's "PPLNS" tag named.
- Fixes: adding a peer by hand keeps its live connection; Slot Fill and races more careful; the page no longer moves by itself.
- Operators as of 11 December 2026, Tor exits as of 13 December, locations as of 1 December.

## 1.4.0 – 2026-12-11

- Pools test: a switch between the fastest 5 and the fastest 5 without "empty". The final always holds at least 5 pools without an empty job first, so both are measured head to head. "Use the top 5" takes the five shown.
- Peers: more programs named, among them the vTorrent NG wallet, Eloipool, old relay networks and KIT's monitoring. An IP's blocks add up only over the same software.
- Traffic: how many nodes synced from yours, and how many GB of blocks they took.
- Pools: an "SV2" tag where the operator also offers Stratum V2. 206 pools in the list.
- blockmintxfee advice: only rates above today's setting; says what the time saved is worked out from.
- Peer list: pool nodes have a filter of their own, beside the nodes. Outbound and Manual show no filters; providers and countries count connected peers only.
- Pools test: the page's five are the button's; a page still showing an older test says so.
- New look: one style across the page – cards, labels and buttons alike, the top as one row of figures. The blockmintxfee advice and the pools test's final use the room of a wide screen.
- Every card is folded the first time the page opens, once per device.
- Operators as of 11 December 2026, Tor exits as of 11 December, locations as of 1 December.

## 1.3.0 – 2026-12-09

- Pools test: "Use the top 5" puts the fastest pools into your race, in place of the public pools you raced before. Until you press it, your earlier pools race again as soon as the test ends.
- Pools test: the whole ranking as a table with foldable rows. A pool is ranked by how far behind the first job it was, on the blocks it answered; one that answered fewer than 8 of 10 is listed last.
- Pools: a pool whose first jobs mostly have no transactions is tagged "empty job first" in the pool list; the block view uses the same words (before: "coinbase only").
- Pools: the blockmintxfee numbers read more clearly, on a phone too.
- Stratum Race: 200 pools in the list.
- Block view: the Compact block note says when a larger blockreconstructionextratxn helps and that it costs memory. A request with no answer reads "unclear".
- Peers: "/Satoshi/" and "/Satoshi:" without a version number show as Disguised. BTCSniper and mempool-observer are named; the Brno address is now described as a likely monitor, as 0xB10C reports.
- Peer data can only be read through Umbrel's own proxy or with the app's token. Less memory use.
- Operators and Tor exits as of 9 December 2026, locations as of 1 December.

## 1.2.0 – 2026-12-04

- Stratum Race: "Find your fastest pool" tries every pool in the list from your own connection, 15 at a time for 10 blocks each. The fastest 15 then race 10 more blocks head to head. A full run takes about a day.
- Stratum Race: 197 pools in the list, up from 128. A pool on this Umbrel or your home network shows in orange with a "local" tag; a relay says whose jobs it passes on.
- Pools: once Peer Lab has about 50 blocks of measurements, it says whether a higher blockmintxfee would pay off for the pool app on this Umbrel – the time it saves against the fees it leaves out, with every number in a fold. Bassin over IPC included.
- Block view: a pool whose first job had no transactions yet is marked "coinbase only".
- Peers: an unknown peer that takes blocks without headers or asks for filters says so. bitmirror's crawler and c2pool-btc are named.
- Safari on iPhone keeps your place while the page updates.
- Each Bitcoin network keeps its own database. Per-peer rows of blocks older than 90 days are deleted; who was first and every count stay.
- Fewer calls to Bitcoin Core. A slow database or a hanging read no longer holds up the page or a race.

## 1.1.0 – 2026-11-28

- Stratum Race: choose from 128 public pools, solo and shared, from 25 countries; up to 20 race at once. Tabs for Racing, All, Solo and Shared, with search and a country filter. Tap a pool's tag to see what solo, shared and routed mean. A new install starts with none ticked; an existing one keeps its pools.
- Stratum Race: the block card shows the race pool by pool as jobs come in.
- Stratum Race: an unticked pool keeps its numbers and has them back when ticked again. Remove keeps the numbers too. Reset pool history under Data is what deletes.
- Stratum Race: a connection that goes quiet is replaced, and a pool that sends no job is tried less often. A pool still waiting for its first job is not charged a miss. After a restart, a pool one block behind no longer wins a race for the old block.
- Slot Fill: a first pill, Auto, counts every address it can use. It is on while no region is picked; a tap on it clears the picked regions.
- Labels say how sure they are: plain, "Probably" or "Named like". Many more programs are named.
- Fixes around peers added by hand and Core with its network switched off.

## 1.0.1 – 2026-11-20

- Stratum Race: a pool app found on this Umbrel is marked "✓ found" in the row of local pools, and one tap adds it.
- Slot Fill: the regions to pick from are always shown. Peers being tested are listed newest first. A peer that gives up its slot to one added by hand gets its own line in the log.
- Peers reached through Tor, I2P or Docker show that, instead of the proxy's own address.
- Three more programs are named: miningcore-btc-solo (a solo pool), DNN Node and pcoc Bari.
- A peer calling itself "/Satoshi:" without the closing "/" is shown as Disguised: Core always writes it.
- The jump bar is no longer see-through.
- Kind pills line up on tablet-width cards, and with a filter on they show the same line as on a phone, such as how much a syncing peer has taken.

## 1.0.0 – 2026-11-16

First release. Peer Lab joins Bitcoin Lab and Peer Map in one app: the peer list with its checks and the map, the first-block count per peer, Slot Fill and Stratum Race. It starts with its own empty data.
