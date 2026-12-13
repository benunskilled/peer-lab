package main

import (
	"strings"
	"testing"
	"time"
)

func TestLibreRelayAndGarbageman(t *testing.T) {
	bit := []string{"NETWORK", "WITNESS", "NETWORK_LIMITED", "P2P_V2", "UNKNOWN[2^29]"}
	for _, c := range []struct{ subver, kind, about string }{
		{"/Satoshi:30.2.0/", "Node (Libre Relay)", "Libre Relay, a fork of Core that also relays transactions Core and Knots filter out"},
		{"/Satoshi:31.1.0/", "Node (Libre Relay)", "Libre Relay, a fork of Core that also relays transactions Core and Knots filter out"},
		{"/Satoshi:29.3.0/", fakeWalletKind, "Claims: Libre Relay\nProbably: Garbageman - a Knots fork that poses as Libre Relay and drops what it gets"},
		{"/Satoshi:29.1.0/", "Node (Libre Relay)", "Libre Relay - or Garbageman, a Knots fork that poses as it"},
		{"/Satoshi:28.1.0/", "Node (Libre Relay)", "Libre Relay - or Garbageman, a Knots fork that poses as it"},
		{"/Satoshi:29.1.0/Knots:20250903/", fakeWalletKind, "Claims: Libre Relay\nProbably: Garbageman - a Knots fork that poses as Libre Relay and drops what it gets"},
	} {
		got := convert([]rawPeer{{Addr: "1.0.0.1:8333", ConnectionType: "inbound", Inbound: true, Version: 70016,
			Subver: c.subver, Transport: "v2", ServicesNames: bit}})[0]
		if got.Kind != c.kind || got.About != c.about {
			t.Errorf("%s: got %q / %q", c.subver, got.Kind, got.About)
		}
	}
	// The short label survives the whole conversion, not only libreRelay().
	for subver, label := range map[string]string{"/Satoshi:30.2.0/": "Libre Relay (Core fork)", "/Satoshi:28.1.0/": "Libre Relay or Garbageman"} {
		got := convert([]rawPeer{{Addr: "1.0.0.1:8333", ConnectionType: "inbound", Inbound: true, Version: 70016,
			Subver: subver, Transport: "v2", ServicesNames: bit}})[0]
		if got.Label != label {
			t.Errorf("%s: label %q, want %q", subver, got.Label, label)
		}
	}
	dog := convert([]rawPeer{{Addr: "1.0.0.1:8333", ConnectionType: "inbound", Inbound: true, Version: 70016,
		Subver: "/Satoshi:31.1.0/", Transport: "v2", ServicesNames: []string{"NETWORK", "WITNESS", "NETWORK_LIMITED", "UNKNOWN[2^14]"}}})[0]
	if dog.Label != "DOG Mode (Core fork)" {
		t.Errorf("DOG Mode: label %q", dog.Label)
	}
	// Bit 26 beside 29 is Garbageman v28's full RBF; Libre Relay never sets it.
	rbf := convert([]rawPeer{{Addr: "1.0.0.1:8333", ConnectionType: "inbound", Inbound: true, Version: 70016,
		Subver: "/Satoshi:28.0.0/", Transport: "v2", ServicesNames: append(bit[:4:4], "UNKNOWN[2^26]", "UNKNOWN[2^29]")}})[0]
	if rbf.Kind != fakeWalletKind || !strings.Contains(rbf.About, "Probably: Garbageman") {
		t.Errorf("bits 26+29: got %q / %q", rbf.Kind, rbf.About)
	}
	if s := strings.Join(shownServices("/Satoshi:28.1.0/Knots:20250305/", []string{"UNKNOWN[2^1]", "UNKNOWN[2^4]", "UNKNOWN[2^24]", "UNKNOWN[2^26]"}), ","); s != "GETUTXO,XTHIN,UTREEXO_TMP,REPLACE_BY_FEE" {
		t.Errorf("older bits shown as %q", s)
	}
	// Without the bit it is plain Core.
	got := convert([]rawPeer{{Addr: "1.0.0.1:8333", ConnectionType: "inbound", Inbound: true, Version: 70016,
		Subver: "/Satoshi:30.2.0/", Transport: "v2", ServicesNames: bit[:4]}})[0]
	if got.Kind != "Node (Core)" {
		t.Errorf("no bit: got %q", got.Kind)
	}
}

