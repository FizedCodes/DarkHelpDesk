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
