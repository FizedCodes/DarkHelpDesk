//go:build !windows

package capture

import "darkhelpdesk/streamer/internal/protocol"

// CursorMonitorIndex is unavailable off Windows.
func CursorMonitorIndex(mons []protocol.Monitor) (int, bool) {
	_ = mons
	return 0, false
}

// CursorMonitorIndexOnOutputs is unavailable off Windows.
func CursorMonitorIndexOnOutputs(mons []protocol.Monitor, handles []uintptr) (int, bool) {
	_ = mons
	_ = handles
	return 0, false
}

// ForegroundMonitorIndex is unused; active tracking follows the cursor only.
func ForegroundMonitorIndex(mons []protocol.Monitor) (int, bool) {
	_ = mons
	return 0, false
}
