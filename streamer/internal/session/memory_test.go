package session

import "testing"

func TestMemoryGrowingWarnsOnlyOnSteadyGrowth(t *testing.T) {
	if memoryGrowing([]uint64{10, 20, 30}) {
		t.Fatal("too few samples must not warn")
	}
	steady := []uint64{100 << 20, 110 << 20, 120 << 20, 130 << 20, 140 << 20}
	if !memoryGrowing(steady) {
		t.Fatal("steady growth must warn")
	}
	flat := []uint64{100 << 20, 110 << 20, 105 << 20, 130 << 20, 140 << 20}
	if memoryGrowing(flat) {
		t.Fatal("a dip must not count as a leak")
	}
}

func TestInFlightCapIsLowerForBackgroundTile(t *testing.T) {
	if InFlightCap(true) != 1 || InFlightCap(false) != 2 {
		t.Fatalf("caps background=%d active=%d", InFlightCap(true), InFlightCap(false))
	}
}
