package session

import (
	"testing"
	"time"
)

func TestResolvePriorityMonitorViewerOverridesHost(t *testing.T) {
	if got := ResolvePriorityMonitor(true, true, 1, 0); got != 1 {
		t.Fatalf("viewer priority must override host, got %d", got)
	}
	if got := ResolvePriorityMonitor(true, false, 1, 0); got != 0 {
		t.Fatalf("unset viewer priority must keep host, got %d", got)
	}
	if got := ResolvePriorityMonitor(false, true, 1, 0); got != 0 {
		t.Fatalf("flag off must ignore viewer priority, got %d", got)
	}
}

func TestCPUBackoffEntersAfterThreeSecondsAndRestoresAfterTen(t *testing.T) {
	var b CPUBackoff
	start := time.Unix(1_700_000_000, 0)
	if active, changed := b.Observe(80, start); active || changed {
		t.Fatal("first high sample must not enter backoff")
	}
	if active, _ := b.Observe(82, start.Add(2*time.Second)); active {
		t.Fatal("2s of high CPU must not enter backoff")
	}
	active, changed := b.Observe(84, start.Add(3*time.Second))
	if !active || !changed {
		t.Fatal("3s at ≥75% must enter backoff")
	}
	if active, changed = b.Observe(70, start.Add(4*time.Second)); !active || changed {
		t.Fatal("70% is inside the hysteresis band and must stay in backoff")
	}
	if active, _ = b.Observe(64, start.Add(5*time.Second)); !active {
		t.Fatal("first low sample must not restore yet")
	}
	if active, _ = b.Observe(60, start.Add(14*time.Second)); !active {
		t.Fatal("9s below 65% must not restore")
	}
	active, changed = b.Observe(60, start.Add(15*time.Second))
	if active || !changed {
		t.Fatal("10s below 65% must restore")
	}
}

func TestCPUBackoffResetsWhenCPUDropsBeforeHold(t *testing.T) {
	var b CPUBackoff
	start := time.Unix(1_700_000_000, 0)
	b.Observe(80, start)
	b.Observe(70, start.Add(2*time.Second))
	if active, _ := b.Observe(80, start.Add(4*time.Second)); active {
		t.Fatal("a dip below 75% must restart the 3s hold")
	}
}

func TestGameLoadCapsNonPriorityAndSoftwareMonitor(t *testing.T) {
	if got := MonitorFPSCapForLoad(true, 0, 0, 60, InactiveFPSCap, true, true); got != 60 {
		t.Fatalf("priority cap=%d want 60", got)
	}
	if got := MonitorFPSCapForLoad(true, 1, 0, 60, InactiveFPSCap, true, false); got != 10 {
		t.Fatalf("non-priority game-load cap=%d want 10", got)
	}
	if got := MonitorFPSCapForLoad(true, 1, 0, 60, InactiveFPSCap, true, true); got != 10 {
		t.Fatalf("software non-priority cap=%d want 10", got)
	}
	if SkipIdleNonPriority(true, 1, 0, false, false) {
		t.Fatal("background tile must keep delivering frames under game load")
	}
	if SkipIdleNonPriority(true, 0, 0, false, false) {
		t.Fatal("priority monitor must not be skipped")
	}
}

func TestSingleViewIgnoresBackgroundFPSCap(t *testing.T) {
	if got := MonitorFPSCapForLoad(false, 1, 0, 60, InactiveFPSCap, true, true); got != 60 {
		t.Fatalf("single view cap=%d want 60", got)
	}
	if got := MonitorFPSCapForLoad(true, 1, 1, 60, InactiveFPSCap, true, false); got != 60 {
		t.Fatalf("pinned/priority tile cap=%d want 60", got)
	}
}

func TestCPUBackoffNeverTouchesPriorityCap(t *testing.T) {
	if got := MonitorFPSCapWithBackoff(true, 0, 0, 60, InactiveFPSCap, true); got != 60 {
		t.Fatalf("priority cap=%d want 60", got)
	}
	if got := MonitorFPSCapWithBackoff(true, 1, 0, 60, InactiveFPSCap, true); got != 10 {
		t.Fatalf("non-priority backoff cap=%d want 10", got)
	}
	if got := MonitorFPSCapWithBackoff(true, 1, 0, 60, InactiveFPSCap, false); got != 30 {
		t.Fatalf("backoff off must keep inactive 30, got %d", got)
	}
	shares := ApplyCPUBackoffShares([]float64{1, 0.55}, 0, true)
	if shares[0] != 1 {
		t.Fatalf("priority bitrate share changed: %v", shares)
	}
	if shares[1] >= 0.55 {
		t.Fatalf("non-priority bitrate share must drop, got %v", shares)
	}
}
