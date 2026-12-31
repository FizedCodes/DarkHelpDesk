package capture

import (
	"time"

	"darkhelpdesk/streamer/internal/protocol"
)

const (
	// ActiveMonitorHold is how long the cursor must stay on a new display
	// before the active monitor switches. Crossing an edge must not flap.
	ActiveMonitorHold = 300 * time.Millisecond
)

// ActiveMonitorTracker applies hysteresis to the cursor's monitor index.
type ActiveMonitorTracker struct {
	current        int
	candidate      int
	candidateSince time.Time
	initialized    bool
	hold           time.Duration
}

// NewActiveMonitorTracker starts with monitor 0 until the first observation.
func NewActiveMonitorTracker() *ActiveMonitorTracker {
	return &ActiveMonitorTracker{hold: ActiveMonitorHold, candidate: -1}
}

// Current is the hysteresis-stable active monitor index.
func (t *ActiveMonitorTracker) Current() int {
	if t == nil {
		return 0
	}
	return t.current
}

// Observe records the monitor that currently contains the cursor.
// The active index changes only after the cursor has stayed on a new
// monitor for the hold duration.
func (t *ActiveMonitorTracker) Observe(index int, now time.Time) (active int, changed bool) {
	if t == nil {
		return index, false
	}
	if t.hold <= 0 {
		t.hold = ActiveMonitorHold
	}
	if index < 0 {
		return t.current, false
	}
	if !t.initialized {
		t.initialized = true
		t.current = index
		t.candidate = -1
		t.candidateSince = time.Time{}
		return t.current, true
	}
	if index == t.current {
		t.candidate = -1
		t.candidateSince = time.Time{}
		return t.current, false
	}
	if t.candidate != index {
		t.candidate = index
		t.candidateSince = now
		return t.current, false
	}
	if now.Sub(t.candidateSince) < t.hold {
		return t.current, false
	}
	t.current = index
	t.candidate = -1
	t.candidateSince = time.Time{}
	return t.current, true
}

// MonitorIndexAtPoint maps a desktop point onto our monitor list.
func MonitorIndexAtPoint(mons []protocol.Monitor, x, y int) int {
	if len(mons) == 0 {
		return 0
	}
	for i, mon := range mons {
		if x >= mon.X && y >= mon.Y && x < mon.X+mon.Width && y < mon.Y+mon.Height {
			return i
		}
	}
	best := 0
	bestDist := int(^uint(0) >> 1)
	for i, mon := range mons {
		cx := mon.X + mon.Width/2
		cy := mon.Y + mon.Height/2
		dx := cx - x
		dy := cy - y
		dist := dx*dx + dy*dy
		if dist < bestDist {
			bestDist = dist
			best = i
		}
	}
	return best
}

// MonitorIndexForHandles maps a MonitorFromPoint HMONITOR onto DXGI outputs.
func MonitorIndexForHandles(handles []uintptr, hmon uintptr) (int, bool) {
	if hmon == 0 {
		return 0, false
	}
	for i, handle := range handles {
		if handle == hmon {
			return i, true
		}
	}
	return 0, false
}

// ResolveCursorMonitor keeps the last active index when GetCursorPos fails.
// Foreground-window changes must not move the active monitor.
func ResolveCursorMonitor(cursorIndex int, cursorOK bool, last int) (int, bool) {
	if !cursorOK {
		return last, false
	}
	if cursorIndex < 0 {
		return last, false
	}
	return cursorIndex, true
}

// MonitorIndexForRect maps a Win32 monitor rect onto our monitor list.
func MonitorIndexForRect(mons []protocol.Monitor, x, y, w, h int) int {
	for i, mon := range mons {
		if mon.X == x && mon.Y == y && mon.Width == w && mon.Height == h {
			return i
		}
	}
	for i, mon := range mons {
		if mon.X == x && mon.Y == y {
			return i
		}
	}
	if w > 0 && h > 0 {
		return MonitorIndexAtPoint(mons, x+w/2, y+h/2)
	}
	return 0
}
