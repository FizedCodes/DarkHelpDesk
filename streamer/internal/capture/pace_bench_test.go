package capture

import (
	"testing"
	"time"
)

func BenchmarkSparseFrameHash1080p(b *testing.B) {
	width, height := 1920, 1080
	frame := make([]byte, width*height*4)
	for i := range frame {
		frame[i] = byte(i)
	}
	b.SetBytes(int64(len(frame)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = FrameHash(frame, width, height)
	}
}

func TestSparseHashLeavesBudgetForSixtyFPSCapture(t *testing.T) {
	width, height := 1920, 1080
	frame := make([]byte, width*height*4)
	start := time.Now()
	for i := 0; i < 60; i++ {
		_ = FrameHash(frame, width, height)
		_ = FrameHash(frame, width, height)
	}
	elapsed := time.Since(start)
	// Two monitors hashed once per 60 FPS loop must stay well under one second.
	if elapsed > 200*time.Millisecond {
		t.Fatalf("sparse idle hash of two 1080p monitors at 60 FPS took %s", elapsed)
	}
	if FrameHashStride() < 16 {
		t.Fatal("idle hash must stay sparse")
	}
}
