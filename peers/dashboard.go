package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

// The dashboard, the app's other service, measures which of these peers
// actually delivers each block first and reads who mined it. This asks it for
// the newest block, container to container on the app's own network, for the
// block card and the stars on the map.
//
// It is the same app, but a separate process that may still be starting or
// restarting: a miss is silent and simply means no block card for a while.
const dashboardDefault = "http://dashboard:8788/api/health"

// How long a delivered block is worth pointing at. Long enough to notice on a
// dashboard somebody just opened, short enough that a star never turns into
// decoration: after two minutes the block is history and the map goes back to
// showing connections.
const blockMarkFor = 2 * time.Minute

// The most of /api/blocks/latest this reads. The reply is a few kilobytes;
// the limit is a guard against a reply gone wrong, not a budget.
const blockReplyLimit = 64 << 10

const dashboardRetryEvery = 30 * time.Second

type dashboardClient struct {
	url      string
	blockURL string
	// PEERS_TOKEN: the dashboard hands peer data only to the app's own
	// services and Umbrel's proxy (R-0712-06), and the block card holds the
	// addresses of the peers that brought it.
	token  string
	client *http.Client
	every  time.Duration
	now    func() time.Time

	mu        sync.Mutex
	checkedAt time.Time
	present   bool

	lastProblem     string // the last reply problem logged, so it is logged once
	blockAt         time.Time
	blockDetectedAt int64
	block           *lastBlock
	// The dashboard answered, and had no block yet: a fresh install. Told
	// apart from a dashboard that did not answer, which also leaves block nil
	// - the page says "waiting for the next block" only for the first.
	empty bool
	// When a page last asked past the cache for a block it had just heard
	// of: at most once a second, whatever the pages ask.
	askedAt time.Time
}

type stratumRace struct {
	Entries []stratumEntry `json:"entries,omitempty"`
	// When this node's Core had the block, counted from the first new job any
	// pool sent here - the race's zero. Both instants come from the dashboard,
	// taken on one machine by one clock: the ZMQ announcement and the first
	// notify. Negative when Core had the block before any pool sent a job,
	// which does happen. A pointer because zero is a real answer.
	//
	// When the block was found cannot be known - the header's time is set by
	// the miner, in whole seconds - which is exactly why the first job is the
	// zero: it is the earliest moment the block is visible from here.
	CoreMs *int64 `json:"core_ms,omitempty"`
}

// One stop of the typical route: its median and over how many blocks.
type medianStop struct {
	Ms float64 `json:"ms"`
	N  int     `json:"n"`
}

type routeMedian struct {
	Blocks   int         `json:"blocks"`
	Core     *medianStop `json:"core,omitempty"`
	Peer     *medianStop `json:"peer,omitempty"`
	Own      *medianStop `json:"own,omitempty"`
	OwnLabel string      `json:"own_label,omitempty"`
	// Transactions per template, the median over the same blocks.
	Tx *medianStop `json:"tx,omitempty"`
	// The stretches as durations, block by block: peer to Core, Core to the
	// own pool's job. The gap between two stops' medians is not that.
	Gaps *routeGaps `json:"gaps,omitempty"`
}

type routeGaps struct {
	Core *medianStop `json:"core,omitempty"`
	Own  *medianStop `json:"own,omitempty"`
}

// How blocks were rebuilt from their compact form over a day or a week, as
// The dashboard counted them: from the mempool alone, after asking for missing
// transactions (and what came back on average), or downloaded whole.
type reconWindow struct {
	Blocks        int    `json:"blocks"`
	Mempool       int    `json:"mempool"`
	Asked         int    `json:"asked"`
	Full          int    `json:"full"`
	AskedAvgBytes *int64 `json:"asked_avg_bytes,omitempty"`
	// What asking cost: one round trip to the peer that sent the block, its
	// ping, median over the asked blocks. Absent with too few of them.
	AskedPingMs *int64 `json:"asked_ping_ms,omitempty"`
}

type stratumEntry struct {
	Label string `json:"label"`
	Own   bool   `json:"own,omitempty"` // a pool the owner added, not one of the public ones
	// A pool app on this Umbrel: only those are stops on this node's route.
	Local     bool     `json:"local,omitempty"`
	LatencyMs *float64 `json:"latency_ms"` // null means it sent nothing in time
	Rank      *int     `json:"rank"`
	Miss      bool     `json:"miss,omitempty"`
	// Whether its first job carried transactions; absent when not recorded.
	WithTxs *bool `json:"with_txs,omitempty"`
}

