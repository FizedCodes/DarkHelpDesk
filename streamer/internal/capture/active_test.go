package capture

import (
	"testing"
	"time"

	"darkhelpdesk/streamer/internal/protocol"
)

func TestActiveMonitorHysteresisDoesNotFlapOnEdgeCrossing(t *testing.T) {
	tracker := NewActiveMonitorTracker()
	now := time.Unix(1_700_000_000, 0)
	active, changed := tracker.Observe(0, now)
	if active != 0 || !changed {
		t.Fatalf("first observation active=%d changed=%v", active, changed)
	}

	active, changed = tracker.Observe(1, now.Add(20*time.Millisecond))
	if active != 0 || changed {
		t.Fatal("brief edge crossing must keep the previous monitor")
	}
	active, changed = tracker.Observe(0, now.Add(40*time.Millisecond))
	if active != 0 || changed {
		t.Fatal("returning to the original monitor must cancel the candidate")
	}

	active, changed = tracker.Observe(1, now.Add(80*time.Millisecond))
	if active != 0 || changed {
		t.Fatal("candidate switch must wait for the hold")
	}
	active, changed = tracker.Observe(1, now.Add(80*time.Millisecond+ActiveMonitorHold-time.Millisecond))
	if active != 0 || changed {
		t.Fatal("switch must not happen before 300ms")
	}
	active, changed = tracker.Observe(1, now.Add(80*time.Millisecond+ActiveMonitorHold))
	if active != 1 || !changed {
		t.Fatalf("cursor held on the new monitor must switch, active=%d changed=%v", active, changed)
	}
}

func TestMonitorIndexAtPointMapsCursorToDisplay(t *testing.T) {
	mons := []protocol.Monitor{
		{ID: "monitor-1", X: 0, Y: 0, Width: 1920, Height: 1080},
		{ID: "monitor-2", X: 1920, Y: 0, Width: 1920, Height: 1080},
	}
	if got := MonitorIndexAtPoint(mons, 100, 100); got != 0 {
		t.Fatalf("left monitor index=%d", got)
	}
	if got := MonitorIndexAtPoint(mons, 2000, 100); got != 1 {
		t.Fatalf("right monitor index=%d", got)
	}
	if got := MonitorIndexForRect(mons, 1920, 0, 1920, 1080); got != 1 {
		t.Fatalf("rect map index=%d", got)
	}
}
