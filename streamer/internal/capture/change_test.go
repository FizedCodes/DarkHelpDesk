package capture

import (
	"testing"
	"time"
)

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
	b[0] = 90
	if !FrameChanged(a, b, width, height) {
		t.Fatal("changed pixels must be detected")
	}
}

func TestSparseFrameHashStaysCheapOn1080p(t *testing.T) {
	width, height := 1920, 1080
	frame := make([]byte, width*height*4)
	for i := range frame {
		frame[i] = byte(i)
	}
	start := time.Now()
	var hash uint64
	for i := 0; i < 40; i++ {
		hash ^= FrameHash(frame, width, height)
	}
	elapsed := time.Since(start)
	if hash == 1 && elapsed < 0 {
		t.Fatal(hash)
	}
	if elapsed > 40*time.Millisecond {
		t.Fatalf("40 sparse 1080p hashes took %s; full-frame hashing would miss the capture budget", elapsed)
	}
}
