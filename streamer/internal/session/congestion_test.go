package session

import (
	"testing"
	"time"
)

func TestCongestionControllerDropsDeltaFramesAndThrottlesBitrate(t *testing.T) {
	c := newCongestionController()
	if c.shouldSkipVideo(false, false) {
		t.Fatal("idle link should keep delta frames")
	}
	if c.shouldSkipVideo(false, true) {
		t.Fatal("queued audio must not by itself skip delta video")
	}
	c.observeVideoWrite(25*time.Millisecond, false, 0)
	scale, congested, _, write, _ := c.snapshot()
	if !congested {
		t.Fatal("slow video writes must mark the link congested")
	}
	if write < 20*time.Millisecond {
		t.Fatalf("video write duration=%s", write)
	}
	if scale >= 1 {
		t.Fatalf("bitrate scale=%v should multiplicatively decrease", scale)
	}
	if !c.shouldSkipVideo(false, false) {
		t.Fatal("congested link must skip non-keyframe video so audio can write first")
	}
	if c.shouldSkipVideo(true, false) {
		t.Fatal("keyframes should still be eligible while congested")
	}
	for i := 0; i < 20; i++ {
		c.observeVideoWrite(3*time.Millisecond, false, 0)
	}
	recovered, still, _, _, _ := c.snapshot()
	if still {
		t.Fatal("fast writes should clear congestion")
	}
	if recovered <= scale {
		t.Fatalf("bitrate scale should recover additively, before=%v after=%v", scale, recovered)
	}
}

func TestCongestionAudioWaitAppliesBackpressure(t *testing.T) {
	c := newCongestionController()
	c.observeAudioWait(20 * time.Millisecond)
	scale, congested, _, _, wait := c.snapshot()
	if !congested || wait < 12*time.Millisecond {
		t.Fatalf("audio queue wait should congest the writer, congested=%v wait=%s", congested, wait)
	}
	if scale >= 1 {
		t.Fatalf("audio wait should lower bitrate scale, got %v", scale)
	}
}
