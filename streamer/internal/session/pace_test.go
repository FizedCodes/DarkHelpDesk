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

func TestContinuousChangesEncodeActiveAtRequestedFPSAndInactiveAt30(t *testing.T) {
	start := time.Unix(1_700_000_000, 0)
	active := &monitorSendState{}
	inactive := &monitorSendState{}
	activeSent := 0
	inactiveSent := 0
	for i := 0; i < 60; i++ {
		at := start.Add(time.Duration(i) * time.Second / 60)
		active.noteCaptureAt(true, []byte{byte(i)}, 1, 1, at)
		inactive.noteCaptureAt(true, []byte{byte(i)}, 1, 1, at)
		activeCap := MonitorFPSCap(true, 0, 0, 60, InactiveFPSCap)
		inactiveCap := MonitorFPSCap(true, 1, 0, 60, InactiveFPSCap)
		if !ActiveMonitorNeedsPace(activeCap, 60) {
			active.noteSentSeq(at, i == 0, active.captureSeq, at)
			activeSent++
		} else if active.encodeDue(at, activeCap) {
			active.noteSentSeq(at, i == 0, active.captureSeq, at)
			activeSent++
		}
		if inactive.encodeDue(at, inactiveCap) || !inactive.everSent {
			inactive.noteSentSeq(at, i == 0, inactive.captureSeq, at)
			inactiveSent++
		} else if inactive.pendingDirty {
			// Cap delays; dirty stays until the next slot.
		}
	}
	if activeSent < 58 {
		t.Fatalf("active monitor encoded %d frames, want the requested 60 FPS", activeSent)
	}
	if inactiveSent < 28 || inactiveSent > 32 {
		t.Fatalf("inactive monitor encoded %d frames, want about 30 FPS", inactiveSent)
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