// What the dashboard says about the newest block. Its own fields are the
// short pool name, the full one, and the addresses the dashboard credited with
// delivering it - the same strings Core reports here, ports and all, so they
// match the peer list without any guessing.
type lastBlock struct {
	Hash       string   `json:"hash,omitempty"`
	Height     int64    `json:"height,omitempty"`
	Pool       string   `json:"pool,omitempty"`
	PoolName   string   `json:"pool_name,omitempty"`
	PoolTag    string   `json:"pool_tag,omitempty"`
	PoolSource string   `json:"pool_source,omitempty"`
	FirstPeers []string `json:"first_peers,omitempty"`
	// The same block from the mining side: which pool turned it into fresh
	// work first, and how far behind the others were. Absent when the dashboard
	// recorded no race for it, which is the normal case with Stratum Race off.
	Stratum *stratumRace `json:"stratum,omitempty"`
	// The delivering peer's lowest ping from the snapshot that credited it,
	// for the route's hop into Core. Absent on blocks recorded before the
	// dashboard measured it.
	FirstPingMs *float64 `json:"first_ping_ms,omitempty"`
	// Whether that peer was one of Core's high-bandwidth peers just before
	// the block (1 or 0): it decides how many pings the hop into Core takes.
	// Absent where the dashboard did not know, or is older than this.
	FirstHb *int `json:"first_hb,omitempty"`
	// How many peers fit the moment the block came: more than one, and
	// nobody is credited (first_peers stays empty).
	FirstCount *int `json:"first_count,omitempty"`
	// How many transactions that template carried: a pool spends time on
	// every one, so this is why one block's job is slower than the next.
	TemplateTx *int `json:"template_tx,omitempty"`
	// The same route for the typical block, the median over the last hundred.
	RouteMedian *routeMedian `json:"route_median,omitempty"`
	// How Core put this block together from its compact form: "mempool",
	// "asked" (with the bytes that came back) or "full". Absent where the
	// dashboard could not tell, or is older than this.
	Recon             string `json:"recon,omitempty"`
	ReconMissingBytes *int64 `json:"recon_missing_bytes,omitempty"`
	// The block's size in bytes, to show what was missing as a share of it.
	BlockSize *int64 `json:"block_size,omitempty"`
	// The same over the last hundred blocks, the card's "typical" window.
	ReconLast100 *reconWindow `json:"recon_last100,omitempty"`
	// Every address the dashboard has ever credited with delivering a block
	// first. The tables tint those rows.
	DeliveredEver []string `json:"delivered_ever,omitempty"`
	// Age at the moment this snapshot was built, from the clock both services
	// share - the browser adds however long its copy has been sitting there
	// rather than comparing two clocks that may disagree.
	AgeMs int64 `json:"age_ms"`
	// How long a browser should keep the mark, so the rule lives in one place.
	MarkForMs int64 `json:"mark_for_ms"`
}

func newDashboardClient() *dashboardClient {
	url := os.Getenv("DASHBOARD_HEALTH_URL")
	if url == "" {
		url = dashboardDefault
	}
	if url != "off" && !strings.HasSuffix(url, "/api/health") {
		// The block card's address is built from this one.
		log.Printf("DASHBOARD_HEALTH_URL %q does not end in /api/health: the block card will ask %s", url, strings.TrimSuffix(url, "/api/health")+"/api/blocks/latest")
	}
	return &dashboardClient{
		url:      url,
		blockURL: strings.TrimSuffix(url, "/api/health") + "/api/blocks/latest",
		token:    os.Getenv("PEERS_TOKEN"),
		now:      time.Now,
		client:   &http.Client{Timeout: 2 * time.Second},
		// Once it answers, it stays up: asking whether it is there once every
		// five minutes is plenty, and a dashboard that is down costs no
		// request per poll.
		every: 5 * time.Minute,
	}
}

// clock is s.now, or the wall clock for a check built without one.
func (s *dashboardClient) clock() time.Time {
	if s.now == nil {
		return time.Now()
	}
	return s.now()
}

