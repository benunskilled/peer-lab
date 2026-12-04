# Stratum Race: the public pools to choose from

`stratum-pools.json` is the list the Stratum Race card offers under "Choose pools". A fresh install races none of them; the user ticks the ones they want (at most 20 at once). Installs from before 25.11.2026 keep the eight pools they were given, which are on this list too (`"since": "1.0.0"`).

## What is on it

Public Bitcoin pools that send work to anyone over plain stratum V1 (TCP): they accept `mining.authorize` with a Bitcoin address they have never seen (`1BitcoinEaterAddressDontSendf59kuE.worker1`) and send `mining.notify` for the current block. Pools that need an account first (F2Pool, Foundry, Luxor, Kano at the time of checking) are not on it.

- `name`: what the results table shows. Unique, so two servers of one pool can be told apart.
- `country`, `region`: where the server address was on the day of checking, looked up by hand in Peer Lab's own `geo/` table, not what the pool says. `null` with `"routed": true` when the address picks the closest server for the user (a distributor in front of the pool, a different answer by location, or one anycast address) and so says nothing fixed about where the server is.
- `relay`: for a relay, the name of the pool whose jobs it passes on (e.g. `"AntPool"`); `kind` is that pool's. The relay's own place is `country`/`region`, so the race shows what the extra hop costs from there.
- `kind`: `solo` (the finder gets the block) or `shared`.
- `source`: the pool's own page that lists the address.
- `loginRefused`: the pool answers the login with "no" and sends jobs all the same. Only Braiins Pool (shared), on trial since 26.11.2026: a big name, kept while its jobs keep coming.