func TestForkBits(t *testing.T) {
	for _, c := range []struct {
		svc        []string
		kind, want string
	}{
		{[]string{"NETWORK", "WITNESS", "UNKNOWN[2^28]"}, "Node (Knots)", "BLAKE2b fork"},
		{[]string{"NETWORK", "UNKNOWN[2^27]", "UNKNOWN[2^28]"}, "Node (Knots)", "BLAKE2b fork"},
		{[]string{"NETWORK", "UNKNOWN[2^27]"}, "Node (Core)", "BIP110 fork"},
		{[]string{"NETWORK", "UNKNOWN[2^27]"}, "Other", "BIP110 fork"},
		{[]string{"NETWORK", "UNKNOWN[2^27]", "UNKNOWN[2^28]"}, "Crawler", ""},
		{[]string{"NETWORK", "UNKNOWN[2^26]"}, "Node (Knots)", ""},
	} {
		if got, why := forkOf("", c.svc, c.kind, nil, 0); got != c.want || (got != "") != (why != "") {
			t.Errorf("%v %s: got %q / %q", c.svc, c.kind, got, why)
		}
	}
	// The panel names the bits Core cannot; satd's 28 and 30 are its own.
	shown := shownServices("/satd:0.7.2/", []string{"NETWORK_LIMITED", "UNKNOWN[2^28]", "UNKNOWN[2^30]", "UNKNOWN[2^31]"})
	if strings.Join(shown, ",") != "NETWORK_LIMITED,INTACT_BLOCKS,NAP,UNKNOWN[2^31]" {
		t.Errorf("satd shown %v", shown)
	}
	shown = shownServices("/Satoshi:29.4.1/Knots:20260508/", []string{"UNKNOWN[2^27]", "UNKNOWN[2^28]", "UNKNOWN[2^30]", "UNKNOWN[2^12]"})
	if strings.Join(shown, ",") != "REDUCED_DATA,BLAKE2B,UNKNOWN[2^30],UTREEXO" {
		t.Errorf("Knots shown %v", shown)
	}
	if shownServices("", nil) != nil || shownServices("", []string{}) == nil {
		t.Error("nil and empty must stay apart")
	}
	// satd's bit 28 is NODE_INTACT_BLOCKS, not BLAKE2b; its bit 27 would still count.
	intact := []string{"WITNESS", "NETWORK_LIMITED", "UNKNOWN[2^28]"}
	if got, _ := forkOf("/satd:0.7.2/", intact, "Node (other)", nil, 0); got != "" {
		t.Errorf("satd with intact blocks: got %q", got)
	}
	if got, _ := forkOf("/Satoshi:29.4.1/Knots:20260508/", intact, "Node (Knots)", nil, 0); got != "BLAKE2b fork" {
		t.Errorf("Knots with bit 28: got %q", got)
	}
	// Headers decide when they are known: at the tip it is this chain, stuck
	// thousands of blocks back it is not, and -1 (not yet known) leaves the bit.
	bip110 := []string{"NETWORK", "UNKNOWN[2^27]"}
	for _, c := range []struct {
		synced int64
		want   string
	}{{972597, ""}, {972591, ""}, {972590, "BIP110 fork"}, {961170, "BIP110 fork"}, {-1, "BIP110 fork"}} {
		h := c.synced
		if got, _ := forkOf("", bip110, "Other", &h, 972597); got != c.want {
			t.Errorf("synced %d at tip 972597: got %q, want %q", c.synced, got, c.want)
		}
	}
}

// A node catching up takes blocks fast and has not reached the tip; a peer that
// has, or that was handed the same amount over days, is not catching up.
func TestSyncingFrom(t *testing.T) {
	now := time.Now()
	ago := func(min int64) int64 { return now.Unix() - min*60 }
	blocks := func(mb int64) map[string]int64 { return map[string]int64{"block": mb * 1_000_000} }
	at := func(h int64) *int64 { return &h }
	const tip = 973_000
	cases := []struct {
		name    string
		inbound bool
		sent    map[string]int64
		synced  *int64
		conn    int64
		want    int64
	}{
		{"463 MB in twelve minutes, height unknown", true, blocks(463), at(-1), ago(12), 463},
		{"the same, no field at all", true, blocks(463), nil, ago(12), 463},
		{"far behind the tip", true, blocks(463), at(400_000), ago(12), 463},
		{"600 GB taken, now at the tip", true, blocks(600_000), at(tip - 1), ago(15 * 60), 0},
		{"11.9 GB over 2.5 days, 6 blocks behind", true, blocks(11_893), at(tip - 6), ago(3649), 0},
		{"3.8 GB over 2 days, 27 blocks behind", true, blocks(3_831), at(tip - 27), ago(3127), 0},
		{"a day behind and fast", true, blocks(463), at(tip - 150), ago(12), 463},
		{"the same over two days", true, blocks(463), at(-1), ago(2 * 24 * 60), 0},
		{"a few blocks", true, blocks(4), at(-1), ago(5), 0},
		{"a night of blocks, fast", true, blocks(60), at(-1), ago(10), 0},
		{"we are the one catching up", false, blocks(463), at(-1), ago(12), 0},
		{"no counters", true, nil, at(-1), ago(12), 0},
		{"connection time unknown", true, blocks(463), at(-1), 0, 0},
	}
	for _, c := range cases {
		if got := syncingFrom(c.inbound, c.sent, c.synced, tip, c.conn, now); got != c.want {
			t.Errorf("%s: got %d, want %d", c.name, got, c.want)
		}
	}
	p := convert([]rawPeer{{Addr: "1.0.0.1:8333", ConnectionType: "inbound", Inbound: true, Subver: "/Satoshi:31.1.0/",
		ServicesNames: []string{"NETWORK", "WITNESS", "NETWORK_LIMITED"}, ConnTime: ago(12), BytesSentPerMsg: blocks(463)}})[0]
	if p.Kind != "Node (Core)" || p.SyncMB != 463 {
		t.Errorf("a Core node syncing: %q, %d MB", p.Kind, p.SyncMB)
	}
}

