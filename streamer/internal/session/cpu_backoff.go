package session

import "time"

const (
	CPUBackoffEnter     = 90.0
	CPUBackoffExit      = 80.0
	CPUBackoffEnterHold = 3 * time.Second
	CPUBackoffExitHold  = 10 * time.Second
	CPUBackoffFPS       = 10
)

// CPUBackoff drops the non-priority monitor after host CPU stays saturated.
type CPUBackoff struct {
	Active    bool
	highSince time.Time
	lowSince  time.Time
}

// Observe feeds one CPU sample. Enter after ≥90% for ≥3s; leave after <80% for ≥10s.
func (b *CPUBackoff) Observe(cpu float64, now time.Time) (active bool, changed bool) {
	was := b.Active
	if !b.Active {
		b.lowSince = time.Time{}
		if cpu >= CPUBackoffEnter {
			if b.highSince.IsZero() {
				b.highSince = now
			}
			if now.Sub(b.highSince) >= CPUBackoffEnterHold {
				b.Active = true
				b.highSince = time.Time{}
			}
		} else {
			b.highSince = time.Time{}
		}
	} else {
		b.highSince = time.Time{}
		if cpu < CPUBackoffExit {
			if b.lowSince.IsZero() {
				b.lowSince = now
			}
			if now.Sub(b.lowSince) >= CPUBackoffExitHold {
				b.Active = false
				b.lowSince = time.Time{}
			}
		} else {
			b.lowSince = time.Time{}
		}
	}
	return b.Active, b.Active != was
}

// MonitorFPSCapWithBackoff keeps the priority monitor's cap and drops every
// other All-view monitor to CPUBackoffFPS while the host is saturated.
func MonitorFPSCapWithBackoff(allView bool, index, active, requested, inactiveCap int, backoff bool) int {
	cap := MonitorFPSCap(allView, index, active, requested, inactiveCap)
	if !backoff || !allView || index == active {
		return cap
	}
	if CPUBackoffFPS < cap {
		return CPUBackoffFPS
	}
	return cap
}

// ApplyCPUBackoffShares scales non-priority bitrate by 10/30 while backoff is on.
func ApplyCPUBackoffShares(shares []float64, active int, backoff bool) []float64 {
	if !backoff || len(shares) == 0 {
		return shares
	}
	out := append([]float64(nil), shares...)
	scale := float64(CPUBackoffFPS) / float64(InactiveFPSCap)
	for i := range out {
		if i != active {
			out[i] *= scale
		}
	}
	return out
}
