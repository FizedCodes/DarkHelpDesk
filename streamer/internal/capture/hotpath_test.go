package capture

import "testing"

func TestSingleAdapterHotPathAndSharedLUID(t *testing.T) {
	if !SingleAdapterHotPath(1) || !SingleAdapterHotPath(0) {
		t.Fatal("one adapter must use the PR #19 hot path")
	}
	if SingleAdapterHotPath(2) {
		t.Fatal("hybrid hosts must keep the adapter-aware path")
	}
	if !FramesShareAdapter([]uint64{0x11790, 0x11790}) {
		t.Fatal("MainFrameX monitors share one LUID")
	}
	if FramesShareAdapter([]uint64{0x147b0, 0x13adb}) {
		t.Fatal("hybrid LUIDs must not take the single-adapter path")
	}
}

func TestPacingStaysAtRequestedFPSWhileDirty(t *testing.T) {
	if StaticCaptureFPS(60, 20, true) != 60 {
		t.Fatal("moving frames must not drop to idle capture")
	}
	if AcquireTimeoutMS(60, false) != 8 {
		t.Fatal("PR #19 uses an 8 ms DXGI wait above 30 FPS")
	}
}
