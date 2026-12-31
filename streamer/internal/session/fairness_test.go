package session

import (
	"testing"
	"time"
)

func TestFairnessStopsOneMonitorFromStarvingAnother(t *testing.T) {
	fair := NewFairnessController(400_000, time.Second)
	fair.SetShares(EqualShares([]int{0, 1}))
	now := time.Now()
	allowed0 := 0
	allowed1 := 0
	for i := 0; i < 20; i++ {
		if fair.Allow(1, 115_000, now) {
			fair.NoteSent(1, 115_000, now)
			allowed1++
		}
		if fair.Allow(0, 8_000, now) {
			fair.NoteSent(0, 8_000, now)
			allowed0++
		}
	}
	if allowed1 >= 20 {
		t.Fatal("hogging JPEG monitor must be budget-capped")
	}
	if allowed0 == 0 {
		t.Fatal("the other monitor must still send under a JPEG flood")
	}
	if !fair.Hogging(1) {
		t.Fatal("JPEG flood must mark monitor 1 as hogging")
	}
	if fair.Hogging(0) {
		t.Fatal("the NVENC monitor must keep its own budget")
	}
}

func TestEqualSharesSplitTwoMonitors(t *testing.T) {
	shares := EqualShares([]int{0, 1})
	if shares[0] != 0.5 || shares[1] != 0.5 {
		t.Fatalf("shares=%v", shares)
	}
}
