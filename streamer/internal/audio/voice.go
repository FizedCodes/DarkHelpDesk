package audio

import "math"

const (
	voiceTargetRMS   = 0.12
	voiceMinAGC      = 1.0
	voiceMaxAGC      = 12.0
	voiceNoiseFloor  = 0.012
	voiceGateRMS     = 0.008
	voiceGateClose   = 0.0045
	voiceGateHoldN   = 10 // 200 ms of 20 ms chunks
	voiceCompressThr = 0.45
	voiceCompressRat = 3.0
	duckAmount       = 0.38
	duckAttack       = 0.35
	duckRelease      = 0.08
	speechRMS        = 0.02
)

// VoiceProcessor applies lightweight mic AGC, compression, gating, and desktop ducking.
type VoiceProcessor struct {
	agcGain   float64
	gate      float64
	gateOpen  bool
	gateHold  int
	duck      float64
	speaking  bool
	desktopPk int
	micPk     int
	micHoldPk  int
	noiseRMS   float64
	noiseAware bool
}

// SetNoiseAwareAGC keeps the v1.24.25 speech detector and downward expander off
// unless the viewer opts in. The default path is the v1.24.22 AGC.
func (p *VoiceProcessor) SetNoiseAwareAGC(enabled bool) {
	if p == nil {
		return
	}
	p.noiseAware = enabled
}

func NewVoiceProcessor() *VoiceProcessor {
	return &VoiceProcessor{agcGain: 1, gate: 1, duck: 1}
}

func (p *VoiceProcessor) Peaks() (desktop, mic int) {
	if p == nil {
		return 0, 0
	}
	mic = p.micHoldPk
	if mic < p.micPk {
		mic = p.micPk
	}
	return p.desktopPk, mic
}

// MicEffectsBypass reports whether mic processing should skip HPF, isolation, and the gate.
func MicEffectsBypass(agc, isolation bool) bool {
	return !agc && !isolation
}

func (p *VoiceProcessor) Reset() {
	if p == nil {
		return
	}
	p.agcGain = 1
	p.gate = 1
	p.gateOpen = false
	p.gateHold = 0
	p.duck = 1
	p.speaking = false
	p.noiseRMS = 0
	p.micPk = 0
	p.micHoldPk = 0
}

func (p *VoiceProcessor) noteMicPeak(peak int) {
	p.micPk = peak
	if peak >= p.micHoldPk {
		p.micHoldPk = peak
		return
	}
	p.micHoldPk = int(float64(p.micHoldPk) * 0.92)
	if p.micHoldPk < peak {
		p.micHoldPk = peak
	}
}

// BalanceSingleSidedStereo copies a one-sided stereo mic onto both ears.
func BalanceSingleSidedStereo(samples []int16) []int16 {
	if len(samples) < 4 {
		return samples
	}
	var left, right float64
	frames := len(samples) / 2
	for i := 0; i < frames; i++ {
		l := float64(samples[i*2])
		r := float64(samples[i*2+1])
		left += l * l
		right += r * r
	}
	left = math.Sqrt(left / float64(frames))
	right = math.Sqrt(right / float64(frames))
	out := append([]int16(nil), samples...)
	switch {
	case left > 80 && left > right*8:
		for i := 0; i < frames; i++ {
			out[i*2+1] = out[i*2]
		}
	case right > 80 && right > left*8:
		for i := 0; i < frames; i++ {
			out[i*2] = out[i*2+1]
		}
	}
	return out
}

func rmsStereo(samples []int16) float64 {
	if len(samples) == 0 {
		return 0
	}
	var sum float64
	for _, sample := range samples {
		v := float64(sample) / 32768
		sum += v * v
	}
	return math.Sqrt(sum / float64(len(samples)))
}

func peakAbs(samples []int16) int {
	peak := 0
	for _, sample := range samples {
		v := int(sample)
		if v < 0 {
			v = -v
		}
		if v > peak {
			peak = v
		}
	}
	return peak
}

