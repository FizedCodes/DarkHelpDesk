package session

import (
	"testing"
	"time"
)

func TestStageWindowNeverIdleWhenFramesWereSent(t *testing.T) {
	var roll rollingStage
	now := time.Unix(1_700_000_000, 0)
	roll.add(now, StageSample{Captured: true, Encoded: true, Sent: true, Bytes: 4000, Encoder: "QSV", Convert: "CPU"})
	snap := roll.snapshot(now.Add(200 * time.Millisecond))
	if snap.Idle {
		t.Fatal("a monitor that sent a frame must not be marked idle")
	}
	if snap.Sent != 1 || snap.FPS <= 0 {
		t.Fatalf("sent accounting fps=%v sent=%d", snap.FPS, snap.Sent)
	}
}

func TestStageWindowIdleOnlyWhenNothingWasSent(t *testing.T) {
	var roll rollingStage
	now := time.Unix(1_700_000_000, 0)
	roll.add(now, StageSample{Captured: true})
	snap := roll.snapshot(now.Add(100 * time.Millisecond))
	if !snap.Idle {
		t.Fatal("captured-but-unsent windows stay idle")
	}
}

func TestSlowedByThresholds(t *testing.T) {
	if got := SlowedByVerdict(SlowedByInput{RTTMs: 220, ViewerFPS: 20, TargetFPS: 60}); got != "their network" {
		t.Fatalf("rtt verdict=%s", got)
	}
	if got := SlowedByVerdict(SlowedByInput{NetworkRTTMs: 33, StreamRTTMs: 420, ViewerFPS: 20, TargetFPS: 60}); got != "pipeline" {
		t.Fatalf("pipeline verdict=%s", got)
	}
	if got := SlowedByVerdict(SlowedByInput{NetworkRTTMs: 220, StreamRTTMs: 420, ViewerFPS: 20, TargetFPS: 60}); got != "their network" {
		t.Fatalf("network verdict=%s", got)
	}
	if got := SlowedByVerdict(SlowedByInput{HostCPU: 94, SoftwareEncode: true, ViewerFPS: 20, TargetFPS: 60}); got != "their CPU" {
		t.Fatalf("cpu verdict=%s", got)
	}
	if got := SlowedByVerdict(SlowedByInput{StreamerMs: 28, ViewerFPS: 30, TargetFPS: 60}); got != "our streamer" {
		t.Fatalf("streamer verdict=%s", got)
	}
	if got := SlowedByVerdict(SlowedByInput{ViewerDecodeMs: 18, ViewerDropped: 4, ViewerFPS: 24, TargetFPS: 60}); got != "their GPU" {
		t.Fatalf("gpu verdict=%s", got)
	}
	if got := SlowedByVerdict(SlowedByInput{ViewerDecodeMs: 22, ViewerFPS: 50, TargetFPS: 60}); got != "viewer device" {
		t.Fatalf("viewer verdict=%s", got)
	}
	if got := SlowedByVerdict(SlowedByInput{RTTMs: 30, StreamerMs: 8, ViewerDecodeMs: 6, ViewerFPS: 58, TargetFPS: 60}); got != "none" {
		t.Fatalf("healthy verdict=%s", got)
	}
}

func TestStreamerStageMsFeedsVerdict(t *testing.T) {
	if got := StreamerStageMs(4, 3, 14); got != 21 {
		t.Fatalf("stage sum=%v", got)
	}
	if got := SlowedByVerdict(SlowedByInput{StreamerMs: StreamerWorkMs(34, 30, 3, 4), ViewerFPS: 30, TargetFPS: 60}); got == "our streamer" {
		t.Fatal("DXGI wait must not count as streamer work")
	}
	if got := SlowedByVerdict(SlowedByInput{StreamerMs: StreamerStageMs(4, 3, 14), ViewerFPS: 30, TargetFPS: 60}); got != "our streamer" {
		t.Fatalf("real stage times must be able to produce our streamer, got %s", got)
	}
	var roll rollingStage
	now := time.Unix(1_700_000_000, 0)
	roll.add(now, StageSample{Captured: true, Encoded: true, Sent: true, CaptureNs: 4_000_000, ConvertNs: 3_000_000, EncodeNs: 5_000_000, Bytes: 2000})
	snap := roll.snapshot(now.Add(100 * time.Millisecond))
	if snap.CaptureMs < 3.9 || snap.ConvertMs < 2.9 || snap.EncodeMs < 4.9 {
		t.Fatalf("stage window lost timings: %+v", snap)
	}
}

func TestIdleVerdictShowsIdle(t *testing.T) {
	got := VerdictForMonitors([]StageWindow{
		{Idle: true, EncodeMs: 180, CaptureMs: 4, ConvertMs: 3},
		{Idle: true, EncodeMs: 212, CaptureMs: 5, ConvertMs: 2},
	}, SlowedByInput{StreamerMs: 200, ViewerFPS: 2, TargetFPS: 60})
	if got != "idle" {
		t.Fatalf("idle monitors must report idle, got %s", got)
	}
}

func TestRollingMedianIgnoresResetOutliers(t *testing.T) {
	var roll rollingStage
	now := time.Unix(1_700_000_000, 0)
	for i := 0; i < 5; i++ {
		roll.add(now.Add(time.Duration(i)*time.Millisecond), StageSample{Captured: true, Encoded: true, Sent: true, EncodeNs: 8_000_000, CaptureNs: 2_000_000, ConvertNs: 1_000_000, Bytes: 1000})
	}
	roll.add(now.Add(10*time.Millisecond), StageSample{Captured: true, Encoded: true, Sent: true, EncodeNs: 180_000_000, CaptureNs: 2_000_000, ConvertNs: 1_000_000, Bytes: 1000})
	snap := roll.snapshot(now.Add(20 * time.Millisecond))
	if snap.EncodeMs > 15 {
		t.Fatalf("reset outlier inflated encode median: %+v", snap)
	}
}