// up reports whether the dashboard answered recently. Never blocks longer
// than the client timeout, and only that rarely.
func (s *dashboardClient) up(ctx context.Context) bool {
	if s.url == "off" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// A miss is asked again sooner: after an update the dashboard may still
	// be starting when this service asks.
	wait := s.every
	if !s.present {
		wait = dashboardRetryEvery
	}
	if !s.checkedAt.IsZero() && s.clock().Sub(s.checkedAt) < wait {
		return s.present
	}
	// The probe is this app's, not the browser's: tied to the incoming request
	// it was cancelled whenever a dashboard went away mid-poll, and that
	// cancellation was then remembered as "down" for the next five
	// minutes - the block card vanished for everyone. The lock is held across the
	// call, so pollers arriving meanwhile still share this one probe.
	req, err := http.NewRequestWithContext(context.WithoutCancel(ctx), http.MethodGet, s.url, nil)
	if err != nil {
		s.checkedAt, s.present = s.clock(), false
		return false
	}
	resp, err := s.client.Do(req)
	if err != nil {
		// A dashboard that is not there is an answer too: remembered, or it
		// costs a request per poll.
		s.checkedAt, s.present = s.clock(), false
		return false
	}
	defer resp.Body.Close()
	s.checkedAt, s.present = s.clock(), resp.StatusCode == http.StatusOK
	return s.present
}

// noBlockYet: the dashboard's last answer was that it has seen no block yet
// (not that it did not answer).
func (s *dashboardClient) noBlockYet() bool {
	if s.url == "off" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.present && s.block == nil && s.empty
}

