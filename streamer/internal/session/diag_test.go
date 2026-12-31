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
