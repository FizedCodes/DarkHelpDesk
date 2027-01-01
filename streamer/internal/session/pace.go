package session

import "time"

const (
	// InactiveFPSCap is the All-view encode rate for every monitor that does
	// not currently contain the cursor.
	InactiveFPSCap = 30
)

// AllMonitorView reports whether the viewer asked for every display.
func AllMonitorView(monitor string) bool {
	return monitor == "" || monitor == "all"
}

// MonitorFPSCap is the requested FPS on a single-monitor view. In All view the
// active monitor keeps the requested rate and every other monitor is capped.
func MonitorFPSCap(allView bool, index, active, requested, inactiveCap int) int {
	if requested <= 0 {
		requested = 60
	}
	if !allView || index == active {
		return requested
	}
	if inactiveCap <= 0 {
		inactiveCap = InactiveFPSCap
	}
	if inactiveCap > requested {
		return requested
	}
	return inactiveCap
}

// EncodeDue reports whether a monitor may emit another frame at fps.
// The comparison uses capture timestamps so encode duration cannot steal the
// next slot. A cap delays a dirty frame; it never drops it.
func EncodeDue(last time.Time, now time.Time, fps int) bool {
	if last.IsZero() {
		return true
	}
	if fps <= 0 {
		fps = 60
	}
	interval := time.Second / time.Duration(fps)
	// Allow a little capture jitter so a 60 FPS active monitor is not halved.
	slack := interval / 8
	return now.Sub(last)+slack >= interval
}

// ActiveMonitorNeedsPace is false when the monitor is allowed the capture rate.
// Those displays follow PR #19 and encode every dirty capture.
func ActiveMonitorNeedsPace(fpsCap, requested int) bool {
	if requested <= 0 {
		requested = 60
	}
	return fpsCap > 0 && fpsCap < requested
}
