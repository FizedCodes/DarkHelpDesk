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

func TestDXGIDirtyRectsMarkFrameChanged(t *testing.T) {
	if !DXGIFrameChanged(DXGIFrameInfo{DirtyRectCount: 1}) {
		t.Fatal("dirty rects must mark the frame changed")
	}
	if !DXGIFrameChanged(DXGIFrameInfo{MoveRectCount: 2}) {
		t.Fatal("move rects must mark the frame changed")
	}
	if !DXGIFrameChanged(DXGIFrameInfo{AccumulatedFrames: 1}) {
		t.Fatal("AccumulatedFrames must mark the frame changed")
	}
	if !DXGIFrameChanged(DXGIFrameInfo{LastPresentTime: 42}) {
		t.Fatal("LastPresentTime must mark the frame changed")
	}
	if DXGIFrameChanged(DXGIFrameInfo{}) {
		t.Fatal("pointer-only acquire with no desktop present must stay unchanged")
	}
}

func TestDXGINeverTreatsWindowsChangeAsUnchanged(t *testing.T) {
	info := DXGIFrameInfo{AccumulatedFrames: 3, LastPresentTime: 99, DirtyRectCount: 0, MetadataFailed: true}
	if !DXGIFrameChanged(info) {
		t.Fatal("Windows-reported present must stay dirty even if dirty-rect metadata fails")
	}
	if !DXGIFrameChanged(DXGIFrameInfo{MetadataFailed: true}) {
		t.Fatal("unreadable DXGI metadata must not hide a delivered frame")
	}
}