// The Libre Relay bit without NETWORK_LIMITED is a tool looking for Libre
// Relay nodes, not one of them; two tools are named by their exact services
// and name.
func TestLibreRelayBitWithoutNetworkLimited(t *testing.T) {
	tool := []string{"NETWORK", "WITNESS", "UNKNOWN[2^29]"}
	for _, c := range []struct {
		subver string
		svc    []string
		about  string
		tell   string
	}{
		{"/Satoshi:27.0.0/", tool, "Claims: Libre Relay\nProbably: tx-pigeon, a tool that pushes transactions to Libre Relay nodes", "no NETWORK_LIMITED"},
		{"/Satoshi:29.1.0/", tool, "Claims: Libre Relay\nProbably: Garbageman Nodes Manager looking for Libre Relay nodes", "no NETWORK_LIMITED"},
		{"/Satoshi:30.2.0/", tool, "Claims: Libre Relay\nProbably: a tool looking for Libre Relay nodes", "no NETWORK_LIMITED"},
		{"/Satoshi:27.0.0/", []string{"WITNESS", "UNKNOWN[2^29]"}, "Claims: Libre Relay\nProbably: a tool looking for Libre Relay nodes", "no NETWORK_LIMITED"},
	} {
		got := convert([]rawPeer{{Addr: "1.0.0.1:8333", ConnectionType: "inbound", Inbound: true, Version: 70016,
			Subver: c.subver, Transport: "v1", ServicesNames: c.svc}})[0]
		if got.Kind != fakeWalletKind || !strings.HasPrefix(got.About, c.about+"\n") || got.Tell != c.tell {
			t.Errorf("%s %v: got %q / %q / %q", c.subver, c.svc, got.Kind, got.About, got.Tell)
		}
	}
}

// Purity under -uaspoof=1 says "/Satoshi:29.4/"; its bits 25 and 27 still
// say what it is. Bit 25 alone, or with its own name, is left to the other rules.
func TestPurityByBits(t *testing.T) {
	purity := []string{"NETWORK", "WITNESS", "NETWORK_LIMITED", "UNKNOWN[2^25]", "UNKNOWN[2^27]"}
	got := convert([]rawPeer{{Addr: "1.0.0.1:8333", ConnectionType: "inbound", Inbound: true, Version: 70016,
		Subver: "/Satoshi:29.4/", Transport: "v2", ServicesNames: purity}})[0]
	if got.Kind != "Other chain" || got.About != purityByBitsAbout || got.Label != "Purity, bare Core name" || got.Fork != "BIP110 fork" {
		t.Errorf("spoofed Purity: got %q / %q / %q", got.Kind, got.About, got.Label)
	}
	got = convert([]rawPeer{{Addr: "1.0.0.1:8333", ConnectionType: "inbound", Inbound: true, Version: 70016,
		Subver: "/Satoshi:29.4/Purity:1.1.2/", Transport: "v2", ServicesNames: purity}})[0]
	if got.Kind != "Other chain" || got.About == purityByBitsAbout {
		t.Errorf("named Purity: got %q / %q", got.Kind, got.About)
	}
	got = convert([]rawPeer{{Addr: "1.0.0.1:8333", ConnectionType: "inbound", Inbound: true, Version: 70017,
		Subver: "/Satoshi:32.1.0/", Transport: "v2", ServicesNames: purity[:4]}})[0]
	if got.Kind == "Other chain" {
		t.Errorf("bit 25 alone: got %q", got.Kind)
	}
}

// Bitcoin DOG Mode says Core's name; only its service bit 14 tells it apart.
func TestDogModeByItsBit(t *testing.T) {
	bits := []string{"NETWORK_LIMITED", "WITNESS", "UNKNOWN[2^14]"}
	if k, _, l := dogMode("/Satoshi:31.1.0/", bits); k != "Node (DOG Mode)" || l != "DOG Mode (Core fork)" {
		t.Errorf("got %q %q", k, l)
	}
	if k, _, _ := dogMode("/Satoshi:31.1.0/", []string{"NETWORK", "WITNESS"}); k != "" {
		t.Errorf("no bit 14, got %q", k)
	}
	if k, _, _ := dogMode("/btcwire:0.5.0/", bits); k != "" {
		t.Errorf("not a Core name, got %q", k)
	}
	if got := shownServices("/Satoshi:31.1.0/", bits)[2]; got != "DOG_MODE" {
		t.Errorf("panel shows %q", got)
	}
}
