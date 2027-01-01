package capture

import "darkhelpdesk/streamer/internal/protocol"

// EnrichMonitorLabels fills adapter vendor and internal-panel flags when known.
func EnrichMonitorLabels(mons []protocol.Monitor) []protocol.Monitor {
	return enrichMonitorLabels(mons)
}
