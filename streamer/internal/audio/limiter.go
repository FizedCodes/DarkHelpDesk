package audio

import "math"

// Soft-knee output limiter applied after the desktop+mic mix.
// Threshold is gentle so a loud Discord mic does not pump the rest of the mix.
const (
	limiterThreshold = 0.72
	limiterKnee      = 0.18
	limiterCeiling   = 0.95
	limiterAttack    = 0.35
	limiterRelease   = 0.08
)

// Limiter is a per-stream envelope follower with a soft knee.
type Limiter struct {
	gain float64
}

func NewLimiter() *Limiter {
	return &Limiter{gain: 1}
}

func (l *Limiter) Reset() {
	if l == nil {
		return
	}
	l.gain = 1
}

// Apply runs a stereo-linked soft-knee compressor/limiter in place.
func (l *Limiter) Apply(samples []int16) []int16 {
	if l == nil || len(samples) < 2 {
		return samples
	}
	if l.gain <= 0 {
		l.gain = 1
	}
	for i := 0; i+1 < len(samples); i += 2 {
		left := float64(samples[i]) / 32768
		right := float64(samples[i+1]) / 32768
		peak := math.Abs(left)
		if absR := math.Abs(right); absR > peak {
			peak = absR
		}
		target := 1.0
		if peak > limiterThreshold && peak > 0 {
			over := peak - limiterThreshold
			desired := peak
			if over < limiterKnee {
				// Quadratic knee: gradual onset, no hard corner.
				desired = limiterThreshold + over*over/(2*limiterKnee)
			} else {
				desired = limiterThreshold + limiterKnee/2 + (over-limiterKnee)*0.35
			}
			if desired > limiterCeiling {
				desired = limiterCeiling
			}
			target = desired / peak
		}
		coeff := limiterRelease
		if target < l.gain {
			coeff = limiterAttack
		}
		l.gain += (target - l.gain) * coeff
		if l.gain > 1 {
			l.gain = 1
		}
		if l.gain < 0.05 {
			l.gain = 0.05
		}
		samples[i] = clipInt16(left * l.gain * 32768)
		samples[i+1] = clipInt16(right * l.gain * 32768)
	}
	return samples
}

func clipInt16(v float64) int16 {
	if v > 32767 {
		return 32767
	}
	if v < -32768 {
		return -32768
	}
	return int16(v)
}
