package mixer

import "testing"

func TestMicStartsOn(t *testing.T) {
	state := New()
	snap := state.Snapshot()
	if !snap.CaptureMic {
		t.Fatal("Capture Mic must default ON")
	}
	if snap.Master != 60 {
		t.Fatalf("master=%d", snap.Master)
	}
	if snap.IsolationMode != "light" {
		t.Fatalf("isolation mode=%s", snap.IsolationMode)
	}
	state.SetVoiceIsolationMode("strong")
	if state.Snapshot().IsolationMode != "strong" {
		t.Fatal("saved strong isolation must stay strong")
	}
}

func TestPerAppVolumeAndMicToggle(t *testing.T) {
	state := New()
	state.ReplaceSessions([]Session{{PID: 42, Name: "chrome", Volume: 80}}, []Mic{{ID: "mic-1", Name: "Headset"}})
	state.SetApp(42, 25, true)
	state.SetMicBoost(true, 250, "mic-1", true)
	snap := state.Snapshot()
	if snap.Sessions[0].Volume != 25 || !snap.Sessions[0].Muted {
		t.Fatalf("app mixer did not update: %+v", snap.Sessions[0])
	}
	if !snap.CaptureMic || snap.MicVolume != 250 || snap.MicDevice != "mic-1" || !snap.MicBoost {
		t.Fatalf("mic state: %+v", snap)
	}
	state.SetMicBoost(true, 250, "mic-1", false)
	if state.Snapshot().MicVolume != 100 {
		t.Fatalf("boost off should clamp volume to 100, got %d", state.Snapshot().MicVolume)
	}
	state.SetMic(false, 60, "mic-1")
	if state.Snapshot().CaptureMic {
		t.Fatal("mic should close when toggled off")
	}
}

func TestOutputDeviceListingAndSwitch(t *testing.T) {
	state := New()
	state.ReplaceDevices(nil, nil, []Mic{
		{ID: "default", Name: "Default Output"},
		{ID: "sonar-media", Name: "SteelSeries Sonar - Media"},
	})
	if state.Snapshot().OutputDevice != "auto" {
		t.Fatalf("default output=%s", state.Snapshot().OutputDevice)
	}
	if state.Snapshot().MicDevice != "auto" {
		t.Fatalf("default mic=%s", state.Snapshot().MicDevice)
	}
	state.SetOutput("sonar-media")
	snap := state.Snapshot()
	if snap.OutputDevice != "sonar-media" || len(snap.Outputs) != 2 {
		t.Fatalf("output switch failed: %+v", snap)
	}
	state.SetError("output busy")
	if state.Snapshot().Error != "output busy" {
		t.Fatalf("mixer error=%q", state.Snapshot().Error)
	}
	state.ClearError()
	if state.Snapshot().Error != "" {
		t.Fatal("mixer error should clear after a successful switch")
	}
}
