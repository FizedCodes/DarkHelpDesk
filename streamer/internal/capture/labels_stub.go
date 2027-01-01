//go:build !windows

package capture

import "darkhelpdesk/streamer/internal/protocol"

func enrichMonitorLabels(mons []protocol.Monitor) []protocol.Monitor {
	return mons
}
