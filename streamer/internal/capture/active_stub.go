//go:build !windows

package capture

import "darkhelpdesk/streamer/internal/protocol"

// CursorMonitorIndex is unavailable off Windows.
func CursorMonitorIndex(mons []protocol.Monitor) (int, bool) {
	_ = mons
	return 0, false
}

// ForegroundMonitorIndex is unavailable off Windows.
func ForegroundMonitorIndex(mons []protocol.Monitor) (int, bool) {
	_ = mons
	return 0, false
}
