package session

import (
	"testing"
	"time"

	"darkhelpdesk/streamer/internal/capture"
)

func TestCongestionUsesByteAndLatencyThresholds(t *testing.T) {
	if videoQueueCongested(10_000, 32_000, 20*time.Millisecond) {
		t.Fatal("small fresh video queue must not congest")
	}
	if !videoQueueCongested(70_000, 32_000, 10*time.Millisecond) {
		t.Fatal("queued video above 2x per-frame budget must congest")
	}
	if !videoQueueCongested(1_000, 32_000, 150*time.Millisecond) {
		t.Fatal("oldest queued video older than 150ms must congest")
	}
}

func TestSkippedDirtyChangeIsRetainedAndLaterEncoded(t *testing.T) {
	state := &monitorSendState{}
	now := time.Now()
	state.noteCapture(true, []byte{1, 2, 3, 4}, 1, 1)
	state.noteSent(now, true)
	state.noteCapture(true, []byte{9, 9, 9, 9}, 1, 1)
	if !state.pendingDirty {
		t.Fatal("captured change must mark pending dirty")
	}
	state.noteSkip()
	if !state.shouldEncode(false, false, now.Add(10*time.Millisecond)) {
		t.Fatal("skipped dirty change must still encode at the next opportunity")
	}
	state.noteSent(now.Add(20*time.Millisecond), false)
	if state.pendingDirty {
		t.Fatal("successful encode must clear pending dirty")
	}
}

func TestIdleRefreshEmittedOncePerTwoSeconds(t *testing.T) {
	state := &monitorSendState{}
	now := time.Now()
	state.noteCapture(false, []byte{1, 2, 3, 4}, 1, 1)
	state.noteSent(now, true)
	if state.shouldEncode(false, false, now.Add(400*time.Millisecond)) {
		t.Fatal("static monitor must stay idle before the 2s refresh")
	}
	if state.idleRefreshDue(now.Add(time.Second)) {
		t.Fatal("idle refresh must wait longer than the old 1s interval")
	}
	if !state.idleRefreshDue(now.Add(2 * time.Second)) {
		t.Fatal("idle refresh must be due after 2s")
	}
	if !state.shouldEncode(false, false, now.Add(2*time.Second)) {
		t.Fatal("idle refresh must encode a lightweight update")
	}
	if !capture.ShouldEncodeMonitorEx(false, true, false, false, true) {
		t.Fatal("idle refresh flag must encode")
	}
}

func TestKeyframeRequestsDebouncePerMonitor(t *testing.T) {
	now := time.Now()
	if !keyframeRequestAllowed(time.Time{}, now) {
		t.Fatal("first keyframe request must be allowed")
	}
	if keyframeRequestAllowed(now, now.Add(400*time.Millisecond)) {
		t.Fatal("keyframe requests must debounce within 750ms")
	}
	if !keyframeRequestAllowed(now, now.Add(750*time.Millisecond)) {
		t.Fatal("keyframe request must be allowed after 750ms")
	}
}

func TestServerKeyframeDebounce(t *testing.T) {
	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 10})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	srv.requestMonitorKeyframe(0)
	first := srv.lastKeyAt[0]
	if first.IsZero() {
		t.Fatal("first keyframe request must record a timestamp")
	}
	srv.requestMonitorKeyframe(0)
	if !srv.lastKeyAt[0].Equal(first) {
		t.Fatal("second keyframe request within 750ms must be debounced")
	}
	if !srv.forceKeys[0] {
		t.Fatal("debounced request must keep the keyframe pending")
	}
}
