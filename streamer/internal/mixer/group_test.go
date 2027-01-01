package mixer

import "testing"

func TestGroupSessionsByAppJoinsChromeAudioServiceChild(t *testing.T) {
	procs := map[int]ProcessNode{
		100: {PID: 100, ParentPID: 1, Exe: `C:\Program Files\Google\Chrome\Application\chrome.exe`},
		101: {PID: 101, ParentPID: 100, Exe: `C:\Program Files\Google\Chrome\Application\chrome.exe`},
		102: {PID: 102, ParentPID: 100, Exe: `C:\Program Files\Google\Chrome\Application\chrome.exe`},
	}
	grouped := GroupSessionsByApp([]SessionNode{
		{PID: 101, ParentPID: 100, Name: "Chrome", Volume: 80, Exe: procs[101].Exe, SessionID: "chrome-ui"},
		{PID: 102, ParentPID: 100, Name: "Chrome", Volume: 80, Exe: procs[102].Exe, SessionID: "chrome-audio", InstanceID: "audio.mojom.AudioService"},
	}, procs)
	if len(grouped) != 1 {
		t.Fatalf("chrome sessions grouped=%d %+v", len(grouped), grouped)
	}
	if grouped[0].PID != 100 {
		t.Fatalf("chrome row pid=%d want root 100", grouped[0].PID)
	}
	if !SessionMatchesGroup(grouped[0], 102, procs[102].Exe, "audio.mojom.AudioService", procs) {
		t.Fatal("audio-service child must match the Chrome slider")
	}
}

func TestGroupSessionsByAppJoinsRobloxPlayerSessions(t *testing.T) {
	procs := map[int]ProcessNode{
		50: {PID: 50, ParentPID: 1, Exe: `C:\Users\me\AppData\Local\Roblox\Versions\RobloxPlayerBeta.exe`},
		51: {PID: 51, ParentPID: 50, Exe: `C:\Users\me\AppData\Local\Roblox\Versions\RobloxPlayerBeta.exe`},
	}
	grouped := GroupSessionsByApp([]SessionNode{
		{PID: 50, Name: "RobloxPlayerBeta", Volume: 100, Exe: procs[50].Exe, SessionID: "game-1"},
		{PID: 51, ParentPID: 50, Name: "RobloxPlayerBeta", Volume: 100, Exe: procs[51].Exe, SessionID: "game-2"},
	}, procs)
	if len(grouped) != 1 {
		t.Fatalf("roblox sessions grouped=%d %+v", len(grouped), grouped)
	}
	if !SessionMatchesGroup(grouped[0], 51, procs[51].Exe, "", procs) {
		t.Fatal("second Roblox session must follow the grouped slider")
	}
}

func TestGroupSessionsKeepsDiscordAndSpotifySeparate(t *testing.T) {
	procs := map[int]ProcessNode{
		9:  {PID: 9, ParentPID: 1, Exe: `C:\Users\me\AppData\Local\Discord\app-1.0\Discord.exe`},
		12: {PID: 12, ParentPID: 1, Exe: `C:\Users\me\AppData\Roaming\Spotify\Spotify.exe`},
	}
	grouped := GroupSessionsByApp([]SessionNode{
		{PID: 9, Name: "Discord", Volume: 100, Exe: procs[9].Exe},
		{PID: 12, Name: "Spotify", Volume: 70, Exe: procs[12].Exe},
	}, procs)
	if len(grouped) != 2 {
		t.Fatalf("unrelated apps grouped=%d", len(grouped))
	}
}
