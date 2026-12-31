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
	c.observeVideoWrite(25*time.Millisecond, false, 0)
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
	now := time.Now()
	c.now = func() time.Time { return now }
	for i := 0; i < 20; i++ {
		now = now.Add(250 * time.Millisecond)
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

func TestNoCongestionKeepsFullBitrateScale(t *testing.T) {
	c := newCongestionController()
	now := time.Now()
	c.now = func() time.Time { return now }
	for i := 0; i < 80; i++ {
		now = now.Add(25 * time.Millisecond)
		c.observeVideoWrite(3*time.Millisecond, true, 0)
	}
	scale, congested, _, _, _ := c.snapshot()
	if congested {
		t.Fatal("queued audio on a fast LAN write must not mark congestion")
	}
	if scale != 1 {
		t.Fatalf("no-congestion scale=%v, want 1", scale)
	}
}

func TestCongestionPulseBacksOffThenRecoversToTarget(t *testing.T) {
	c := newCongestionController()
	now := time.Now()
	c.now = func() time.Time { return now }
	for i := 0; i < 3; i++ {
		c.observeLink(25*time.Millisecond, false, 0, true)
	}
	scale, congested, _, _, _ := c.snapshot()
	if !congested || scale >= 1 {
		t.Fatalf("congestion pulse scale=%v congested=%v", scale, congested)
	}
	held := scale
	c.observeLink(25*time.Millisecond, false, 0, true)
	again, _, _, _, _ := c.snapshot()
	if again != held {
		t.Fatalf("hold window must prevent a second cut, before=%v after=%v", held, again)
	}
	for i := 0; i < 20; i++ {
		now = now.Add(250 * time.Millisecond)
		c.observeVideoWrite(3*time.Millisecond, false, 0)
	}
	recovered, still, _, _, _ := c.snapshot()
	if still {
		t.Fatal("cleared congestion must return to idle")
	}
	if recovered < 0.99 {
		t.Fatalf("scale=%v, want recovery to the full target", recovered)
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
