package session

import (
	"testing"
	"time"
)

func TestPipelineHoldWaitsForSustainedPriorityShortfall(t *testing.T) {
	var hold PipelineHold
	now := time.Unix(1_700_000_000, 0)
	if got := hold.Apply(now, "pipeline", 32, 60); got != "none" {
		t.Fatalf("first shortfall must stay hidden, got %s", got)
	}
	if got := hold.Apply(now.Add(2*time.Second), "pipeline", 32, 60); got != "none" {
		t.Fatalf("shortfall under 3s must stay hidden, got %s", got)
	}
	if got := hold.Apply(now.Add(3*time.Second), "pipeline", 32, 60); got != "pipeline" {
		t.Fatalf("sustained shortfall must show pipeline, got %s", got)
	}
	if got := hold.Apply(now.Add(4*time.Second), "pipeline", 58, 60); got != "none" {
		t.Fatalf("recovery must hide immediately, got %s", got)
	}
}

func TestPriorityTileRateIgnoresCappedBackgroundTiles(t *testing.T) {
	fps, cap, ok := PriorityTileRate(
		map[int]StageWindow{
			0: {FPS: 10},
			1: {FPS: 34},
		},
		map[int]int{0: 10, 1: 60},
		1,
		60,
	)
	if !ok || fps != 34 || cap != 60 {
		t.Fatalf("priority tile fps=%v cap=%v ok=%v", fps, cap, ok)
	}
	if TileFPSShortfall(34, 30) {
		t.Fatal("34 FPS against the tile's own 30 FPS cap is not a shortfall")
	}
	if !TileFPSShortfall(10, 60) {
		t.Fatal("a 10 FPS tile against a 60 cap is a shortfall")
	}
	if TileFPSShortfall(32, 30) {
		t.Fatal("32 FPS against a 30 FPS cap is not a shortfall")
	}
}
