package session

import (
	"testing"
	"time"
)

func TestAllViewFPSSplitCapsInactiveMonitorsAt30(t *testing.T) {
	if got := MonitorFPSCap(true, 0, 0, 60, InactiveFPSCap); got != 60 {
		t.Fatalf("active monitor cap=%d want 60", got)
	}
	if got := MonitorFPSCap(true, 1, 0, 60, InactiveFPSCap); got != 30 {
		t.Fatalf("inactive monitor cap=%d want 30", got)
	}
	if got := MonitorFPSCap(false, 1, 0, 60, InactiveFPSCap); got != 60 {
		t.Fatalf("single-monitor view must keep requested FPS, got %d", got)
	}
	if got := MonitorFPSCap(true, 1, 0, 12, InactiveFPSCap); got != 12 {
		t.Fatalf("inactive cap must not exceed requested FPS, got %d", got)
	}
}

func TestFPSSplitPacingHonorsActiveAndInactiveIntervals(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	last := now
	if EncodeDue(last, now.Add(10*time.Millisecond), 60) {
		t.Fatal("60 FPS must wait about 16ms")
	}
	if !EncodeDue(last, now.Add(17*time.Millisecond), 60) {
		t.Fatal("active monitor must be due within one 60 FPS interval")
	}
	if EncodeDue(last, now.Add(20*time.Millisecond), 30) {
		t.Fatal("inactive 30 FPS must wait about 33ms")
	}
	if !EncodeDue(last, now.Add(34*time.Millisecond), 30) {
		t.Fatal("inactive monitor must encode at 30 FPS")
	}
}

func TestActiveSwitchAppliesWithinOneFrameInterval(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	last := now
	if MonitorFPSCap(true, 1, 1, 60, InactiveFPSCap) != 60 {
		t.Fatal("newly active monitor must run at 60")
	}
	if !EncodeDue(last, now.Add(17*time.Millisecond), MonitorFPSCap(true, 1, 1, 60, InactiveFPSCap)) {
		t.Fatal("switch to active must apply within one 60 FPS interval")
	}
}