// ProcessMic balances, gates, compresses, and optionally AGCs the capture mic.
func (p *VoiceProcessor) ProcessMic(mic []int16, volume int, boost bool, enabled bool) []int16 {
	if p == nil {
		p = NewVoiceProcessor()
	}
	balanced := BalanceSingleSidedStereo(mic)
	gain := float64(MicGain(volume, boost || volume > 100))
	if !enabled {
		out := make([]int16, len(balanced))
		for i, sample := range balanced {
			out[i] = softClipKnee(float64(sample) * gain)
		}
		p.noteMicPeak(peakAbs(out))
		p.speaking = rmsStereo(out) >= speechRMS
		return out
	}
	level := rmsStereo(balanced)
	expand := 1.0
	if p.noiseAware {
		if p.noiseRMS == 0 {
			p.noiseRMS = level
		} else if level < p.noiseRMS {
			p.noiseRMS = 0.85*p.noiseRMS + 0.15*level
		} else if level < p.noiseRMS*1.8 {
			p.noiseRMS = 0.995*p.noiseRMS + 0.005*level
		}
		speech := level > math.Max(0.01, p.noiseRMS*2.6)
		if speech {
			want := voiceTargetRMS / level
			if want < voiceMinAGC {
				want = voiceMinAGC
			}
			if want > voiceMaxAGC {
				want = voiceMaxAGC
			}
			coeff := 0.04
			if want < p.agcGain {
				coeff = 0.12
			}
			p.agcGain += (want - p.agcGain) * coeff
		} else if p.agcGain > 1 {
			p.agcGain += (1 - p.agcGain) * 0.015
		}
		speechThresh := math.Max(0.012, p.noiseRMS*2.2)
		if !speech && level > 0 && level < speechThresh {
			ratio := level / speechThresh
			expand = ratio * ratio
			if expand < 0.12 {
				expand = 0.12
			}
		}
	} else {
		if p.noiseRMS == 0 {
			p.noiseRMS = level
		} else if level < p.noiseRMS {
			p.noiseRMS = 0.8*p.noiseRMS + 0.2*level
		} else {
			p.noiseRMS = 0.98*p.noiseRMS + 0.02*level
		}
		nearNoise := level < 0.01 && level <= math.Max(voiceNoiseFloor*0.6, p.noiseRMS*1.35)
		if level > 0.0008 && !nearNoise {
			want := voiceTargetRMS / level
			if want < voiceMinAGC {
				want = voiceMinAGC
			}
			if want > voiceMaxAGC {
				want = voiceMaxAGC
			}
			coeff := 0.08
			if want < p.agcGain {
				coeff = 0.22
			}
			p.agcGain += (want - p.agcGain) * coeff
		}
	}
	out := make([]int16, len(balanced))
	for i, sample := range balanced {
		x := float64(sample) / 32768 * p.agcGain * gain * expand
		ax := math.Abs(x)
		if ax > voiceCompressThr {
			over := ax - voiceCompressThr
			ax = voiceCompressThr + over/voiceCompressRat
			if x < 0 {
				x = -ax
			} else {
				x = ax
			}
		}
		out[i] = softClipKnee(x * 32767)
	}
	p.noteMicPeak(peakAbs(out))
	p.speaking = rmsStereo(out) >= speechRMS
	return out
}

// ApplyGate attenuates residual noise after isolation.
// Open and close thresholds differ, and the gate stays open for 200 ms after speech.
func (p *VoiceProcessor) ApplyGate(mic []int16) []int16 {
	if p == nil {
		p = NewVoiceProcessor()
	}
	level := rmsStereo(mic)
	if level >= voiceGateRMS {
		p.gateOpen = true
		p.gateHold = voiceGateHoldN
	} else if p.gateOpen && level >= voiceGateClose {
		p.gateHold = voiceGateHoldN
	} else if p.gateHold > 0 {
		p.gateHold--
	} else {
		p.gateOpen = false
	}
	target := 0.08
	if p.gateOpen || p.gateHold > 0 {
		target = 1
	}
	coeff := 0.35
	if target > p.gate {
		coeff = 0.55
	}
	p.gate += (target - p.gate) * coeff
	out := make([]int16, len(mic))
	for i, sample := range mic {
		out[i] = int16(float64(sample) * p.gate)
	}
	return out
}

// PeakDb converts a PCM peak into dBFS for the held mixer meter.
func PeakDb(peak int) float64 {
	if peak <= 0 {
		return -60
	}
	db := 20 * math.Log10(float64(peak)/32767)
	if db < -60 {
		return -60
	}
	return db
}

// DuckDesktop lowers desktop audio smoothly while mic speech is present.
func (p *VoiceProcessor) DuckDesktop(desktop []int16, enabled bool) []int16 {
	if p == nil {
		p = NewVoiceProcessor()
	}
	p.desktopPk = peakAbs(desktop)
	target := 1.0
	if enabled && p.speaking {
		target = duckAmount
	}
	coeff := duckRelease
	if target < p.duck {
		coeff = duckAttack
	}
	p.duck += (target - p.duck) * coeff
	if math.Abs(p.duck-1) < 0.01 && target == 1 {
		p.duck = 1
		return desktop
	}
	out := make([]int16, len(desktop))
	for i, sample := range desktop {
		out[i] = int16(float64(sample) * p.duck)
	}
	p.desktopPk = peakAbs(out)
	return out
}

// MixVoiceAndDesktop sums processed desktop and mic audio through a soft limiter.
func MixVoiceAndDesktop(desktop, mic []int16) []int16 {
	n := len(desktop)
	if len(mic) > n {
		n = len(mic)
	}
	n -= n % 2
	out := make([]int16, n)
	for i := 0; i < n; i++ {
		var d, m float64
		if i < len(desktop) {
			d = float64(desktop[i])
		}
		if i < len(mic) {
			m = float64(mic[i])
		}
		out[i] = softClipKnee(d + m)
	}
	return out
}

// MicGainDb converts mixer percent into a display dB value.
func MicGainDb(volume int, boost bool) float64 {
	gain := float64(MicGain(volume, boost || volume > 100))
	if gain <= 0 {
		return -60
	}
	return 20 * math.Log10(gain)
}
