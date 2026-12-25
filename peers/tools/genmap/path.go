package main

import (
	"strconv"
	"strings"
)

// writeRing writes one closed ring as an SVG subpath. Points are in tenths
// of a pixel, already rounded, so every step is exact: the start is
// absolute (M), each further point a relative step from the one before (l,
// repeated implicitly), which spends far fewer digits than an absolute
// "L x y" per point and draws the very same outline. Consecutive repeats are
// dropped. Each ring starts with its own absolute M, so rings concatenate.
func writeRing(sb *strings.Builder, pts [][2]int64) {
	var lastX, lastY int64
	n := 0
	dot := false // the number written last has a decimal point
	for _, p := range pts {
		if n > 0 && p[0] == lastX && p[1] == lastY {
			continue
		}
		switch n {
		case 0:
			sb.WriteByte('M')
			dot = writeNum(sb, p[0], true, false)
			dot = writeNum(sb, p[1], false, dot)
		case 1:
			sb.WriteByte('l')
			dot = writeNum(sb, p[0]-lastX, true, false)
			dot = writeNum(sb, p[1]-lastY, false, dot)
		default:
			dot = writeNum(sb, p[0]-lastX, false, dot)
			dot = writeNum(sb, p[1]-lastY, false, dot)
		}
		lastX, lastY = p[0], p[1]
		n++
	}
	if n > 0 {
		sb.WriteByte('Z')
	}
}

// writeNum writes v tenths as a short SVG number ("12.3", ".5", "-.5", "7")
// and tells whether it has a decimal point. A space goes before it only
// where the path grammar needs one: not after a command letter, not before
// a minus, and not before ".5" when the number before already has its dot.
func writeNum(sb *strings.Builder, v int64, afterCommand, prevDot bool) bool {
	s := tenths(v)
	if !afterCommand && s[0] != '-' && !(s[0] == '.' && prevDot) {
		sb.WriteByte(' ')
	}
	sb.WriteString(s)
	return strings.IndexByte(s, '.') >= 0
}

func tenths(v int64) string {
	neg := v < 0
	if neg {
		v = -v
	}
	whole, frac := v/10, v%10
	s := ""
	if whole != 0 || frac == 0 {
		s = strconv.FormatInt(whole, 10)
	}
	if frac != 0 {
		s += "." + strconv.FormatInt(frac, 10)
	}
	if neg {
		s = "-" + s
	}
	return s
}
