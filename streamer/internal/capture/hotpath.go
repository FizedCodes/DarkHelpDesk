package capture

// SingleAdapterHotPath reports a host whose monitors share one adapter.
// That path must stay on the PR #19 capture/encode/pacing behavior.
func SingleAdapterHotPath(adapterCount int) bool {
	return adapterCount <= 1
}

// FramesShareAdapter reports whether every captured monitor is on one LUID.
// A zero LUID is treated as unknown and does not by itself mark a hybrid host.
func FramesShareAdapter(luids []uint64) bool {
	var seen uint64
	for _, luid := range luids {
		if luid == 0 {
			continue
		}
		if seen == 0 {
			seen = luid
			continue
		}
		if luid != seen {
			return false
		}
	}
	return true
}
