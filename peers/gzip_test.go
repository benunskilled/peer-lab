package main

import (
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

// Text comes packed when the browser takes gzip and plain when it does not;
// an image and a range request are never packed.
func TestGzipped(t *testing.T) {
	h := newHandler(&source{now: time.Now, fetch: mockPeers}, offDashboard())
	get := func(path string, hdr map[string]string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", path, nil)
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	gz := map[string]string{"Accept-Encoding": "gzip, deflate, br"}

	rec := get("/api/peers", gz)
	if rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("peer list not packed: %v", rec.Header())
	}
	zr, err := gzip.NewReader(rec.Body)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	var snap snapshot
	if err := json.Unmarshal(body, &snap); err != nil || len(snap.Peers) == 0 {
		t.Fatalf("packed peer list does not unpack to peers: %v", err)
	}

	for _, path := range []string{"/app.js", "/world.json"} {
		if rec := get(path, gz); rec.Code != 200 || rec.Header().Get("Content-Encoding") != "gzip" || rec.Header().Get("Content-Length") != "" {
			t.Errorf("%s: HTTP %d, encoding %q, length %q", path, rec.Code, rec.Header().Get("Content-Encoding"), rec.Header().Get("Content-Length"))
		}
	}
	if rec := get("/api/peers", nil); rec.Header().Get("Content-Encoding") != "" || !json.Valid(rec.Body.Bytes()) {
		t.Error("a browser without gzip got a packed answer")
	}
	if rec := get("/app.js", map[string]string{"Accept-Encoding": "gzip", "Range": "bytes=0-9"}); rec.Header().Get("Content-Encoding") != "" {
		t.Error("a range request was packed")
	}
}

// Review G9 (15.11.2026): "*;q=1, gzip;q=0" means never gzip. One list of
// cases for this and the dashboard's copy (app/test/dashboard-api.test.js).
func TestAcceptsGzipSharedCases(t *testing.T) {
	raw, err := os.ReadFile("testdata/accept-encoding.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases [][2]any
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		if got := acceptsGzip(c[0].(string)); got != c[1].(bool) {
			t.Errorf("acceptsGzip(%q) = %v, want %v", c[0], got, c[1])
		}
	}
}

// The page's two files carry a strong tag, one for the packed and one for
// the plain copy, and a browser that sends its tag back gets an empty 304.
func TestStaticFilesRevalidate(t *testing.T) {
	h := newHandler(&source{now: time.Now, fetch: mockPeers}, offDashboard())
	get := func(path string, hdr map[string]string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", path, nil)
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	for _, path := range []string{"/app.js", "/world.json"} {
		plain := get(path, nil)
		packed := get(path, map[string]string{"Accept-Encoding": "gzip"})
		tag, gzTag := plain.Header().Get("ETag"), packed.Header().Get("ETag")
		if plain.Code != 200 || packed.Code != 200 || len(tag) < 10 || tag[0] != '"' || gzTag == "" || tag == gzTag {
			t.Fatalf("%s: HTTP %d/%d, tags %q %q", path, plain.Code, packed.Code, tag, gzTag)
		}
		if again := get(path, nil).Header().Get("ETag"); again != tag {
			t.Errorf("%s: tag changed between requests: %q, %q", path, tag, again)
		}
		for _, rec := range []*httptest.ResponseRecorder{plain, packed} {
			if cc := rec.Header().Get("Cache-Control"); cc != "no-cache" {
				t.Errorf("%s: Cache-Control %q", path, cc)
			}
		}

		rec := get(path, map[string]string{"If-None-Match": tag})
		if rec.Code != 304 || rec.Body.Len() != 0 || rec.Header().Get("ETag") != tag {
			t.Errorf("%s plain: HTTP %d, %d bytes, tag %q", path, rec.Code, rec.Body.Len(), rec.Header().Get("ETag"))
		}
		rec = get(path, map[string]string{"If-None-Match": gzTag, "Accept-Encoding": "gzip"})
		if rec.Code != 304 || rec.Body.Len() != 0 || rec.Header().Get("Content-Encoding") != "" {
			t.Errorf("%s packed: HTTP %d, %d bytes, encoding %q", path, rec.Code, rec.Body.Len(), rec.Header().Get("Content-Encoding"))
		}
		// The other copy's tag, or an old one, brings the file.
		if rec := get(path, map[string]string{"If-None-Match": tag, "Accept-Encoding": "gzip"}); rec.Code != 200 || rec.Header().Get("Content-Encoding") != "gzip" {
			t.Errorf("%s: plain tag answered a packed request with HTTP %d", path, rec.Code)
		}
		if rec := get(path, map[string]string{"If-None-Match": `"0000"`}); rec.Code != 200 || rec.Body.Len() == 0 {
			t.Errorf("%s: unknown tag answered with HTTP %d", path, rec.Code)
		}
	}
}
