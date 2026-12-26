package audio

const (
	micSilentPeak = 0.015
	micActivePeak = 0.035
	micSwitchHits = 2
)

// MicPeak is one capture endpoint meter sample.
type MicPeak struct {
	ID   string
	Name string
	Peak float32
}

// MicDetectState tracks auto-active-mic hysteresis across 1-second checks.
type MicDetectState struct {
	PendingID string
	Hits      int
}

// SelectActiveMic keeps the current mic unless it is silent and another endpoint
// has sustained voice/audio activity for micSwitchHits consecutive checks.
func SelectActiveMic(currentID string, currentPeak float32, peaks []MicPeak, state MicDetectState) (switchID, switchName string, next MicDetectState) {
	if currentPeak >= micSilentPeak {
		return "", "", MicDetectState{}
	}
	var best MicPeak
	for _, peak := range peaks {
		if peak.ID == "" || peak.ID == currentID {
			continue
		}
		if peak.Peak > best.Peak {
			best = peak
		}
	}
	if best.ID == "" || best.Peak < micActivePeak {
		return "", "", MicDetectState{}
	}
	if state.PendingID == best.ID {
		state.Hits++
	} else {
		state.PendingID = best.ID
		state.Hits = 1
	}
	if state.Hits < micSwitchHits {
		return "", "", state
	}
	return best.ID, best.Name, MicDetectState{}
}

// AutoMicLabel is the mixer caption for Auto plus the detected device.
func AutoMicLabel(detected string) string {
	if detected == "" {
		return "Auto (Windows Default Mic)"
	}
	return "Auto · " + detected
}
