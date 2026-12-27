package capture

import "testing"

func TestCompositeTwoMonitorsUsesDesktopOffsets(t *testing.T) {
	left := OutputFrame{X: 0, Y: 0, Width: 2, Height: 1, BGRA: []byte{1, 2, 3, 255, 4, 5, 6, 255}}
	right := OutputFrame{X: 2, Y: 0, Width: 2, Height: 1, BGRA: []byte{7, 8, 9, 255, 10, 11, 12, 255}}
	minX, minY, w, h := VirtualBounds([]OutputFrame{left, right})
	if minX != 0 || minY != 0 || w != 4 || h != 1 {
		t.Fatalf("bounds %d,%d %dx%d", minX, minY, w, h)
	}
	dst := make([]byte, w*h*4)
	CompositeBGRA(dst, w, h, minX, minY, []OutputFrame{left, right})
	want := []byte{1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255}
	if string(dst) != string(want) {
		t.Fatalf("composited=%v", dst)
	}
}

func TestCompositeTimeoutKeepsCachedMonitor(t *testing.T) {
	cached := OutputFrame{X: 0, Y: 0, Width: 1, Height: 1, BGRA: []byte{9, 8, 7, 255}}
	updated := OutputFrame{X: 1, Y: 0, Width: 1, Height: 1, BGRA: []byte{1, 1, 1, 255}}
	dst := make([]byte, 8)
	CompositeBGRA(dst, 2, 1, 0, 0, []OutputFrame{cached, updated})
	if dst[0] != 9 || dst[4] != 1 {
		t.Fatalf("cached monitor was not reused: %v", dst)
	}
}
