package session

import "time"

const (
	CPUBackoffEnter     = 75.0
	CPUBackoffExit      = 65.0
	GameLoadSoftwareFPS = 5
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

// Observe feeds one CPU sample. Enter after ≥75% for ≥3s; leave after <65% for ≥10s.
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
	return MonitorFPSCapForLoad(allView, index, active, requested, inactiveCap, backoff, false)
}

// MonitorFPSCapForLoad caps the non-priority monitor under CPU backoff or a foreground game.
// Software H.264 on that monitor is capped to 5 FPS.
func MonitorFPSCapForLoad(allView bool, index, active, requested, inactiveCap int, load bool, software bool) int {
	if requested <= 0 {
		requested = 60
	}
	// Single-monitor view always uses the full requested cap. The 10 FPS
	// background/game cap applies only to a non-priority tile in All view.
	if !allView {
		return requested
	}
	cap := MonitorFPSCap(allView, index, active, requested, inactiveCap)
	if !load || index == active {
		return cap
	}
	limit := CPUBackoffFPS
	if software && GameLoadSoftwareFPS < limit {
		limit = GameLoadSoftwareFPS
	}
	if limit < cap {
		return limit
	}
	return cap
}

// SkipIdleNonPriority reports whether a unchanged non-priority monitor should be skipped under game load.
func SkipIdleNonPriority(load bool, index, active int, dirty, pending bool) bool {
	return load && index != active && !dirty && !pending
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
