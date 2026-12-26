package mixer

import "testing"

func TestFriendlyProcessNameAndDedup(t *testing.T) {
	if got := FriendlyProcessName(`C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe`, "", 262144); got != "Brave" {
		t.Fatalf("brave name=%q", got)
	}
	if got := FriendlyProcessName("", "Discord", 9); got != "Discord" {
		t.Fatalf("display name=%q", got)
	}
	sessions := DedupSessions([]Session{
		{PID: 262144, Name: "PID 262144", Volume: 80},
		{PID: 262144, Name: "Brave", Volume: 70, Muted: true},
		{PID: 262144, Name: "PID 262144", Volume: 60},
		{PID: 44, Name: "Discord", Volume: 100},
	})
	if len(sessions) != 2 {
		t.Fatalf("deduped=%d", len(sessions))
	}
	if sessions[0].PID != 262144 || sessions[0].Name != "Brave" || !sessions[0].Muted {
		t.Fatalf("grouped session: %+v", sessions[0])
	}
}

func TestProcessImageFromSessionInstance(t *testing.T) {
	id := `{0.0.0.00000000}.{guid}|\Device\HarddiskVolume3\Program Files\Discord\Discord.exe%b{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}`
	if got := ProcessImageFromSessionInstance(id); got != "Discord.exe" {
		t.Fatalf("image=%q", got)
	}
	if got := FriendlyProcessName(ProcessImageFromSessionInstance(id), "", 0); got != "Discord" {
		t.Fatalf("friendly=%q", got)
	}
}

func TestHiddenMixerProcessFiltersSelfAudiodgAndSystem(t *testing.T) {
	if !HiddenMixerProcess(42, `C:\Windows\System32\audiodg.exe`, 7, false) {
		t.Fatal("audiodg.exe must be hidden")
	}
	if !HiddenMixerProcess(42, `C:\Windows\System32\AudioDG.EXE`, 7, false) {
		t.Fatal("audiodg match must be case-insensitive")
	}
	if !HiddenMixerProcess(7, `C:\Temp\dhd-webrtc.exe`, 7, false) {
		t.Fatal("streamer pid must be hidden")
	}
	if !HiddenMixerProcess(99, "", 7, true) {
		t.Fatal("system sounds session must be hidden")
	}
	if HiddenMixerProcess(88, `C:\Program Files\Google\Chrome\Application\chrome.exe`, 7, false) {
		t.Fatal("chrome should stay visible")
	}
}

func TestDedupSessionsGroupsSonarEndpointsByProcess(t *testing.T) {
	sessions := DedupSessions([]Session{
		{PID: 501, Name: "Discord", Volume: 80, Output: "SteelSeries Sonar - Chat"},
		{PID: 501, Name: "Discord", Volume: 80, Output: "SteelSeries Sonar - Media"},
		{PID: 0, Name: "Chrome", Volume: 90, Output: "SteelSeries Sonar - Gaming"},
		{PID: 0, Name: "Chrome", Volume: 70, Output: "SteelSeries Sonar - Media"},
		{PID: 9, Name: "Spotify", Volume: 100, Output: "Speakers"},
	})
	if len(sessions) != 3 {
		t.Fatalf("grouped=%d %+v", len(sessions), sessions)
	}
	if sessions[0].Name != "Discord" || sessions[0].Output != "SteelSeries Sonar - Chat, SteelSeries Sonar - Media" {
		t.Fatalf("discord group: %+v", sessions[0])
	}
	if sessions[1].Name != "Chrome" || sessions[1].PID == 0 {
		t.Fatalf("chrome fallback pid: %+v", sessions[1])
	}
	if sessions[1].Output != "SteelSeries Sonar - Gaming, SteelSeries Sonar - Media" {
		t.Fatalf("chrome outputs: %+v", sessions[1])
	}
}
