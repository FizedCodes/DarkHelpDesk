package capture

import "testing"

func TestAcquireTimeoutMSTightensAbove30FPS(t *testing.T) {
	if AcquireTimeoutMS(30, true) != 16 {
		t.Fatal("first frame should keep the longer DXGI wait")
	}
	if AcquireTimeoutMS(30, false) != 4 {
		t.Fatal("30 FPS should keep the default DXGI wait")
	}
	if AcquireTimeoutMS(60, false) != 8 {
		t.Fatal("fps above 30 should use an 8 ms DXGI wait")
	}
}
