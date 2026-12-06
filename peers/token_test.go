package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTokenGuardsPeerDataOnly(t *testing.T) {
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })
	h := withToken("s3cret", ok)
	for _, c := range []struct {
		path, token string
		want        int
	}{
		{"/api/peerinfo", "", http.StatusForbidden},
		{"/api/peers", "wrong", http.StatusForbidden},
		{"/api/kinds", "", http.StatusForbidden},
		{"/api/peerinfo", "s3cret", http.StatusOK},
		{"/api/health", "", http.StatusOK},
		{"/app.js", "", http.StatusOK},
	} {
		req := httptest.NewRequest("GET", c.path, nil)
		if c.token != "" {
			req.Header.Set(tokenHeader, c.token)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != c.want {
			t.Errorf("%s with %q: %d, want %d", c.path, c.token, rec.Code, c.want)
		}
	}
	rec := httptest.NewRecorder()
	withToken("", ok).ServeHTTP(rec, httptest.NewRequest("GET", "/api/peerinfo", nil))
	if rec.Code != http.StatusOK {
		t.Errorf("no token set: %d, want open", rec.Code)
	}
}