// latest returns the newest block the dashboard knows about, or nil when it
// is down, did not answer, or has not seen a block yet.
//
// Asked at most once per poll interval, with a two-second timeout: a slow or
// missing dashboard holds the peer list up by that much at most, and costs it
// nothing but the block card. want is the hash of a block the page has just
// heard of from the dashboard's own event stream: a cached answer without it
// is asked again at once, not at the end of the interval.
func (s *dashboardClient) latest(ctx context.Context, want string) *lastBlock {
	if s.url == "off" || !s.up(ctx) {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.clock()
	stale := want != "" && (s.block == nil || s.block.Hash != want) && now.Sub(s.askedAt) >= time.Second
	if stale {
		s.askedAt = now
	}
	if !stale && !s.blockAt.IsZero() && now.Sub(s.blockAt) < interval {
		return s.withAge(s.block, now)
	}
	// A dashboard that answers badly has answered: no block for this window,
	// so a broken dashboard costs one request per interval and no more.
	miss := func() *lastBlock {
		s.blockAt, s.block, s.empty = now, nil, false
		return nil
	}
	// Detached from the browser request for the same reason as the probe
	// above: a dashboard that goes away must not blank the block card for
	// every other dashboard until the window runs out.
	req, err := http.NewRequestWithContext(context.WithoutCancel(ctx), http.MethodGet, s.blockURL, nil)
	if err != nil {
		return miss()
	}
	if s.token != "" {
		req.Header.Set(tokenHeader, s.token)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return miss()
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return miss()
	}
	// The dashboard's own shape: decoded here and handed on in the peer
	// list's vocabulary.
	var got struct {
		Hash       string   `json:"hash"`
		Height     int64    `json:"height"`
		DetectedAt int64    `json:"detectedAt"`
		Pool       string   `json:"pool"`
		PoolName   string   `json:"poolName"`
		PoolTag    string   `json:"poolTag"`
		PoolSource string   `json:"poolSource"`
		FirstPeers []string `json:"firstPeers"`
		Stratum    *struct {
			CreatedAt int64 `json:"createdAt"`
			Entries   []struct {
				Label     string   `json:"label"`
				Own       bool     `json:"own"`
				Local     bool     `json:"local"`
				LatencyMs *float64 `json:"latencyMs"`
				Rank      *int     `json:"rank"`
				Miss      bool     `json:"miss"`
				WithTxs   *bool    `json:"withTxs"`
			} `json:"entries"`
		} `json:"stratum"`
		TemplateTx    *int     `json:"templateTx"`
		FirstPingMs   *float64 `json:"firstPingMs"`
		FirstHb       *int     `json:"firstHb"`
		FirstCount    *int     `json:"firstCount"`
		DeliveredEver []string `json:"deliveredEver"`
		Recon         *string  `json:"recon"`
		ReconMissing  *int64   `json:"reconMissingBytes"`
		BlockSize     *int64   `json:"blockSize"`
		ReconLast100  *struct {
			Blocks, Mempool, Asked, Full int
			AskedAvgBytes                *int64 `json:"askedAvgBytes"`
			AskedPingMs                  *int64 `json:"askedPingMs"`
		} `json:"reconLast100"`
		RouteMedian *struct {
			Blocks   int         `json:"blocks"`
			Core     *medianStop `json:"core"`
			Peer     *medianStop `json:"peer"`
			Own      *medianStop `json:"own"`
			OwnLabel string      `json:"ownLabel"`
			Tx       *medianStop `json:"tx"`
			Gaps     *routeGaps  `json:"gaps"`
		} `json:"routeMedian"`
	}
	// Read one byte past the limit, so a reply that does not fit is told apart
	// from one that merely ends there. Either way there is no card to show -
	// a truncated reply is not one to trust - but a reply too large to read
	// used to cost the card without a word, so the log now says which it was,
	// once, rather than nothing on every poll.
	body, err := io.ReadAll(io.LimitReader(resp.Body, blockReplyLimit+1))
	switch {
	case err != nil:
		s.problem(fmt.Sprintf("reading the dashboard's latest block failed: %v", err))
		return miss()
	case len(body) > blockReplyLimit:
		s.problem("the dashboard's latest block reply is larger than 64 KB - the block card is left out")
		return miss()
	}
	if err := json.Unmarshal(body, &got); err != nil || got.DetectedAt == 0 {
		if err != nil {
			s.problem(fmt.Sprintf("the dashboard's latest block reply could not be read: %v", err))
		}
		miss()
		s.empty = err == nil && strings.TrimSpace(string(body)) == "null"
		return nil
	}
	s.problem("")
	s.empty = false
	age := now.UnixMilli() - got.DetectedAt
	if age < 0 {
		age = 0
	}
	var race *stratumRace
	if got.Stratum != nil {
		race = &stratumRace{}
		if got.Stratum.CreatedAt > 0 {
			ms := got.DetectedAt - got.Stratum.CreatedAt
			race.CoreMs = &ms
		}
		for _, e := range got.Stratum.Entries {
			race.Entries = append(race.Entries, stratumEntry{
				Label: e.Label, Own: e.Own, Local: e.Local, LatencyMs: e.LatencyMs, Rank: e.Rank, Miss: e.Miss, WithTxs: e.WithTxs,
			})
		}
	}
	var med *routeMedian
	if m := got.RouteMedian; m != nil && m.Blocks > 0 {
		med = &routeMedian{Blocks: m.Blocks, Core: m.Core, Peer: m.Peer, Own: m.Own, OwnLabel: m.OwnLabel, Tx: m.Tx, Gaps: m.Gaps}
	}
	window := func(blocks, mempool, asked, full int, avg, ping *int64) *reconWindow {
		if blocks <= 0 {
			return nil
		}
		return &reconWindow{Blocks: blocks, Mempool: mempool, Asked: asked, Full: full, AskedAvgBytes: avg, AskedPingMs: ping}
	}
	var reconLast *reconWindow
	if l := got.ReconLast100; l != nil {
		reconLast = window(l.Blocks, l.Mempool, l.Asked, l.Full, l.AskedAvgBytes, l.AskedPingMs)
	}
	recon := ""
	if got.Recon != nil {
		switch *got.Recon {
		case "mempool", "asked", "full", "unclear":
			recon = *got.Recon
		}
	}
	s.blockAt = now
	s.block = &lastBlock{
		Hash:              got.Hash,
		Height:            got.Height,
		Pool:              got.Pool,
		PoolName:          got.PoolName,
		PoolTag:           got.PoolTag,
		PoolSource:        got.PoolSource,
		FirstPeers:        got.FirstPeers,
		Stratum:           race,
		TemplateTx:        got.TemplateTx,
		FirstPingMs:       got.FirstPingMs,
		FirstHb:           got.FirstHb,
		FirstCount:        got.FirstCount,
		RouteMedian:       med,
		Recon:             recon,
		ReconMissingBytes: got.ReconMissing,
		BlockSize:         got.BlockSize,
		ReconLast100:      reconLast,
		DeliveredEver:     got.DeliveredEver,
		AgeMs:             age,
		MarkForMs:         blockMarkFor.Milliseconds(),
	}
	// Keep the arrival instant rather than the age, so a cached copy handed
	// out nine seconds later does not claim to be nine seconds younger.
	s.blockDetectedAt = got.DetectedAt
	return s.block
}

// problem logs a reply problem once, and forgets it when the reply is fine
// again. Called with s.mu held.
func (s *dashboardClient) problem(p string) {
	if p != "" && p != s.lastProblem {
		log.Printf("%s", p)
	}
	s.lastProblem = p
}

func (s *dashboardClient) withAge(b *lastBlock, now time.Time) *lastBlock {
	if b == nil {
		return nil
	}
	out := *b
	out.AgeMs = now.UnixMilli() - s.blockDetectedAt
	if out.AgeMs < 0 {
		out.AgeMs = 0
	}
	return &out
}
