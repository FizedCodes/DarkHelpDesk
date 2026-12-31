package session

import (
	"testing"
	"time"
)

func TestFairnessIdleWhenNotCongested(t *testing.T) {
	f := NewFairnessController(100_000, time.Second)
	f.SetShares(EqualShares([]int{0, 1}))
	now := time.Now()
	if !f.Allow(0, 90_000, now, false) {
		t.Fatal("fairness must stay idle when the link is not congested")
	}
	f.NoteSent(0, 90_000, now)
	if !f.Allow(0, 90_000, now, false) {
		t.Fatal("uncongested flood must still be allowed")
	}
}

func TestFairnessStopsJPEGFloodFromStarvingOtherMonitor(t *testing.T) {
	f := NewFairnessController(100_000, time.Second)
	f.SetShares(EqualShares([]int{0, 1}))
	now := time.Now()
	if !f.Allow(0, 40_000, now, true) {
		t.Fatal("first JPEG frame should fit the monitor share")
	}
	f.NoteSent(0, 40_000, now)
	if f.Allow(0, 40_000, now, true) {
		t.Fatal("congested JPEG flood must be capped at the monitor share")
	}
	if !f.Allow(1, 20_000, now, true) {
		t.Fatal("the other monitor must keep its share while JPEG floods")
	}
}
