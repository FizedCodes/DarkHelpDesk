package mixer

import (
	"fmt"
	"strings"
)

// Fingerprint is a stable snapshot key used to skip unchanged mixer broadcasts.
func Fingerprint(snap Snapshot) string {
	var b strings.Builder
	fmt.Fprintf(&b, "m=%d muted=%v mic=%v vol=%d boost=%v dev=%s det=%s out=%s err=%s",
		snap.Master, snap.Muted, snap.CaptureMic, snap.MicVolume, snap.MicBoost, snap.MicDevice, snap.DetectedMic, snap.OutputDevice, snap.Error)
	for _, session := range snap.Sessions {
		fmt.Fprintf(&b, "|s:%d:%s:%d:%v:%s", session.PID, session.Name, session.Volume, session.Muted, session.Output)
	}
	for _, mic := range snap.Mics {
		fmt.Fprintf(&b, "|mic:%s:%s", mic.ID, mic.Name)
	}
	for _, out := range snap.Outputs {
		fmt.Fprintf(&b, "|out:%s:%s", out.ID, out.Name)
	}
	return b.String()
}
