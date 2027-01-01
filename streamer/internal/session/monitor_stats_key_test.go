package session

import (
	"testing"

	"darkhelpdesk/streamer/internal/protocol"
)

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
