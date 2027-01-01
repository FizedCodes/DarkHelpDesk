package capture

// DXGIFrameInfo is the Desktop Duplication freshness Windows reports for one acquire.
type DXGIFrameInfo struct {
	LastPresentTime   int64
	AccumulatedFrames uint32
	DirtyRectCount    int
	MoveRectCount     int
	MetadataFailed    bool
}

// DXGIFrameChanged reports whether Desktop Duplication says the desktop image changed.
// Any Windows change signal counts as dirty. Pointer-only acquires stay idle.
func DXGIFrameChanged(info DXGIFrameInfo) bool {
	if info.AccumulatedFrames > 0 || info.LastPresentTime != 0 {
		return true
	}
	if info.DirtyRectCount > 0 || info.MoveRectCount > 0 {
		return true
	}
	if info.MetadataFailed {
		// Never skip a delivered frame we could not inspect.
		return true
	}
	return false
}

// ShouldEncodeMonitor decides whether a captured monitor needs NV12 conversion
// and H.264 encode. Unchanged displays stay idle unless a keyframe is pending.
func ShouldEncodeMonitor(dirty, everSent, keyframePending bool) bool {
	return ShouldEncodeMonitorEx(dirty, everSent, keyframePending, false, false)
}

// ShouldEncodeMonitorEx also encodes a retained dirty change or a periodic idle refresh.
func ShouldEncodeMonitorEx(dirty, everSent, keyframePending, pendingDirty, idleRefresh bool) bool {
	if keyframePending || !everSent || pendingDirty || idleRefresh {
		return true
	}
	return dirty
}

const (
	sampleHashGridX = 32
	sampleHashGridY = 18
)

// SparseSampleSig is a cheap sparse signature of a BGRA frame. It is not a
// full-frame hash: PR #21 showed that hashing every pixel tanks FPS.
func SparseSampleSig(bgra []byte, width, height int) uint64 {
	if width <= 0 || height <= 0 || len(bgra) < width*height*4 {
		return 0
	}
	stepX := width / sampleHashGridX
	if stepX < 1 {
		stepX = 1
	}
	stepY := height / sampleHashGridY
	if stepY < 1 {
		stepY = 1
	}
	var hash uint64 = 14695981039346656037
	for y := 0; y < height; y += stepY {
		row := y * width * 4
		for x := 0; x < width; x += stepX {
			i := row + x*4
			hash ^= uint64(bgra[i]) | uint64(bgra[i+1])<<8 | uint64(bgra[i+2])<<16 | uint64(bgra[i+3])<<24
			hash *= 1099511628211
		}
	}
	hash ^= uint64(width)<<32 | uint64(height)
	return hash
}

// VerifyIdleChange treats a sampled pixel change as dirty when DXGI reported
// the desktop unchanged. mpoMiss is true when that check finds a DXGI miss.
func VerifyIdleChange(dxgiDirty bool, prevHash, nextHash uint64, havePrev bool) (dirty bool, mpoMiss bool) {
	if dxgiDirty {
		return true, false
	}
	if havePrev && nextHash != 0 && prevHash != nextHash {
		return true, true
	}
	return false, false
}
