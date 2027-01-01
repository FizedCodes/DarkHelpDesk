package session

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestPinnedMonitorKeepsMinimumRefresh(t *testing.T) {
	if !ActiveMonitorNeedsMinRefresh(true, true, false) {
		t.Fatal("a fullscreen game on the pinned monitor must keep a refresh floor")
	}
	if !ActiveMonitorNeedsMinRefresh(true, false, true) {
		t.Fatal("recent motion on the active monitor must keep a refresh floor")
	}
	if ActiveMonitorNeedsMinRefresh(false, true, true) {
		t.Fatal("an inactive monitor must not take the pinned refresh floor")
	}
	now := time.Now()
	if MinRefreshDue(now, now.Add(-20*time.Millisecond)) {
		t.Fatal("15 FPS floor must not fire immediately")
	}
	if !MinRefreshDue(now, now.Add(-80*time.Millisecond)) {
		t.Fatal("15 FPS floor must be due after ~67ms")
	}
	if MinActiveRefreshFPS() < 15 {
		t.Fatal("minimum refresh must be at least 15 FPS")
	}
}

func TestMotionStopRequestsSharpKeyframe(t *testing.T) {
	now := time.Now()
	lastMotion := now.Add(-1100 * time.Millisecond)
	if !MotionStopKeyframeDue(now, lastMotion, time.Time{}) {
		t.Fatal("a sharp keyframe must be due about 1s after motion stops")
	}
	if MotionStopKeyframeDue(now, now.Add(-200*time.Millisecond), time.Time{}) {
		t.Fatal("keyframe must wait until motion has been stopped for ~1s")
	}
}

func TestViewSwitchDoesNotRebuildEncoders(t *testing.T) {
	src, err := os.ReadFile("session.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	if !strings.Contains(text, "view switch monitor=") || !strings.Contains(text, "keep encoders") {
		t.Fatal("All/single-monitor switch must keep existing encoders")
	}
	start := strings.Index(text, "} else if monitorChanged {")
	if start < 0 {
		t.Fatal("monitor-only view switch branch missing")
	}
	end := strings.Index(text[start:], "case \"priority\":")
	if end < 0 {
		t.Fatal("could not bound the monitor-only view switch branch")
	}
	branch := text[start : start+end]
	if strings.Contains(branch, "resetMonitorEncoders") || strings.Contains(branch, "requestAllKeyframes") {
		t.Fatal("a monitor-only view switch must keep encoders and must not request keyframes for every monitor")
	}
}

func TestAudioQueueHoldsAbout250msAndPrefersAudio(t *testing.T) {
	if AudioQueueMs() < 200 || AudioQueueMs() > 300 {
		t.Fatalf("audio queue ms=%d, want 200-300", AudioQueueMs())
	}
	if audioQueuePackets() < 10 {
		t.Fatalf("audio queue packets=%d, want at least 10 (~200ms)", audioQueuePackets())
	}
}
