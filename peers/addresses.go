package main

import (
	"net/netip"
)

// LinkingLion opens connections to many nodes from a few address ranges and
// listens to transaction announcements, which may let it link transactions to
// the IP addresses of nodes. Named and tracked by 0xB10C, who runs
// peer-observer (github.com/peer-observer/peer-observer); the ranges are the
// ones its shared/src/util.rs checked at first, announced by AS54098. On the node this
// was written for, over 24 days, they held 2.1% of all connection time - about
// 4 of some 180 peers at any moment - but came back so often, each time from a
// new address and gone after 1.6 minutes on average, that 62% of all addresses
// ever measured on the node this was written for were theirs. Nearly all used the old wallet names
// fakeWalletKind already catches.
// It stays Disguised: the kind says what it does, the about says who.
// Current ranges from the bnoc banlist (github.com/bitcoin-noc/banlist,
// entities/linkinglion.toml since the split of 02.11.2026, compared on
// 14.11.2026, commit 7e4b8fc): the IPv6
// range is one /64, not the
// provider's whole /32, and two single hosts come on top. One of them,
// 104.234.118.2, made 5,822 sessions on the node this was written for, with 82
// different fake user agents from that one address.
var linkingLion = []netip.Prefix{
	// used from 2025-12-05
	netip.MustParsePrefix("143.20.137.0/24"), netip.MustParsePrefix("31.58.215.0/24"),
	netip.MustParsePrefix("87.229.79.0/24"), netip.MustParsePrefix("2602:f5c0:0:ace::/64"),
	netip.MustParsePrefix("104.234.118.2/32"), netip.MustParsePrefix("69.17.52.1/32"),
	// The ranges used before (162.218.65.0/24, 209.222.252.0/24,
	// 91.198.115.0/24, 2604:d500:4:1::/64) are left out: bnoc marks them
	// removed on 2025-12-05, and by RIPE RIS on 14.11.2026 AS54098 announces
	// none of them any more. 209.222.252.0/24 is now announced by AS26383 and
	// 91.198.115.0/24 by AS21840; AS54098 withdrew 162.218.65.0/24 on
	// 25.02.2026 and 2604:d500::/32 on 17.04.2026. Whoever uses them now would
	// be named LinkingLion wrongly.
	// 199.116.84.0/24 is gone too: bnoc took it out on 14.11.2026, as a range
	// it had never actually documented.
}

func isLinkingLion(addr string) bool {
	a, ok := ipOf(addr)
	if !ok {
		return false
	}
	for _, p := range linkingLion {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// University scanners that borrow a wallet's name instead of saying what they
// are. Both are among the research hosts in 0xB10C's peer-observer web UI
// (isLikelySpy, 2026-04-23), and the reverse DNS of each points back to its
// university. 147.229.8.240 came 13 times to the node this was written for
// between 16.10. and 02.11.2026, as /bitcoinj:0.16.2/Bitcoin Wallet:9.26/
// and /bitcoinj:0.16.5/Bitcoin Wallet:10.26/, offering nothing.
//
// Brno, 0xB10C on bnoc (#243, 08.12.2026): two long-lived inbound connections
// to reachable nodes for years, listening to transaction announcements and
// sending getaddr every 10 minutes - "likely a passive monitor", "possibly the
// collector behind netsearch.cz's COINØMON, a product for law enforcement".
// Its IPv6 addresses are left out: on Umbrel an inbound IPv6 connection
// reaches Core from Docker's own address, never its real one.
type researchHost struct{ who, host, about, proof string }

var researchHosts = map[netip.Addr]researchHost{
	netip.MustParseAddr("147.229.8.240"): {"Brno University of Technology", "anton1.fit.vutbr.cz",
		"Probably: a Brno University of Technology monitor that collects the transactions and addresses nodes announce, possibly for COINØMON, a tool for law enforcement",
		"This address is anton1.fit.vutbr.cz, which 0xB10C has seen listening to transactions for years"},
	netip.MustParseAddr("161.53.40.241"): {who: "University of Rijeka", host: "pollux.riteh.hr"},
}

// researchHostOf gives the university, what the peer is said to be and why.
func researchHostOf(addr string) (h researchHost, ok bool) {
	a, ok := ipOf(addr)
	if !ok {
		return researchHost{}, false
	}
	h, ok = researchHosts[a]
	if ok && h.about == "" {
		h.about = "Probably: " + h.who + "'s network research"
	}
	if ok && h.proof == "" {
		h.proof = "This address is " + h.host + ", listed by 0xB10C"
	}
	return h, ok
}

// The credit is not repeated on every card: the hover tooltip and the Disguised
// explanation above the list carry it (LION_CREDIT in web/js/3-render.js).
const linkingLionAbout = "LinkingLion - connects to many nodes and may link transactions to their IP addresses"

// linkingLionQuiet is added once the peer has been connected for a while and
// has still only done the handshake: it listens and asks for nothing.
const linkingLionQuiet = "; it only listens"
