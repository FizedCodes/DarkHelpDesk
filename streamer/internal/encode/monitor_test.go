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
	if busy[0] != 1 {
		t.Fatalf("active share=%v want PR #19 full per-encoder target", busy[0])
	}
	if busy[1] < 0.50 || busy[1] > 0.60 {
		t.Fatalf("inactive share=%v want 50-60%% of active", busy[1])
	}
	idle := AllocateCursorBitrateShares(2, 1, []bool{true, false}, true)
	if idle[1] != 1 {
		t.Fatalf("active monitor must keep the full q-level target, got %v", idle)
	}
	if idle[0] < 0.50 || idle[0] > 0.60 {
		t.Fatalf("inactive monitor share=%v want 50-60%%", idle[0])
	}
	single := AllocateCursorBitrateShares(2, 0, []bool{false, false}, false)
	if single[0] != 1 || single[1] != 1 {
		t.Fatalf("single-monitor view must not split bitrate, got %v", single)
	}
	active := MonitorBitrateTarget(6, false, 1920, 1, busy[0])
	if active != BitrateForQuality(6, false, 1920) {
		t.Fatalf("active target=%d want PR #19 q6 %d", active, BitrateForQuality(6, false, 1920))
	}
	background := MonitorBitrateTarget(6, false, 1920, 0.2, busy[1])
	if background < BackgroundBitrateFloor(6, false) {
		t.Fatalf("background target=%d below floor %d", background, BackgroundBitrateFloor(6, false))
	}
}

type fakeCodecAPI struct {
	mean     uint32
	readback uint32
}

func (f *fakeCodecAPI) SetMeanBitRate(v uint32) {
	f.mean = v
	f.readback = v
}

func (f *fakeCodecAPI) GetMeanBitRate() uint32 { return f.readback }

func TestActiveMonitorBitrateReadbackMatchesPR19(t *testing.T) {
	api := &fakeCodecAPI{}
	target := MonitorBitrateTarget(6, false, 1920, 1, 1)
	api.SetMeanBitRate(uint32(target))
	if api.GetMeanBitRate() != uint32(BitrateForQuality(6, false, 1920)) {
		t.Fatalf("readback=%d want %d", api.GetMeanBitRate(), BitrateForQuality(6, false, 1920))
	}
	if target != 6_000_000 {
		t.Fatalf("q6 active target=%d want 6000000", target)
	}
}
