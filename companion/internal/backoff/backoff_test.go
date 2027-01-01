package backoff

import (
	"math/rand"
	"testing"
	"time"
)

func TestNextGrowsAndCaps(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	first := Next(1, 5*time.Second, 40*time.Second, 0, rng)
	second := Next(2, 5*time.Second, 40*time.Second, 0, rng)
	capped := Next(8, 5*time.Second, 40*time.Second, 0, rng)
	if first != 5*time.Second {
		t.Fatalf("first=%s", first)
	}
	if second != 10*time.Second {
		t.Fatalf("second=%s", second)
	}
	if capped != 40*time.Second {
		t.Fatalf("capped=%s", capped)
	}
}

func TestJitterStaysWithinBounds(t *testing.T) {
	rng := rand.New(rand.NewSource(42))
	for i := 0; i < 50; i++ {
		got := Next(3, 5*time.Second, 10*time.Minute, 0.2, rng)
		if got < 2*time.Second || got > 10*time.Minute {
			t.Fatalf("jittered delay out of bounds: %s", got)
		}
	}
}
