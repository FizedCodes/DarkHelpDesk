package audio

const SilenceFloor int16 = 24

// PCMSilent reports whether every sample sits under a tiny digital noise floor.
func PCMSilent(pcm []int16, floor int16) bool {
	if floor < 0 {
		floor = -floor
	}
	for _, sample := range pcm {
		if sample > floor || sample < -floor {
			return false
		}
	}
	return true
}

// AudioSendGate suppresses muted or silent 20 ms PCM frames after one keepalive tail.
type AudioSendGate struct {
	silent bool
}

// ShouldSend decides whether a mixed PCM frame should go on the wire.
// Muted desktop audio with mic capture off is treated as silence even if the
// capture buffer still holds residual samples.
func (g *AudioSendGate) ShouldSend(pcm []int16, desktopMuted, captureMic bool) (send bool, keepalive bool) {
	// Mic capture stays on the wire. Suppressing quiet mic frames is the in-and-out cut.
	if captureMic {
		g.silent = false
		return true, false
	}
	silent := desktopMuted || PCMSilent(pcm, SilenceFloor)
	if !silent {
		g.silent = false
		return true, false
	}
	if !g.silent {
		g.silent = true
		return true, true
	}
	return false, false
}

// SilentPCM returns a zeroed copy used as the silence/keepalive tail.
func SilentPCM(pcm []int16) []int16 {
	return make([]int16, len(pcm))
}
