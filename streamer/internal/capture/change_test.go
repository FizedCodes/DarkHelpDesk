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

func TestSparseSampleSigDetectsSparsePixelChange(t *testing.T) {
	width, height := 64, 36
	static := make([]byte, width*height*4)
	for i := range static {
		static[i] = 40
	}
	changed := append([]byte(nil), static...)
	changed[0] = 200
	if SparseSampleSig(static, width, height) == 0 {
		t.Fatal("sample signature must be non-zero for a real frame")
	}
	if SparseSampleSig(static, width, height) != SparseSampleSig(append([]byte(nil), static...), width, height) {
		t.Fatal("identical frames must keep the same sample signature")
	}
	if SparseSampleSig(static, width, height) == SparseSampleSig(changed, width, height) {
		t.Fatal("a sampled pixel change must change the signature")
	}
}

func TestVerifyIdleChangeFindsDXGIMiss(t *testing.T) {
	dirty, miss := VerifyIdleChange(false, 11, 22, true)
	if !dirty || !miss {
		t.Fatal("a sampled change DXGI missed must count as dirty and mpoMiss")
	}
	dirty, miss = VerifyIdleChange(false, 11, 11, true)
	if dirty || miss {
		t.Fatal("a static sampled frame must stay idle")
	}
	dirty, miss = VerifyIdleChange(true, 11, 11, true)
	if !dirty || miss {
		t.Fatal("a DXGI dirty report stays dirty without counting mpoMiss")
	}
}
