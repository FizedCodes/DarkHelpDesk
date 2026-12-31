package capture

import (
	"testing"
	"time"

	"darkhelpdesk/streamer/internal/protocol"
)

func TestActiveMonitorDwellWaits500ms(t *testing.T) {
	tracker := NewActiveMonitorTrackerHold(ActiveMonitorDwell)
	now := time.Unix(1_700_000_000, 0)
	active, changed := tracker.Observe(0, now)
	if active != 0 || !changed {
		t.Fatalf("first observation active=%d changed=%v", active, changed)
	}
	active, changed = tracker.Observe(1, now.Add(20*time.Millisecond))
	if active != 0 || changed {
		t.Fatal("passing mouse must not flip immediately")
	}
	active, changed = tracker.Observe(1, now.Add(20*time.Millisecond+ActiveMonitorDwell-time.Millisecond))
	if active != 0 || changed {
		t.Fatal("switch must wait for the 500ms dwell")
	}
	active, changed = tracker.Observe(1, now.Add(20*time.Millisecond+ActiveMonitorDwell))
	if active != 1 || !changed {
		t.Fatalf("held cursor must switch after dwell, active=%d changed=%v", active, changed)
	}
}

func TestResolveActiveMonitorUsesForegroundWhenCursorHiddenOrClipped(t *testing.T) {
	index, ok := ResolveActiveMonitor(0, true, 1, true, true, 0)
	if !ok || index != 1 {
		t.Fatalf("hidden/clipped cursor must use foreground monitor, index=%d ok=%v", index, ok)
	}
	index, ok = ResolveActiveMonitor(0, true, 1, true, false, 0)
	if !ok || index != 0 {
		t.Fatalf("visible cursor must keep cursor monitor, index=%d ok=%v", index, ok)
	}
	index, ok = ResolveActiveMonitor(0, false, 1, false, true, 1)
	if ok || index != 1 {
		t.Fatalf("failed lookups must keep last, index=%d ok=%v", index, ok)
	}
}

func TestCursorLockedOrHidden(t *testing.T) {
	if !CursorLockedOrHidden(false, false) {
		t.Fatal("missing CURSOR_SHOWING is hidden")
	}
	if !CursorLockedOrHidden(true, true) {
		t.Fatal("clip smaller than the virtual desktop is locked")
	}
	if CursorLockedOrHidden(true, false) {
		t.Fatal("visible unclipped cursor is free")
	}
}

func TestHMONITORMappingStillUsedForForeground(t *testing.T) {
	handles := []uintptr{0x1001, 0x2002}
	if index, ok := MonitorIndexForHandles(handles, 0x2002); !ok || index != 1 {
		t.Fatalf("HMONITOR mapping drifted index=%d ok=%v", index, ok)
	}
	_ = protocol.Monitor{}
}
