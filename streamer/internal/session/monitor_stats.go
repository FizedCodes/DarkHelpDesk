package session

import "time"

const sentIdleWindow = 1200 * time.Millisecond

// SentMonitorStats reports FPS, bitrate, and idle from frames actually sent.
// A monitor is never idle while a frame left that encoder in the recent window.
func SentMonitorStats(sent int, bytes int, elapsed time.Duration, lastSent time.Time, now time.Time) (fps float64, kbps float64, idle bool) {
	if elapsed <= 0 {
		elapsed = time.Second
	}
	fps = float64(sent) / elapsed.Seconds()
	kbps = float64(bytes*8) / elapsed.Seconds() / 1000
	idle = sent == 0 && (lastSent.IsZero() || now.Sub(lastSent) >= sentIdleWindow)
	if sent > 0 {
		idle = false
	}
	return fps, kbps, idle
}

// IdleWhileSending is the v1.23 accounting rule: sending frames wins over a
// stale dirty/idle bit from capture metadata.
func IdleWhileSending(dirtyIdle bool, sentRecently bool) bool {
	if sentRecently {
		return false
	}
	return dirtyIdle
}
