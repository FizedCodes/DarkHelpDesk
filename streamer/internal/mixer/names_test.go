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
