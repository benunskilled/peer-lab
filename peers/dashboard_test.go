package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

func TestDashboardUp(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	s := &dashboardClient{url: srv.URL, client: srv.Client(), every: time.Minute}
	if !s.up(context.Background()) {
		t.Fatal("a dashboard that answers 200 must count as up")
	}
	// Second call inside the window must not ask again: a dashboard polls every
	// ten seconds and the dashboard is not restarted twice a minute.
	s.up(context.Background())
	if calls != 1 {
		t.Errorf("asked %d times, want 1 - the answer is cached", calls)
	}
}

func TestDashboardMissingIsSilent(t *testing.T) {
	// A port nobody listens on: a dashboard that is not running.
	s := &dashboardClient{url: "http://127.0.0.1:1/api/health", client: &http.Client{Timeout: time.Second}, every: time.Minute}
	if s.up(context.Background()) {
		t.Error("an unreachable dashboard must not count as up")
	}
}

func TestDashboardOff(t *testing.T) {
	if offDashboard().up(context.Background()) {
		t.Error(`url "off" must switch the check off entirely`)
	}
}

// A dashboard reached through a transport that answers the health probe and
// cuts off the block request, or refuses both - whatever err says.
type stubTransport struct {
	healthOK bool
	err      error
	calls    map[string]int
}

func (t *stubTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	t.calls[r.URL.Path]++
	if t.healthOK && r.URL.Path == "/api/health" {
		return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody, Header: http.Header{}, Request: r}, nil
	}
	return nil, &url.Error{Op: r.Method, URL: r.URL.String(), Err: t.err}
}

func dashboardVia(tr *stubTransport) *dashboardClient {
	return &dashboardClient{
		url:      "http://bltest-peerlab_dashboard_1:8788/api/health",
		blockURL: "http://bltest-peerlab_dashboard_1:8788/api/blocks/latest",
		client:   &http.Client{Transport: tr},
		every:    5 * time.Minute,
		now:      time.Now,
	}
}

// The probe belongs to this app, not to the browser request that triggered it:
// a dashboard that goes away mid-poll must not be able to hide the link from
// everyone else.
func TestDashboardProbeOutlivesTheBrowserRequest(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	s := &dashboardClient{url: srv.URL, client: srv.Client(), every: time.Minute}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if !s.up(ctx) {
		t.Error("a cancelled browser request cancelled the probe with it")
	}
}

// A dashboard that refuses the connection has answered - that is the normal
// case, remembered for five minutes so a missing app costs no request per
// poll. A cancellation cannot reach the probe: it runs detached from the
// browser's request (TestDashboardProbeOutlivesTheBrowserRequest).
func TestDashboardRemembersARefusal(t *testing.T) {
	for _, c := range []struct {
		name string
		err  error
		want int
	}{
		{"a refused connection is an answer", errors.New("connect: connection refused"), 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			tr := &stubTransport{err: c.err, calls: map[string]int{}}
			s := dashboardVia(tr)
			if s.up(context.Background()) || s.up(context.Background()) {
				t.Fatal("a dashboard that never answered must not count as up")
			}
			if got := tr.calls["/api/health"]; got != c.want {
				t.Errorf("probed %d times, want %d", got, c.want)
			}
		})
	}
}

// The same rule one level down, where the cost of getting it wrong is an
// empty block card for the rest of the poll interval.
func TestDashboardBlockRemembersARefusal(t *testing.T) {
	for _, c := range []struct {
		name string
		err  error
		want int
	}{
		{"a refused connection is an answer", errors.New("connect: connection refused"), 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			tr := &stubTransport{healthOK: true, err: c.err, calls: map[string]int{}}
			s := dashboardVia(tr)
			if s.latest(context.Background(), "") != nil || s.latest(context.Background(), "") != nil {
				t.Fatal("a dashboard that sent no block must not produce one")
			}
			if got := tr.calls["/api/blocks/latest"]; got != c.want {
				t.Errorf("asked %d times, want %d", got, c.want)
			}
		})
	}
}

