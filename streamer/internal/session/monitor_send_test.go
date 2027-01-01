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
		t.Fatal("static monitor must stay idle before the 2s keepalive")
	}
	if state.idleRefreshDue(now.Add(time.Second)) {
		t.Fatal("idle keepalive must not fire at 1s")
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
	if capture.ShouldEncodeMonitorEx(false, true, false, false, false) {
		t.Fatal("a monitor with no DXGI change must send nothing between keepalives")
	}
}

func TestDirtyChangeDuringCappedSlotEncodesAtNextSlot(t *testing.T) {
	state := &monitorSendState{}
	start := time.Unix(1_700_000_000, 0)
	state.noteCaptureAt(true, []byte{1, 1, 1, 1}, 1, 1, start)
	state.noteSentSeq(start, true, state.captureSeq, start)
	dirtyAt := start.Add(10 * time.Millisecond)
	state.noteCaptureAt(true, []byte{7, 7, 7, 7}, 1, 1, dirtyAt)
	if state.encodeDue(dirtyAt, 30) {
		t.Fatal("inactive 30 FPS cap must delay the dirty frame")
	}
	if !state.pendingDirty {
		t.Fatal("a DXGI change during a capped slot must stay dirty")
	}
	next := start.Add(34 * time.Millisecond)
	state.noteCaptureAt(false, []byte{7, 7, 7, 7}, 1, 1, next)
	if !state.pendingDirty {
		t.Fatal("the delayed change must still be pending")
	}
	if !state.encodeDue(next, 30) {
		t.Fatal("the next 30 FPS slot must encode the delayed change")
	}
	img, _, _, seq, _ := state.latestImage()
	if seq != state.captureSeq || len(img) == 0 || img[0] != 7 {
		t.Fatalf("next slot must encode the current image, seq=%d pixel=%v", seq, img)
	}
}

func TestKeepaliveEncodesCurrentDesktopImage(t *testing.T) {
	state := &monitorSendState{}
	start := time.Unix(1_700_000_000, 0)
	state.noteCaptureAt(true, []byte{1, 2, 3, 4}, 1, 1, start)
	state.noteSentSeq(start, true, state.captureSeq, start)
	later := start.Add(2 * time.Second)
	state.noteCaptureAt(false, []byte{9, 8, 7, 6}, 1, 1, later)
	if !state.idleRefreshDue(later) {
		t.Fatal("keepalive must be due after 2s")
	}
	img, _, _, _, _ := state.latestImage()
	if len(img) != 4 || img[0] != 9 || img[3] != 6 {
		t.Fatalf("keepalive must encode the current desktop image, got %v", img)
	}
}

func TestNoteSentDoesNotClearNewerDirtyCapture(t *testing.T) {
	state := &monitorSendState{}
	start := time.Unix(1_700_000_000, 0)
	state.noteCaptureAt(true, []byte{1, 1, 1, 1}, 1, 1, start)
	encodedSeq := state.captureSeq
	state.noteCaptureAt(true, []byte{2, 2, 2, 2}, 1, 1, start.Add(16*time.Millisecond))
	state.noteSentSeq(start.Add(20*time.Millisecond), false, encodedSeq, start)
	if !state.pendingDirty {
		t.Fatal("a change captured after the encoded frame must stay dirty")
	}
}

func TestLastDirtyChangeIsAlwaysDelivered(t *testing.T) {
	state := &monitorSendState{}
	now := time.Now()
	state.noteCapture(true, []byte{1, 2, 3, 4}, 1, 1)
	state.noteSent(now, true)
	state.noteCapture(true, []byte{9, 9, 9, 9}, 1, 1)
	state.noteSkip()
	if !state.pendingDirty {
		t.Fatal("the last change must stay pending after a skip")
	}
	if !state.shouldEncode(false, false, now.Add(10*time.Millisecond)) {
		t.Fatal("motion stop must still deliver the last dirty frame")
	}
	if capture.ShouldEncodeMonitorEx(true, true, false, false, false) != true {
		t.Fatal("a Windows-reported change must never be treated as idle")
	}
}

func TestIdleVerifyAdaptiveRefreshAndSampledChange(t *testing.T) {
	start := time.Unix(1_700_000_000, 0)
	static := make([]byte, 64*36*4)
	changed := append([]byte(nil), static...)
	changed[0] = 90

	state := &monitorSendState{}
	state.noteCaptureAt(true, static, 64, 36, start)
	state.noteSentSeq(start, true, state.captureSeq, start)
	state.lastChangeAt = start

	if IdleRefreshInterval(start.Add(100*time.Millisecond), state.lastChangeAt, 30, true) != 250*time.Millisecond {
		t.Fatal("a recently changing monitor must refresh about every 250ms")
	}
	if state.idleRefreshDueCap(start.Add(200*time.Millisecond), 30, true) {
		t.Fatal("adaptive refresh must not fire before 250ms")
	}
	if !state.idleRefreshDueCap(start.Add(250*time.Millisecond), 30, true) {
		t.Fatal("adaptive refresh must fire at 250ms while the monitor recently changed")
	}
	if state.idleRefreshDueCap(start.Add(time.Second), 30, false) {
		t.Fatal("flag off must keep the 2s idle keepalive")
	}

	hash := capture.SparseSampleSig(static, 64, 36)
	state.lastSampleHash = hash
	state.sampleHashSet = true
	dirty, miss := capture.VerifyIdleChange(false, state.lastSampleHash, capture.SparseSampleSig(static, 64, 36), true)
	if dirty || miss {
		t.Fatal("a static screen must stay idle")
	}
	if IdleRefreshInterval(start.Add(3*time.Second), start, 30, true) != 2*time.Second {
		t.Fatal("after 2s without a real change the monitor returns to the 2s keepalive")
	}
	state.noteCaptureAt(false, static, 64, 36, start.Add(3*time.Second))
	state.noteSentSeq(start.Add(3*time.Second), false, state.captureSeq, start.Add(3*time.Second))
	if state.idleRefreshDueCap(start.Add(4*time.Second), 30, true) {
		t.Fatal("a static screen must stay idle before the 2s keepalive")
	}
	if !state.idleRefreshDueCap(start.Add(5*time.Second), 30, true) {
		t.Fatal("static idle keepalive is still due after 2s")
	}

	dirty, miss = capture.VerifyIdleChange(false, hash, capture.SparseSampleSig(changed, 64, 36), true)
	if !dirty || !miss {
		t.Fatal("DXGI-silent pixel change must be treated as dirty")
	}
	silent := &monitorSendState{}
	silent.noteCaptureAt(true, static, 64, 36, start)
	silent.noteSentSeq(start, true, silent.captureSeq, start)
	sent := 1
	for i := 1; i <= 30; i++ {
		at := start.Add(time.Duration(i) * 33 * time.Millisecond)
		frame := static
		if i%2 == 0 {
			frame = changed
		}
		sampleDirty, _ := capture.VerifyIdleChange(false, capture.SparseSampleSig(static, 64, 36), capture.SparseSampleSig(frame, 64, 36), true)
		silent.noteCaptureAt(sampleDirty, frame, 64, 36, at)
		if silent.shouldEncode(sampleDirty, false, at) && silent.encodeDue(at, 30) {
			silent.noteSentSeq(at, false, silent.captureSeq, at)
			sent++
		}
	}
	if sent < 4 {
		t.Fatalf("DXGI-silent changing monitor must keep at least 4 FPS, sent=%d", sent)
	}
	if sent > 31 {
		t.Fatalf("inactive cap must still bound encode rate, sent=%d", sent)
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
