package mixer

import "testing"

func TestFingerprintChangesWithDetectedMic(t *testing.T) {
	state := New()
	first := Fingerprint(state.Snapshot())
	state.SetDetectedMic("Microphone (fifine Microphone)")
	second := Fingerprint(state.Snapshot())
	if first == second {
		t.Fatal("detected mic changes must produce a new mixer fingerprint")
	}
	if Fingerprint(state.Snapshot()) != second {
		t.Fatal("identical snapshots must keep the same fingerprint")
	}
}
