package capture

const frameHashStride = 64

// FrameHashStride is the byte step used by the sparse idle hash.
func FrameHashStride() int { return frameHashStride }

// FrameHash is a sparse FNV-1a sample of BGRA pixels. Full-frame hashing of
// 1920x1080 cost enough CPU to cap MainFrameX capture near 20 FPS.
func FrameHash(bgra []byte, width, height int) uint64 {
	if width <= 0 || height <= 0 || len(bgra) < width*height*4 {
		return 0
	}
	const (
		offset64 = 14695981039346656037
		prime64  = 1099511628211
	)
	stride := frameHashStride
	hash := uint64(offset64)
	need := width * height * 4
	for i := 0; i < need; i += stride {
		hash ^= uint64(bgra[i])
		hash *= prime64
		if i+3 < need {
			hash ^= uint64(bgra[i+3])
			hash *= prime64
		}
	}
	hash ^= uint64(bgra[need-1])
	hash *= prime64
	hash ^= uint64(width)
	hash *= prime64
	hash ^= uint64(height)
	hash *= prime64
	return hash
}

// FrameChanged reports whether two BGRA buffers differ enough to re-encode.
func FrameChanged(prev, next []byte, width, height int) bool {
	if len(prev) == 0 || len(next) == 0 {
		return true
	}
	return FrameHash(prev, width, height) != FrameHash(next, width, height)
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
