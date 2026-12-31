package encode

import "testing"

func TestScaleMonitorKeepsNative1080pAndCaps4K(t *testing.T) {
	bgra := make([]byte, 1920*8*4)
	w, h, out, _ := ScaleMonitorInto(nil, 1920, 8, bgra, false)
	if w != 1920 || h != 8 || len(out) != len(bgra) {
		t.Fatalf("1080p-class monitor should stay native, got %dx%d", w, h)
	}
	wide := make([]byte, 3840*8*4)
	w, h, _, _ = ScaleMonitorInto(nil, 3840, 8, wide, false)
	if w != 1920 {
		t.Fatalf("4K monitor should downscale to 1920, got %d", w)
	}
	if h != 4 {
		t.Fatalf("scaled height=%d", h)
	}
	w, _, _, _ = ScaleMonitorInto(nil, 1920, 8, bgra, true)
	if w != 1280 {
		t.Fatalf("low-data should cap a monitor at 1280, got %d", w)
	}
}

func TestAllocateMonitorBitrateSharesPrefersActiveDisplay(t *testing.T) {
	shares := AllocateMonitorBitrateShares([]MonitorActivity{{Active: true}, {Active: false}})
	if len(shares) != 2 {
		t.Fatalf("shares=%v", shares)
	}
	if shares[0] < 0.75 || shares[0] > 0.85 {
		t.Fatalf("active monitor share=%v, want ~80%%", shares[0])
	}
	if shares[1] < 0.15 || shares[1] > 0.25 {
		t.Fatalf("idle monitor share=%v, want ~20%%", shares[1])
	}
	equal := AllocateMonitorBitrateShares([]MonitorActivity{{Active: true}, {Active: true}})
	if equal[0] != 0.5 || equal[1] != 0.5 {
		t.Fatalf("two active monitors should split evenly, got %v", equal)
	}
}

func TestAllocateCursorBitrateSharesFollowsActiveMonitor(t *testing.T) {
	busy := AllocateCursorBitrateShares(2, 0, []bool{false, false}, true)
	if busy[0] < 0.65 || busy[0] > 0.75 {
		t.Fatalf("active share=%v want ~70%%", busy[0])
	}
	if busy[1] < 0.25 || busy[1] > 0.35 {
		t.Fatalf("busy inactive share=%v want ~30%%", busy[1])
	}
	idle := AllocateCursorBitrateShares(2, 1, []bool{true, false}, true)
	if idle[1] < 0.85 {
		t.Fatalf("active monitor should take unused idle budget, got %v", idle)
	}
	if idle[0] <= 0 || idle[0] > 0.12 {
		t.Fatalf("idle monitor should keep only a keepalive share, got %v", idle[0])
	}
	single := AllocateCursorBitrateShares(2, 0, []bool{false, false}, false)
	if single[0] != 1 || single[1] != 1 {
		t.Fatalf("single-monitor view must not split bitrate, got %v", single)
	}
}
