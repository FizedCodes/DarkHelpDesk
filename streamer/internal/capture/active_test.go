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

func TestHMONITORMappingUsesDXGIOutputHandles(t *testing.T) {
	handles := []uintptr{0x1001, 0x2002}
	if index, ok := MonitorIndexForHandles(handles, 0x2002); !ok || index != 1 {
		t.Fatalf("second DXGI output index=%d ok=%v", index, ok)
	}
	if index, ok := MonitorIndexForHandles(handles, 0x1001); !ok || index != 0 {
		t.Fatalf("first DXGI output index=%d ok=%v", index, ok)
	}
	if _, ok := MonitorIndexForHandles(handles, 0x9999); ok {
		t.Fatal("unknown HMONITOR must not invent an index")
	}
}

func TestActiveMonitorStableWhenCursorUnreadAndForegroundWouldChange(t *testing.T) {
	tracker := NewActiveMonitorTracker()
	now := time.Unix(1_700_000_000, 0)
	active, _ := tracker.Observe(1, now)
	if active != 1 {
		t.Fatalf("cursor on monitor 1, active=%d", active)
	}
	index, ok := ResolveCursorMonitor(0, false, tracker.Current())
	if ok {
		t.Fatal("failed GetCursorPos must keep the last active monitor")
	}
	if index != 1 {
		t.Fatalf("kept active=%d want 1", index)
	}
	held, changed := tracker.Observe(tracker.Current(), now.Add(50*time.Millisecond))
	if held != 1 || changed {
		t.Fatal("constant cursor monitor must not flap")
	}
	fg, fgOK := ForegroundMonitorIndex(nil)
	if fgOK || fg != 0 {
		t.Fatal("foreground window must not drive the active monitor")
	}
}