func TestDashboardLatestBlock(t *testing.T) {
	now := time.Date(2026, 9, 19, 12, 0, 0, 0, time.UTC)
	detected := now.Add(-30 * time.Second).UnixMilli()
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" {
			w.WriteHeader(http.StatusOK)
			return
		}
		if r.URL.Path != "/api/blocks/latest" {
			t.Errorf("asked for %q", r.URL.Path)
		}
		// The block card holds peer addresses: asked for with the app's token
		// (R-0712-06).
		if got := r.Header.Get(tokenHeader); got != "test-token" {
			t.Errorf("token %q", got)
		}
		calls++
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"hash":"00beef","height":967724,"detectedAt":%d,"pool":"Foundry",
			"poolName":"Foundry USA","poolTag":"Foundry USA Pool","poolSource":"address",
			"firstPeers":["1.2.3.4:8333"],
			"stratum":{"createdAt":%d,"entries":[
				{"label":"Public A","own":false,"latencyMs":0,"rank":1,"miss":false},
				{"label":"My pool","own":true,"latencyMs":412.5,"rank":2,"miss":false},
				{"label":"Quiet one","own":false,"latencyMs":null,"rank":null,"miss":true}]},
			"templateMs":84.5,"firstPingMs":98,"firstHb":0,"firstCount":1,"deliveredEver":["1.2.3.4:8333","5.6.7.8:8333"],
			"recon":"asked","reconMissingBytes":38000,"blockSize":1520000,
			"reconLast100":{"blocks":98,"mempool":60,"asked":35,"full":3,"askedAvgBytes":38200},
			"routeMedian":{"blocks":100,"core":{"ms":210,"n":100},"peer":{"ms":120,"n":97},
				"template":{"ms":295,"n":60},"own":{"ms":420,"n":99},"ownLabel":"My pool"}}`, detected, detected-225)
	}))
	defer srv.Close()

	s := &dashboardClient{
		url:      srv.URL + "/api/health",
		blockURL: srv.URL + "/api/blocks/latest",
		token:    "test-token",
		client:   srv.Client(),
		every:    time.Minute,
		now:      func() time.Time { return now },
	}

	got := s.latest(context.Background(), "")
	if got == nil {
		t.Fatal("no block")
	}
	if got.Height != 967724 || got.Pool != "Foundry" || got.PoolName != "Foundry USA" {
		t.Errorf("got %+v", got)
	}
	if len(got.FirstPeers) != 1 || got.FirstPeers[0] != "1.2.3.4:8333" {
		t.Errorf("first peers: %v", got.FirstPeers)
	}
	// The age is what the browser marks by, so it has to be the block's real
	// age and not the age of this reply.
	if got.AgeMs != 30_000 {
		t.Errorf("age %d ms, want 30000", got.AgeMs)
	}
	if got.MarkForMs != blockMarkFor.Milliseconds() {
		t.Errorf("mark window %d ms", got.MarkForMs)
	}
	// The three roles arrive separately and stay separate: mined, delivered,
	// and turned into work.
	// How the block was rebuilt rides along; an empty window is left out.
	if got.FirstHb == nil || *got.FirstHb != 0 {
		t.Errorf("first_hb %v, want 0 (known, and not high-bandwidth)", got.FirstHb)
	}
	if got.FirstCount == nil || *got.FirstCount != 1 {
		t.Errorf("first_count %v, want 1", got.FirstCount)
	}
	if got.Recon != "asked" || got.ReconMissingBytes == nil || *got.ReconMissingBytes != 38000 {
		t.Errorf("recon %q %v", got.Recon, got.ReconMissingBytes)
	}
	if got.BlockSize == nil || *got.BlockSize != 1520000 {
		t.Errorf("block size %v", got.BlockSize)
	}
	if got.ReconLast100 == nil || got.ReconLast100.Blocks != 98 || got.ReconLast100.AskedAvgBytes == nil || *got.ReconLast100.AskedAvgBytes != 38200 {
		t.Errorf("recon last 100 %+v", got.ReconLast100)
	}
	if got.Stratum == nil || len(got.Stratum.Entries) != 3 {
		t.Fatalf("stratum race not carried through: %+v", got.Stratum)
	}
	if !got.Stratum.Entries[1].Own {
		t.Error("the owner's own pool must stay marked as his")
	}
	if got.Stratum.Entries[2].LatencyMs != nil || !got.Stratum.Entries[2].Miss {
		t.Error("a pool that reported nothing must stay in the list as a miss")
	}
	// The first job came 225 ms before Core announced the block, so on the
	// route Core stands 225 ms after the zero.
	if got.Stratum.CoreMs == nil || *got.Stratum.CoreMs != 225 {
		t.Errorf("core_ms = %v, want 225", got.Stratum.CoreMs)
	}
	// The route's inner stops and the typical route arrive intact.
	if got.TemplateMs == nil || *got.TemplateMs != 84.5 || got.FirstPingMs == nil || *got.FirstPingMs != 98 {
		t.Errorf("template %v, ping %v", got.TemplateMs, got.FirstPingMs)
	}
	if len(got.DeliveredEver) != 2 || got.DeliveredEver[1] != "5.6.7.8:8333" {
		t.Errorf("delivered ever: %v", got.DeliveredEver)
	}
	m := got.RouteMedian
	if m == nil || m.Blocks != 100 || m.Template == nil || m.Template.Ms != 295 || m.Template.N != 60 || m.OwnLabel != "My pool" {
		t.Errorf("route median %+v", m)
	}

	// Inside the poll interval the answer is cached - but it must age while it
	// sits there, or a cached copy would claim the block is younger than it is.
	now = now.Add(5 * time.Second)
	again := s.latest(context.Background(), "")
	if calls != 1 {
		t.Errorf("asked the dashboard %d times, want 1", calls)
	}
	if again.AgeMs != 35_000 {
		t.Errorf("cached age %d ms, want 35000", again.AgeMs)
	}

	// The page has heard of a newer block: asked again at once, inside the
	// interval - but only once a second, and not for the block it has.
	s.latest(context.Background(), "00beef")
	if calls != 1 {
		t.Errorf("asked again for the block it had: %d calls", calls)
	}
	newer := strings.Repeat("ab", 32)
	s.latest(context.Background(), newer)
	s.latest(context.Background(), newer)
	if calls != 2 {
		t.Errorf("asked %d times for a newer block within a second, want 2 in all", calls)
	}
	now = now.Add(1100 * time.Millisecond)
	s.latest(context.Background(), newer)
	if calls != 3 {
		t.Errorf("asked %d times after a second, want 3 in all", calls)
	}
}

func TestBlockHashParameter(t *testing.T) {
	for in, want := range map[string]bool{
		strings.Repeat("0a", 32): true, "": false, "00beef": false,
		strings.Repeat("0A", 32): false, strings.Repeat("0g", 32): false,
	} {
		if isBlockHash(in) != want {
			t.Errorf("isBlockHash(%q) = %v", in, !want)
		}
	}
}

func TestDashboardLatestWhileDown(t *testing.T) {
	if offDashboard().latest(context.Background(), "") != nil {
		t.Error(`"off" must not produce a block`)
	}
	s := &dashboardClient{
		url:      "http://127.0.0.1:1/api/health",
		blockURL: "http://127.0.0.1:1/api/blocks/latest",
		client:   &http.Client{Timeout: time.Second},
		every:    time.Minute,
		now:      time.Now,
	}
	if s.latest(context.Background(), "") != nil {
		t.Error("an unreachable dashboard must not produce a block")
	}
}

// Where Core stands on the route, counted from the first job. Negative is a
// real answer - Core can have the block before any pool sends a job - and a
// race with no start instant has no zero to count from at all.
func TestDashboardCoreOffset(t *testing.T) {
	for _, tc := range []struct {
		name      string
		createdAt string
		want      *int64
	}{
		{"core after the first job", "1789900000000", ptr(int64(300))},
		{"core before any job", "1789900000500", ptr(int64(-200))},
		{"no start instant", "0", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/health" {
					w.WriteHeader(http.StatusOK)
					return
				}
				fmt.Fprintf(w, `{"hash":"00beef","height":1,"detectedAt":1789900000300,
					"stratum":{"createdAt":%s,"entries":[{"label":"A","latencyMs":0,"rank":1}]}}`, tc.createdAt)
			}))
			defer srv.Close()
			s := &dashboardClient{
				url: srv.URL + "/api/health", blockURL: srv.URL + "/api/blocks/latest",
				client: srv.Client(), every: time.Minute,
				now: func() time.Time { return time.UnixMilli(1789900010000) },
			}
			got := s.latest(context.Background(), "")
			if got == nil || got.Stratum == nil {
				t.Fatal("no block or no race")
			}
			switch {
			case tc.want == nil && got.Stratum.CoreMs != nil:
				t.Errorf("core_ms = %d, want none", *got.Stratum.CoreMs)
			case tc.want != nil && (got.Stratum.CoreMs == nil || *got.Stratum.CoreMs != *tc.want):
				t.Errorf("core_ms = %v, want %d", got.Stratum.CoreMs, *tc.want)
			}
		})
	}
}

func ptr[T any](v T) *T { return &v }

// A reply past the 64 KB this reads used to cost the block card without a
// word anywhere. It still costs the card - a truncated reply is not one to
// show - but the log now says why, once, instead of nothing every ten seconds.
func TestDashboardSaysSoWhenTheReplyIsTooLarge(t *testing.T) {
	now := time.Date(2026, 10, 3, 12, 0, 0, 0, time.UTC)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" {
			return
		}
		many := make([]string, 4000)
		for i := range many {
			many[i] = fmt.Sprintf(`"[2001:db8::%x]:51234"`, i)
		}
		fmt.Fprintf(w, `{"hash":"00beef","height":1,"detectedAt":%d,"deliveredEver":[%s]}`,
			now.UnixMilli(), strings.Join(many, ","))
	}))
	defer srv.Close()

	var logged bytes.Buffer
	log.SetOutput(&logged)
	defer log.SetOutput(os.Stderr)

	clock := now
	s := &dashboardClient{
		url:      srv.URL + "/api/health",
		blockURL: srv.URL + "/api/blocks/latest",
		client:   srv.Client(),
		every:    time.Hour,
		now:      func() time.Time { return clock },
	}
	if got := s.latest(context.Background(), ""); got != nil {
		t.Fatalf("a truncated reply was shown: %+v", got)
	}
	if !strings.Contains(logged.String(), "64 KB") {
		t.Fatalf("nothing logged about the size; log: %q", logged.String())
	}
	clock = clock.Add(interval)
	s.latest(context.Background(), "")
	if n := strings.Count(logged.String(), "64 KB"); n != 1 {
		t.Errorf("logged %d times, want once while it stays too large", n)
	}
}

// offDashboard is the check a test wants: no dashboard, no request, no timeout.
func offDashboard() *dashboardClient {
	return &dashboardClient{url: "off", now: time.Now}
}

// A block the dashboard could not tell ("unclear": asked and downloaded whole at
// once) passes through; a word the peer list does not know is still dropped.
func TestDashboardReconUnclear(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	for _, c := range []struct{ in, want string }{{"unclear", "unclear"}, {"sideways", ""}} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, `{"hash":"00beef","height":967724,"detectedAt":%d,"recon":%q}`, now.UnixMilli(), c.in)
		}))
		s := &dashboardClient{url: srv.URL + "/api/health", blockURL: srv.URL + "/api/blocks/latest", client: srv.Client(), every: time.Minute, now: func() time.Time { return now }}
		got := s.latest(context.Background(), "")
		srv.Close()
		if got == nil || got.Recon != c.want {
			t.Errorf("recon %q: got %+v", c.in, got)
		}
	}
}

// "No block yet" is said only when the dashboard answered so (a fresh
// install), never when it did not answer: then the page leaves the card out
// instead of "waiting" on a node with hundreds of blocks.
func TestNoBlockYetOnlyWhenTheDashboardSaysSo(t *testing.T) {
	answer := "null"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/blocks/latest" {
			w.Write([]byte(answer))
		}
	}))
	defer srv.Close()
	s := &dashboardClient{url: srv.URL + "/api/health", blockURL: srv.URL + "/api/blocks/latest", client: srv.Client(), every: time.Minute, now: time.Now}
	if b := s.latest(context.Background(), ""); b != nil || !s.noBlockYet() {
		t.Fatalf("answered null: block %v, noBlockYet %v", b, s.noBlockYet())
	}
	answer = "{not json"
	s.blockAt = time.Time{}
	if b := s.latest(context.Background(), ""); b != nil || s.noBlockYet() {
		t.Fatalf("unreadable answer: block %v, noBlockYet %v", b, s.noBlockYet())
	}
	srv.Close()
	down := &dashboardClient{url: srv.URL + "/api/health", blockURL: srv.URL + "/api/blocks/latest", client: &http.Client{Timeout: time.Second}, every: time.Minute, now: time.Now}
	if b := down.latest(context.Background(), ""); b != nil || down.noBlockYet() {
		t.Fatalf("dashboard down: block %v, noBlockYet %v", b, down.noBlockYet())
	}
}
