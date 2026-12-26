package mixer

import "testing"

func TestMicStartsOff(t *testing.T) {
	state := New()
	snap := state.Snapshot()
	if snap.CaptureMic {
		t.Fatal("Capture Mic must default OFF")
	}
	if snap.Master != 100 {
		t.Fatalf("master=%d", snap.Master)
	}
}

func TestPerAppVolumeAndMicToggle(t *testing.T) {
	state := New()
	state.ReplaceSessions([]Session{{PID: 42, Name: "chrome", Volume: 80}}, []Mic{{ID: "mic-1", Name: "Headset"}})
	state.SetApp(42, 25, true)
	state.SetMic(true, 60, "mic-1")
	snap := state.Snapshot()
	if snap.Sessions[0].Volume != 25 || !snap.Sessions[0].Muted {
		t.Fatalf("app mixer did not update: %+v", snap.Sessions[0])
	}
	if !snap.CaptureMic || snap.MicVolume != 60 || snap.MicDevice != "mic-1" {
		t.Fatalf("mic state: %+v", snap)
	}
	state.SetMic(false, 60, "mic-1")
	if state.Snapshot().CaptureMic {
		t.Fatal("mic should close when toggled off")
	}
}
