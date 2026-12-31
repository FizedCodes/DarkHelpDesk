package encode

import (
	"strings"
	"time"
)

const (
	hardwareFallbackAfterCount = 2
	hwRecreateLimit            = 4
	hwRecreateWindow           = 3 * time.Minute
	hwRetryAfter               = 60 * time.Second
	hwRecreateRateLimit        = 3
	hwRecreateRateWindow       = 30 * time.Second
)

// HWRecovery tracks hardware encoder resets, software fallback, and later HW retry.
type HWRecovery struct {
	Consecutive   int
	Recreates     []time.Time
	UsingSoftware bool
	SoftwareSince time.Time
	LastBackoff   time.Duration
	RateRecreates []time.Time
	RateLimited   bool
}

// TransientHardwareError reports MFT timeouts and retryable ProcessOutput failures.
func TransientHardwareError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "need_more_input") || strings.Contains(msg, "need more input") || strings.Contains(msg, "0xc00d6d72") {
		return false
	}
	if strings.Contains(msg, "timed out waiting for mft event 601") {
		return false
	}
	return strings.Contains(msg, "timed out waiting for mft event") ||
		strings.Contains(msg, "processoutput 0x8000ffff")
}

// MFTNeedInputTimeout reports an async encoder wait for METransformNeedInput.
func MFTNeedInputTimeout(err error) bool {
	if err == nil {
		return false
	}
	return strings.Contains(strings.ToLower(err.Error()), "timed out waiting for mft event 601")
}

func (r *HWRecovery) pruneRate(now time.Time) {
	kept := r.RateRecreates[:0]
	for _, at := range r.RateRecreates {
		if now.Sub(at) <= hwRecreateRateWindow {
			kept = append(kept, at)
		}
	}
	r.RateRecreates = kept
}

// AllowRecreate reports whether another hardware rebuild is allowed.
func (r *HWRecovery) AllowRecreate(now time.Time) bool {
	r.pruneRate(now)
	return len(r.RateRecreates) < hwRecreateRateLimit
}

func (r *HWRecovery) noteRecreate(now time.Time) bool {
	if !r.AllowRecreate(now) {
		r.RateLimited = true
		return false
	}
	r.RateRecreates = append(r.RateRecreates, now)
	return true
}

// RecreateRateLimit is the maximum hardware rebuilds allowed in the rate window.
func RecreateRateLimit() int { return hwRecreateRateLimit }

// RecreateRateWindow is the hardware rebuild rate-limit window.
func RecreateRateWindow() time.Duration { return hwRecreateRateWindow }

func (r *HWRecovery) prune(now time.Time) {
	kept := r.Recreates[:0]
	for _, at := range r.Recreates {
		if now.Sub(at) <= hwRecreateWindow {
			kept = append(kept, at)
		}
	}
	r.Recreates = kept
}

// OnSuccess clears the consecutive hardware failure counter.
func (r *HWRecovery) OnSuccess() {
	r.Consecutive = 0
	r.LastBackoff = 0
}

// NoteFailure records a hardware encode failure. A single failure recreates the
// hardware encoder. Software fallback happens only after the consecutive
// threshold and repeated recreates inside the window.
func (r *HWRecovery) NoteFailure(now time.Time) (recreate bool, fallback bool, backoff time.Duration) {
	r.Consecutive++
	if !r.AllowRecreate(now) {
		r.RateLimited = true
		r.LastBackoff = 0
		if r.Consecutive >= hardwareFallbackAfterCount {
			r.UsingSoftware = true
			r.SoftwareSince = now
			return false, true, 0
		}
		return false, false, 0
	}
	r.noteRecreate(now)
	if r.Consecutive < hardwareFallbackAfterCount {
		r.LastBackoff = 20 * time.Millisecond
		return true, false, r.LastBackoff
	}
	r.prune(now)
	if len(r.Recreates) >= hwRecreateLimit {
		r.UsingSoftware = true
		r.SoftwareSince = now
		r.Consecutive = 0
		return false, true, 0
	}
	r.Recreates = append(r.Recreates, now)
	shift := len(r.Recreates)
	if shift > 4 {
		shift = 4
	}
	r.LastBackoff = time.Duration(20*(1<<uint(shift-1))) * time.Millisecond
	r.Consecutive = 0
	return true, false, r.LastBackoff
}

// ShouldRetryHardware reports whether a software fallback should try hardware again.
func (r *HWRecovery) ShouldRetryHardware(now time.Time) bool {
	if !r.UsingSoftware || r.SoftwareSince.IsZero() {
		return false
	}
	return now.Sub(r.SoftwareSince) >= hwRetryAfter
}

// BeginHardwareRetry leaves software fallback so hardware can be opened again.
func (r *HWRecovery) BeginHardwareRetry() {
	r.UsingSoftware = false
	r.SoftwareSince = time.Time{}
	r.Consecutive = 0
	r.LastBackoff = 0
}

// HardwareRetryAfter is the delay before retrying hardware after software fallback.
func HardwareRetryAfter() time.Duration { return hwRetryAfter }

// HardwareConsecutiveThreshold is the minimum consecutive failures before fallback logic.
func HardwareConsecutiveThreshold() int { return hardwareFallbackAfterCount }
