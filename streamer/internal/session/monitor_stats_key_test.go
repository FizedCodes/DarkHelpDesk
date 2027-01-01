package session

import (
	"testing"

	"darkhelpdesk/streamer/internal/protocol"
)

func TestPinCapStatsAndTrackFollowMonitorIDWhenEnumerationSwaps(t *testing.T) {
	laptopFirst := []protocol.Monitor{
		{ID: "monitor-1", Name: `\\.\DISPLAY1`, X: 0, Y: 0},
		{ID: "monitor-2", Name: `\\.\DISPLAY4`, X: -1920, Y: 0},
	}
	externalFirst := []protocol.Monitor{
		{ID: "monitor-1", Name: `\\.\DISPLAY4`, X: -1920, Y: 0},
		{ID: "monitor-2", Name: `\\.\DISPLAY1`, X: 0, Y: 0},
	}
	for _, monitors := range [][]protocol.Monitor{laptopFirst, externalFirst} {
		pinnedID := ""
		for _, mon := range monitors {
			if mon.Name == `\\.\DISPLAY4` {
				pinnedID = mon.ID
			}
		}
		index := ResolveMonitorIndex(monitors, pinnedID, nil)
		if index < 0 || monitors[index].ID != pinnedID || monitors[index].Name != `\\.\DISPLAY4` {
			t.Fatalf("pin id %s resolved to %+v in %+v", pinnedID, monitors[index], monitors)
		}
		if got := MonitorFPSCapForLoad(true, index, index, 60, InactiveFPSCap, true, false); got != 60 {
			t.Fatalf("pinned %s cap=%d want 60", pinnedID, got)
		}
		other := 1 - index
		if got := MonitorFPSCapForLoad(true, other, index, 60, InactiveFPSCap, true, false); got != 10 {
			t.Fatalf("unpinned %s cap=%d want 10", monitors[other].ID, got)
		}
		stats := KeyMonitorStats(monitors, map[int]string{index: "pinned-track", other: "background-track"})
		if stats[pinnedID] != "pinned-track" {
			t.Fatalf("stats for %s = %q", pinnedID, stats[pinnedID])
		}
		// The packet tag is the capture index. The tile that shows that track is the same id.
		if monitors[index].ID != pinnedID {
			t.Fatalf("track %d landed on %s, want %s", index, monitors[index].ID, pinnedID)
		}
	}
}

func TestMonitorStatsKeyFollowsCaptureOrderNotPhysicalOrder(t *testing.T) {
	// EnumDisplayMonitors listed the laptop first. The external panel sits to
	// the left, so a physical sort puts DISPLAY4 at tile 0.
	monitors := []protocol.Monitor{
		{ID: "monitor-1", Name: `\\.\DISPLAY1`, X: 0, Y: 0},
		{ID: "monitor-2", Name: `\\.\DISPLAY4`, X: -1920, Y: 0},
	}
	stats := KeyMonitorStats(monitors, map[int]string{
		0: "Intel matched hardware failed",
		1: "NVIDIA zero-copy",
	})
	if MonitorStatsIndex(monitors, "monitor-1") != 0 || MonitorStatsIndex(monitors, "monitor-2") != 1 {
		t.Fatalf("capture index must follow the streamer monitor list")
	}
	if stats["monitor-1"] != "Intel matched hardware failed" {
		t.Fatalf("laptop tile stats = %q", stats["monitor-1"])
	}
	if stats["monitor-2"] != "NVIDIA zero-copy" {
		t.Fatalf("external tile stats = %q", stats["monitor-2"])
	}
	physicalFirst := "monitor-2"
	if stats[physicalFirst] == stats["0"] {
		t.Fatal("physical tile 0 must not inherit capture index 0 stats")
	}
}
