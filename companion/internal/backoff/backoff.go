package backoff

import (
	"math"
	"math/rand"
	"time"
)

const (
	DefaultBase = 5 * time.Second
	DefaultMax  = 10 * time.Minute
	DefaultJitter = 0.2
)

// Next returns exponential backoff with jitter for the given failure count (1-based).
func Next(failures int, base, max time.Duration, jitter float64, rng *rand.Rand) time.Duration {
	if failures < 1 {
		failures = 1
	}
	if base <= 0 {
		base = DefaultBase
	}
	if max <= 0 {
		max = DefaultMax
	}
	if jitter < 0 {
		jitter = 0
	}
	exp := float64(base) * math.Pow(2, float64(failures-1))
	if exp > float64(max) {
		exp = float64(max)
	}
	if rng == nil {
		rng = rand.New(rand.NewSource(time.Now().UnixNano()))
	}
	spread := exp * jitter
	delta := (rng.Float64()*2 - 1) * spread
	out := time.Duration(exp + delta)
	if out < base/2 {
		out = base / 2
	}
	if out > max {
		out = max
	}
	return out
}
