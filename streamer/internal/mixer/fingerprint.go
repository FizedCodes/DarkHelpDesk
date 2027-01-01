package mixer

import (
	"fmt"
	"strings"
)

// Fingerprint is a stable snapshot key used to skip unchanged mixer broadcasts.
func Fingerprint(snap Snapshot) string {
	var b strings.Builder
	fmt.Fprintf(&b, "m=%d muted=%v mic=%v vol=%d boost=%v agc=%v duck=%v iso=%v mode=%s split=%v nagc=%v dev=%s det=%s out=%s err=%s dp=%d mp=%d pps=%d",
		snap.Master, snap.Muted, snap.CaptureMic, snap.MicVolume, snap.MicBoost, snap.MicAGC, snap.AutoDuck, snap.VoiceIsolation, snap.IsolationMode, snap.SeparateMic, snap.NoiseAwareAGC, snap.MicDevice, snap.DetectedMic, snap.OutputDevice, snap.Error, snap.DesktopPeak/512, snap.MicPeak/512, snap.AudioSentPps)
	for _, session := range snap.Sessions {
		fmt.Fprintf(&b, "|s:%d:%s:%d:%v:%s:%s", session.PID, session.Name, session.Volume, session.Muted, session.Output, session.AttachError)
	}
	for _, mic := range snap.Mics {
		fmt.Fprintf(&b, "|mic:%s:%s", mic.ID, mic.Name)
	}
	for _, out := range snap.Outputs {
		fmt.Fprintf(&b, "|out:%s:%s", out.ID, out.Name)
	}
	return b.String()
}
