package main

import (
	"crypto/subtle"
	"net/http"
)

// tokenHeader carries PEERS_TOKEN on every request the app's own services
// make here: the dashboard's /peers/ proxy and the profiler's peer list.
const tokenHeader = "X-Peer-Lab-Token"

// withToken answers the three routes that carry peer data only to a request
// with the app's token. Umbrel puts every app on one network, and without it
// any other app could read this node's peers here (R-0512-04). The page's
// files and the health check stay open: they hold nothing of the node's.
// An empty token (development, the demo) leaves everything open.
func withToken(token string, next http.Handler) http.Handler {
	if token == "" {
		return next
	}
	want := []byte(token)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/peers", "/api/kinds", "/api/peerinfo":
			if subtle.ConstantTimeCompare([]byte(r.Header.Get(tokenHeader)), want) != 1 {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}
