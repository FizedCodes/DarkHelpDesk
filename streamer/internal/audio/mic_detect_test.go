package audio

import "testing"

func TestSelectActiveMicHysteresis(t *testing.T) {
	peaks := []MicPeak{
		{ID: "default", Name: "Microphone Array", Peak: 0.004},
		{ID: "fifine", Name: "Microphone (fifine Microphone)", Peak: 0.08},
	}
	nextID, _, state := SelectActiveMic("default", 0.004, peaks, MicDetectState{})
	if nextID != "" || state.Hits != 1 || state.PendingID != "fifine" {
		t.Fatalf("first hit should wait: id=%s state=%+v", nextID, state)
	}
	nextID, nextName, state := SelectActiveMic("default", 0.004, peaks, state)
	if nextID != "fifine" || nextName != "Microphone (fifine Microphone)" {
		t.Fatalf("second hit should switch: id=%s name=%s state=%+v", nextID, nextName, state)
	}
}

func TestSelectActiveMicIgnoresClicksAndBusyCurrent(t *testing.T) {
	click := []MicPeak{
		{ID: "default", Name: "Microphone Array", Peak: 0.004},
		{ID: "fifine", Name: "fifine", Peak: 0.02},
	}
	nextID, _, state := SelectActiveMic("default", 0.004, click, MicDetectState{})
	if nextID != "" || state.Hits != 0 {
		t.Fatalf("click should not start a switch: %+v", state)
	}
	busy := []MicPeak{
		{ID: "default", Name: "Microphone Array", Peak: 0.05},
		{ID: "fifine", Name: "fifine", Peak: 0.2},
	}
	nextID, _, state = SelectActiveMic("default", 0.05, busy, MicDetectState{PendingID: "fifine", Hits: 1})
	if nextID != "" || state.Hits != 0 {
		t.Fatalf("active current mic should stay pinned: %+v", state)
	}
}

func TestAutoMicLabel(t *testing.T) {
	if got := AutoMicLabel("Microphone (fifine Microphone)"); got != "Auto · Microphone (fifine Microphone)" {
		t.Fatalf("label=%q", got)
	}
}

func TestFollowDefaultMicDoesNotOverrideAutoActiveLock(t *testing.T) {
	if !ShouldFollowDefaultMic("auto", false) {
		t.Fatal("unlocked auto mic should still follow the Windows default")
	}
	if ShouldFollowDefaultMic("auto", true) {
		t.Fatal("Auto Active Mic lock must not be overridden by followDefaultDevices")
	}
	if ShouldFollowDefaultMic("fifine", false) {
		t.Fatal("a manually selected mic must stay pinned")
	}
}