One entry per server: names that led to the same address on the day of checking (a pool's "Asia" host that resolved to its European server, for example) are listed once. The check script does not test this again.

## Checking it

    node scripts/check-stratum-pools.js

connects to every pool as Stratum Race does, for 45 seconds, and says which ones pass. Before a release: run it, take out what fails twice on different days, and set `checked`. A pass shows the pool works for a minute; whether it keeps a connection that never submits a share open for days only running it shows.

Collected 25.11.2026 from the pools' own pages (and two ChatGPT searches whose results were each connected to), 94 addresses tried, 64 on the list.

26.11.2026: a third search, 18 more addresses tried; 12 new servers added (the rest led to servers already listed). Three of their pages (Ghosthour, NerdMiner.de, Bitronics) show the address only with JavaScript; it was read there in a browser. EMCD Russia (kz.emcd.network) taken out after failing on 25.11. and 26.11.; 75 on the list.

26.11.2026, a search for big pools and the Americas: BTC-B2 Pools US East and West, PowerPool Solo US and EU, EMCD America (behind Cloudflare) and Braiins Pool (see `loginRefused`) added; 81 on the list. Foundry, F2Pool and Luxor still refuse an unregistered login, MARA Pool has no public endpoint, and Binance Pool, UltimusPool and SBI Crypto have closed.

26.11.2026, from the pool list of another open-source race tool (proofofmike/stratum-race): Blitzpool (Switzerland), HeliosPool (France) and SoloHash Canada added after a live check. OCEAN taken out: its terms say a user must be mining and must hold the keys to the address used, and the race does neither. Anyone may still add it by hand. 83 on the list.

26.11.2026, a search for missing regional servers: Parasite's US servers in Wisconsin and Virginia added. Trustpool's address now answers from Moscow where it answered from Singapore the day before, so it is marked routed. The other names found (Kryptex US/BR/SG/AE, CloverPool EU/SG, BitFuFu Africa, Poolin Beijing/Frankfurt, SoloPool.com la/west/useast, SECPOOL ru2 and more) led to servers already listed or behind the same distributor. 85 on the list.

27.11.2026, the same search done more thoroughly: HeliosPool Australia, US East and US West, and LetsMine.it UK, DE, France and Poland added. The geo database puts HeliosPool US West in Virginia and swaps LetsMine's gb1 and de1; the operators' names were kept, backed by a 70 ms longer round trip for US West and a route into London for gb1. AtlasPool answers on one name from nine sites (anycast), so it is marked routed. Other ports on listed servers (TLS, high difficulty, rental) were left out, since they reach the same server. 92 on the list.

27.11.2026, a search for pools not on the list at all: 29 servers added after a live check (Cruxpool, Cédric Crispin in Thailand, Grand Pool in Kazakhstan, France and the US, NMMiner, 1Miner.Net, Les Chauffagistes, SoloPool.fr, 69Pool, EchoPool, BCMonster, Rabid Pool, Molepool, SoloPool.eu, MySoloPool in Oman, XP Pool in India, X39 Mining, MergedHash, SoloMineLab, FenixPool, BTC PoW Lab, Firepool, Sunnydecree, Coinovo, Solo100, SoloMiningHQ). Cruxpool's five regional names all led to one server in Germany, so it is listed once. Open Source Miners shares Bitaxe Pool's server; VargaMesh refuses the password the race sends; Solo-Pool.org, MisterFix and PyBLØCK did not answer. Several of the new ones run on home internet lines. 121 on the list.

27.11.2026, every host asked through a public resolver as if from Australia, Brazil, the US, Singapore and Germany: Parasite (parasite.wtf), HeliosPool (btc.heliospool.com), NexusPool, Cruxpool and Rabid Pool hand out a different server depending on where the user is, so they are marked routed. Their fixed names fkb.parasite.wtf (Germany) and btc-eu-west.heliospool.com (France) were added. Kryptex and CloverPool give the same answer everywhere. A server behind one anycast address does not show up this way. 123 on the list.

27.11.2026, a search for shared and multi-coin pools that take a plain address: CWI-theMINE, CTRL Pool (St. Louis, Seattle), UnlockPool (Thailand), NKPOOL (South Korea) and VeinPool added. The geo database puts CTRL Pool Seattle in England; a 175 ms round trip backs Seattle. CTRL Pool Asia is placed in France there, but its 236 ms round trip says only "somewhere in Asia", so it stays out until its place is known. CTRL Pool EU sent jobs on an old block twice and stays out. DirectPool and unMineable refuse a plain address, zpool sends jobs for another chain, Shbeeb Pool relays to Braiins, and OnPool, Garimpool, Kano Japan and Mining-Dutch did not answer. 129 on the list.

27.11.2026, Noderunners taken out: it passes the one-minute check, but on a running node it missed 97 of 128 blocks, and listening from a second machine its job for a new block came 23 seconds late once and not within a minute and a half the next time. 128 on the list.

27.11.2026, a search for big pools from other countries: m45core (New Jersey), Headframe (two servers in Moscow; the operator is in Dubai) and two Sigmapool servers added. Sigmapool calls them ru2 and cn1, but both answer from Frankfurt (geo database and a 30 ms round trip from Germany), so they are listed under Germany. m45core drops miners it finds too slow; whether it keeps a connection that never mines open only running it will show. Frogpool shares Headframe's server; Omanhash's four names do not exist; RuPool and Sigmapool's ru1 and ru3 sent no job; OKMINER refuses an unknown login. 133 on the list.

27.11.2026, a search for missing regional servers: ArgfaMining (Venezuela, Virginia, Frankfurt, Mumbai), Molepool's Russian server (St Petersburg) and NexusPool's fixed Los Angeles name added. DirectPool refuses a plain address on all three of its servers. ViaBTC's btc.viabtc.top is the server of ViaBTC US, and its European btc.powhashing.com is the same Moscow server Trustpool's name leads to. 139 on the list.

27.11.2026, a search for regions still missing: Zenithpool (New Zealand), YUMTECH POOL (Turkey), LMW Pool (Italy), Bitcoinsnakk (a Norwegian pool whose server answers from Germany) and A.S.I.C. Mining Pool (Quebec) added after a live check. Two Iranian pools were found but not tried: both need an account, and a connection to them from an app for everyone could fall under sanctions in some countries. 144 on the list.

28.11.2026, searches in several languages: Parasite's Singapore server, four K1Pool servers (France, Quebec, Hong Kong, Moscow), BitcoinCashPool.org's Bitcoin pool (Tbilisi), NonceWard (Netherlands), 88Pool Solo (British Columbia), PoolBTCBR (Sao Paulo), Splash Pool, SoloMiners, MinePoolIs, LEPool and OwnBlock added after a live check; also four relays that pass on another pool's jobs (Pool China to AntPool from Zhejiang and Malaysia, NTMiner to AntPool and to ViaBTC from California), which show what the extra hop costs. K1Pool says it needs an account but sends jobs to a plain address. m45core taken out: its software closes a connection that sends nothing for three minutes, which a listener never does. btc.trustpool.ru leads to Trustpool's server; KelePool, HashedMax, HashBay, onpool, VKBIT, Super Axe Pool, SpiderPool Africa and ItaliaMining did not answer; NTMinerPool refuses an unknown login; Iranian pools were not tried. 161 on the list.

28.11.2026, a search for relays: MinerHome's and QianJinQuan's relays to AntPool (both California), relays to Poolin on the NTMiner and Pool China hosts, and EMCD's Russian name ru.hash.care (Moscow) added after a live check. The relays to F2Pool, and F2Pool's own Africa and Latin America names, refuse an unknown login; the relays to ViaBTC on Pool China's hosts, to KelePool and QianJinQuan's F2Pool and Poolin relays sent no job; NTMiner's "longPool" relay mixes coins and is left out. 167 on the list.

28.11.2026, hostnames found in pool web apps, miner firmware lists and certificate logs: SoloHash Singapore, DRPool, PowerMining, Go Brrr Pool (Vienna) and Parasite's Los Angeles server added after a live check. The geo database puts lax.parasite.wtf in New Jersey; its page names it and a 171 ms round trip from Germany, like CKPool US West, puts it on the West Coast. DirectPool's Jakarta server refuses a plain address like its others. 172 on the list.

29.11.2026, three pools taken out earlier for answering badly on one node are back, each after sending a job for the current block: Noderunners (Bavaria), EMCD's kz.emcd.network (Moscow; it shares one of its nine addresses with ru.hash.care) and CTRL Pool EU (Bavaria; a 30 ms round trip from Germany backs it). A pool slow from one place can be fast from another, and "Find your fastest pool" now measures each from the user's own node, so a slow one only ranks low. 175 on the list.

29.11.2026, pools from MiningBoard's list of Bitcoin pools that were not on ours: the usual stratum names and ports of 117 of them were tried, and 22 sent a job for the current block to a plain address: Hashora, OurPool, PEC Pool, CiberMonedas, HashMiner, K8X, MintSolo, SoloMinerPool, XMR-MiningPool Solo, Miners.Science, HashPoolPro (answers from Georgia and California, so marked routed), Hit A Block, LoneHash, LuckyTurtle, MangledPool, DownUnderPool, BasedMining, DeFi Surfers, Mouse1, RUPool, SoloMiningNode and USBPool. Solo or shared: a pool whose job pays the login's own address is solo; one that pays its own address is shared unless it calls itself solo (as 2Miners Solo does). Others sent jobs for other coins or refused the login. 197 on the list.
