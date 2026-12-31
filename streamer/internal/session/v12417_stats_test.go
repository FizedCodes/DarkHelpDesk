package session

import (
	"testing"
	"time"

	"darkhelpdesk/streamer/internal/protocol"
)

func TestMonitorStatsKeepSentRateWhenWindowWasCleared(t *testing.T) {
	now := time.Now()
	stage := &rollingStage{}
	for i := 0; i < 12; i++ {
		stage.add(now.Add(-time.Duration(i)*50*time.Millisecond), StageSample{
			Sent:    true,
			Encoded: true,
			Bytes:   4000,
			Encoder: "NVENC · CPU",
			Convert: "CPU",
		})
	}
	srv := &Server{
		stages:       map[int]*rollingStage{1: stage},
		sentWindow:   map[int]int{},
		sentBytesWin: map[int]int{},
		lastSentAt:   map[int]time.Time{1: now},
		statsAt:      now.Add(-time.Second),
		fallbackReason: map[int]string{
			1: "zero-copy failed: timed out waiting for MFT event 601",
		},
		idleMon: map[int]bool{},
	}
	msg := protocol.Message{}
	srv.attachDiag(&msg)
	row, ok := msg.MonitorStats["1"].(map[string]any)
	if !ok {
		t.Fatalf("missing monitor stats: %#v", msg.MonitorStats)
	}
	fps, _ := row["fps"].(float64)
	if fps <= 0 {
		t.Fatalf("tile fps stayed 0 while the fallback encoder sent frames: %#v", row)
	}
	if row["encoder"] != "NVENC · CPU" {
		t.Fatalf("stats must name the encoder that sent frames, got %#v", row["encoder"])
	}
}
