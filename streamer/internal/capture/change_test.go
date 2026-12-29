package capture

import "testing"

func TestShouldEncodeMonitorSkipsUnchangedFrames(t *testing.T) {
	if !ShouldEncodeMonitor(true, false, false) {
		t.Fatal("first frame must encode")
	}
	if !ShouldEncodeMonitor(false, true, true) {
		t.Fatal("pending keyframe must encode even if the monitor is static")
	}
	if ShouldEncodeMonitor(false, true, false) {
		t.Fatal("unchanged monitor must skip NV12/encode")
	}
	if !ShouldEncodeMonitor(true, true, false) {
		t.Fatal("dirty monitor must encode")
	}
}

func TestFrameHashDetectsPixelChanges(t *testing.T) {
	width, height := 64, 36
	a := make([]byte, width*height*4)
	b := make([]byte, width*height*4)
	for i := range a {
		a[i] = 40
		b[i] = 40
	}
	if FrameChanged(a, b, width, height) {
		t.Fatal("identical frames must hash equal")
	}
	b[100] = 90
	if !FrameChanged(a, b, width, height) {
		t.Fatal("changed pixels must be detected")
	}
}
