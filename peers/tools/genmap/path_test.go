package main

import (
	"strings"
	"testing"
)

func TestWriteRing(t *testing.T) {
	var sb strings.Builder
	writeRing(&sb, [][2]int64{{6393, 1746}, {6398, 1744}, {6398, 1744}, {6400, 1753}, {6420, 1762}, {6305, 1748}, {6393, 1746}})
	writeRing(&sb, [][2]int64{{5, 120}, {10, 120}})
	writeRing(&sb, nil)
	// Repeats dropped, ".5" after a number with a dot needs no space, "-"
	// never does, and a whole number keeps its space before ".9".
	want := "M639.3 174.6l.5-.2.2.9 2 .9-11.5-1.4 8.8-.2ZM.5 12l.5 0Z"
	if got := sb.String(); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	if got := tenths(-5); got != "-.5" {
		t.Errorf("tenths(-5) = %q", got)
	}
	if got := tenths(20); got != "2" {
		t.Errorf("tenths(20) = %q", got)
	}
}
