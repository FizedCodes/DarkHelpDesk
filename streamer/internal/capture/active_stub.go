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

// ForegroundMonitorIndex is unavailable off Windows.
func ForegroundMonitorIndex(mons []protocol.Monitor) (int, bool) {
	_ = mons
	return 0, false
}

func ForegroundMonitorIndexOnOutputs(mons []protocol.Monitor, handles []uintptr) (int, bool) {
	_ = mons
	_ = handles
	return 0, false
}

// CursorLockedOrHiddenNow is false off Windows.
func CursorLockedOrHiddenNow() bool { return false }

// ForegroundGameActive is false off Windows.
func ForegroundGameActive() bool { return false }
