package session

import "darkhelpdesk/streamer/internal/flags"

// ResolvePriorityMonitor uses the viewer-chosen monitor when the flag is on
// and the viewer has sent priorityMonitor. Otherwise host cursor/foreground wins.
func ResolvePriorityMonitor(viewerPriority, viewerSet bool, viewerIndex, hostIndex int) int {
	if viewerPriority && viewerSet {
		return viewerIndex
	}
	return hostIndex
}

func (s *Server) currentActiveMonitorLocked() int {
	return ResolvePriorityMonitor(flags.Current().ViewerPriority, s.viewerPrioritySet, s.viewerPriority, s.hostActive)
}
