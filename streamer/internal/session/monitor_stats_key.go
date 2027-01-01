package session

import "darkhelpdesk/streamer/internal/protocol"

// MonitorStatsIndex is the capture index the streamer uses for packets and stats.
// Viewer tiles are sorted by physical position, which can disagree with this order.
func MonitorStatsIndex(monitors []protocol.Monitor, id string) int {
	for i, mon := range monitors {
		if mon.ID == id {
			return i
		}
	}
	return -1
}

// ResolveMonitorIndex prefers the monitor id. The integer index is used only
// when the id is absent, because a physically sorted viewer index is not the
// streamer's capture index.
func ResolveMonitorIndex(monitors []protocol.Monitor, id string, index *int) int {
	if id != "" {
		if found := MonitorStatsIndex(monitors, id); found >= 0 {
			return found
		}
	}
	if index != nil {
		return *index
	}
	return -1
}

// KeyMonitorStats stores each capture monitor's stats under its capture index
// and under its monitor id, so a physically sorted tile can look the row up by id.
func KeyMonitorStats[T any](monitors []protocol.Monitor, byIndex map[int]T) map[string]T {
	out := make(map[string]T, len(byIndex)*2)
	for index, row := range byIndex {
		out[itoa(index)] = row
		if index >= 0 && index < len(monitors) && monitors[index].ID != "" {
			out[monitors[index].ID] = row
		}
	}
	return out
}
