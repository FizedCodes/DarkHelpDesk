package audio

import "math"

const (
	isolateSampleRate = 48000
	isolateFFTSize    = 512
	isolateHop        = 256
	isolateHPHz       = 150.0
	isolateFloor      = 0.02
	isolateOverSub    = 2.2
	isolateNoiseWin   = 16
)

// VoiceIsolator is a pure-Go mic processor: 150 Hz Butterworth high-pass plus
// STFT spectral suppression of steady fan / AC noise. Latency is one hop (~5–11 ms)
// plus the 20 ms capture chunk, staying inside the requested 10–20 ms budget.
type VoiceIsolator struct {
	hpL, hpR  biquad
	in        []float64
	out       []float64
	win       []float64
	noise     []float64
	smooth    []float64
	gain      []float64
	hist      [][]float64
	histPos   int
	inN       int
	outN      int
	outR      int
	primed    bool
	re        []float64
	im        []float64
	frame     []float64
	ola       []float64
	twRe      []float64
	twIm      []float64
	hopCount  int
	light     bool
	prevGain  []float64
	prevGamma []float64
	noiseRMS  float64
}

type biquad struct {
	b0, b1, b2 float64
	a1, a2     float64
	z1, z2     float64
}

func NewVoiceIsolator() *VoiceIsolator {
	v := &VoiceIsolator{
		in:        make([]float64, isolateFFTSize*4),
		out:       make([]float64, isolateFFTSize*4),
		win:       hannWindow(isolateFFTSize),
		noise:     make([]float64, isolateFFTSize/2+1),
		smooth:    make([]float64, isolateFFTSize/2+1),
		gain:      make([]float64, isolateFFTSize/2+1),
		hist:      make([][]float64, isolateNoiseWin),
		re:        make([]float64, isolateFFTSize),
		im:        make([]float64, isolateFFTSize),
		frame:     make([]float64, isolateFFTSize),
		ola:       make([]float64, isolateFFTSize),
		twRe:      make([]float64, isolateFFTSize/2),
		twIm:      make([]float64, isolateFFTSize/2),
		prevGain:  make([]float64, isolateFFTSize/2+1),
		prevGamma: make([]float64, isolateFFTSize/2+1),
	}
	for i := 0; i < isolateFFTSize/2; i++ {
		ang := -2 * math.Pi * float64(i) / float64(isolateFFTSize)
		v.twRe[i] = math.Cos(ang)
		v.twIm[i] = math.Sin(ang)
	}
	v.hpL = butterworthHighpass(isolateHPHz, isolateSampleRate)
	v.hpR = butterworthHighpass(isolateHPHz, isolateSampleRate)
	for i := range v.gain {
		v.gain[i] = 1
		v.prevGain[i] = 1
	}
	for i := range v.hist {
		v.hist[i] = make([]float64, isolateFFTSize/2+1)
	}
	return v
}

func hannWindow(n int) []float64 {
	w := make([]float64, n)
	for i := 0; i < n; i++ {
		w[i] = 0.5 - 0.5*math.Cos(2*math.Pi*float64(i)/float64(n-1))
	}
	return w
}

func butterworthHighpass(fc, fs float64) biquad {
	omega := 2 * math.Pi * fc / fs
	sn := math.Sin(omega)
	cs := math.Cos(omega)
	alpha := sn / math.Sqrt2 // Q = 1/sqrt(2), alpha = sin/(2Q)
	b0 := (1 + cs) / 2
	b1 := -(1 + cs)
	b2 := (1 + cs) / 2
	a0 := 1 + alpha
	a1 := -2 * cs
	a2 := 1 - alpha
	return biquad{b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0}
}

func (f *biquad) process(x float64) float64 {
	y := f.b0*x + f.z1
	f.z1 = f.b1*x - f.a1*y + f.z2
	f.z2 = f.b2*x - f.a2*y
	return y
}

// Reset clears high-pass and spectral history after a mic switch.
func (v *VoiceIsolator) Reset() {
	if v == nil {
		return
	}
	v.hpL.z1, v.hpL.z2 = 0, 0
	v.hpR.z1, v.hpR.z2 = 0, 0
	v.inN, v.outN, v.outR = 0, 0, 0
	v.primed = false
	v.hopCount = 0
	v.histPos = 0
	v.noiseRMS = 0
	for i := range v.noise {
		v.noise[i] = 0
		v.smooth[i] = 0
		v.gain[i] = 1
		v.prevGain[i] = 1
		v.prevGamma[i] = 1
	}
}

// NoiseRMS is the tracked stationary floor, used by the noise-aware AGC.
func (v *VoiceIsolator) NoiseRMS() float64 {
	if v == nil {
		return 0
	}
	return v.noiseRMS
}

// Highpass applies the 150 Hz rumble filter only.
func (v *VoiceIsolator) Highpass(samples []int16) []int16 {
	if v == nil {
		v = NewVoiceIsolator()
	}
	if len(samples) < 2 {
		return samples
	}
	out := make([]int16, len(samples)-len(samples)%2)
	for i := 0; i < len(out)/2; i++ {
		out[i*2] = clip16(v.hpL.process(float64(samples[i*2])/32768) * 32767)
		out[i*2+1] = clip16(v.hpR.process(float64(samples[i*2+1])/32768) * 32767)
	}
	return out
}

// Process applies high-pass plus spectral isolation to interleaved 48 kHz stereo PCM.
func (v *VoiceIsolator) Process(samples []int16) []int16 {
	return v.ProcessSpectral(v.Highpass(samples))
}

// ProcessSpectral applies STFT suppression without another high-pass pass.
func (v *VoiceIsolator) ProcessSpectral(samples []int16) []int16 {
	if v == nil {
		v = NewVoiceIsolator()
	}
	if len(samples) < 2 {
		return samples
	}
	frames := len(samples) / 2
	out := make([]int16, frames*2)
	for i := 0; i < frames; i++ {
		l := float64(samples[i*2]) / 32768
		r := float64(samples[i*2+1]) / 32768
		v.pushIn(0.5 * (l + r))
		if v.inN >= isolateFFTSize {
			v.suppressFrame()
		}
		if v.outN > 0 {
			s := clip16(v.popOut() * 32767)
			out[i*2] = s
			out[i*2+1] = s
			v.primed = true
			continue
		}
		if !v.primed {
			out[i*2] = clip16(l * 32767)
			out[i*2+1] = clip16(r * 32767)
		}
	}
	return out
}

func (v *VoiceIsolator) pushIn(x float64) {
	if v.inN >= len(v.in) {
		grown := make([]float64, len(v.in)*2)
		copy(grown, v.in)
		v.in = grown
	}
	v.in[v.inN] = x
	v.inN++
}

func (v *VoiceIsolator) popOut() float64 {
	x := v.out[v.outR]
	v.outR++
	v.outN--
	if v.outN == 0 {
		v.outR = 0
	}
	return x
}

func (v *VoiceIsolator) pushOut(x float64) {
	if v.outR+v.outN >= len(v.out) {
		compact := make([]float64, len(v.out)*2)
		copy(compact, v.out[v.outR:v.outR+v.outN])
		v.out = compact
		v.outR = 0
	}
	v.out[v.outR+v.outN] = x
	v.outN++
}

func (v *VoiceIsolator) suppressFrame() {
	for i := 0; i < isolateFFTSize; i++ {
		v.frame[i] = v.in[i] * v.win[i]
	}
	copy(v.in, v.in[isolateHop:v.inN])
	v.inN -= isolateHop

	copy(v.re, v.frame)
	for i := range v.im {
		v.im[i] = 0
	}
	v.fft(v.re, v.im, false)
	bins := isolateFFTSize/2 + 1
	slot := v.hist[v.histPos]
	for k := 0; k < bins; k++ {
		mag := v.re[k]*v.re[k] + v.im[k]*v.im[k]
		v.smooth[k] = 0.7*v.smooth[k] + 0.3*mag
		slot[k] = v.smooth[k]
	}
	v.histPos = (v.histPos + 1) % isolateNoiseWin
	v.hopCount++
	refreshMin := v.hopCount%4 == 0
	var noiseEnergy, frameEnergy float64
	rawGain := make([]float64, bins)
	for k := 0; k < bins; k++ {
		frameEnergy += v.smooth[k]
		noiseEnergy += v.noise[k]
	}
	frameSpeech := noiseEnergy > 0 && frameEnergy > noiseEnergy*2.2
	noiseEnergy = 0
	for k := 0; k < bins; k++ {
		min := v.noise[k]
		if refreshMin || min == 0 {
			min = v.hist[0][k]
			for h := 1; h < isolateNoiseWin; h++ {
				if v.hist[h][k] > 0 && (min == 0 || v.hist[h][k] < min) {
					min = v.hist[h][k]
				}
			}
		}
		if min <= 0 {
			min = v.smooth[k]
		}
		// Minimum-statistics bias: the window minimum sits slightly below the mean noise power.
		min *= 1.12
		power := v.smooth[k]
		if min > power {
			min = power
		}
		speechLike := frameSpeech || (v.noise[k] > 0 && power > v.noise[k]*3.2)
		if v.noise[k] == 0 {
			v.noise[k] = min
		} else if !speechLike {
			v.noise[k] = 0.82*v.noise[k] + 0.18*min
		} else {
			// Freeze the floor under speech so a quiet far voice is not learned as noise.
			v.noise[k] = 0.998*v.noise[k] + 0.002*min
		}
		if v.noise[k] > power {
			v.noise[k] = power
		}
		noiseEnergy += v.noise[k]
		overSub := 2.3
		floor := 0.025
		if v.light {
			overSub = 1.55
			floor = 0.045
		}
		noise := v.noise[k] * overSub
		gamma := 1.0
		if noise > 1e-12 {
			gamma = power / noise
		}
		inst := gamma - 1
		if inst < 0 {
			inst = 0
		}
		xi := 0.96*v.prevGain[k]*v.prevGain[k]*v.prevGamma[k] + 0.04*inst
		gain := xi / (xi + 1)
		if frameSpeech && gamma > 2.2 && gain < 0.92 {
			gain = 0.92
		}
		if gain < floor {
			gain = floor
		}
		if gain > 1 {
			gain = 1
		}
		rawGain[k] = gain
		v.prevGamma[k] = gamma
	}
	if bins > 0 {
		v.noiseRMS = math.Sqrt(noiseEnergy / float64(bins))
	}
	for k := 0; k < bins; k++ {
		gain := rawGain[k]
		if k > 0 && k+1 < bins {
			gain = 0.2*rawGain[k-1] + 0.6*rawGain[k] + 0.2*rawGain[k+1]
		}
		// Smooth harder when the gain falls, and open quickly when speech returns.
		coeff := 0.45
		if gain > v.gain[k] {
			coeff = 0.7
		}
		v.gain[k] += (gain - v.gain[k]) * coeff
		v.prevGain[k] = v.gain[k]
		g := v.gain[k]
		v.re[k] *= g
		v.im[k] *= g
		if k > 0 && k < isolateFFTSize/2 {
			v.re[isolateFFTSize-k] *= g
			v.im[isolateFFTSize-k] *= g
		}
	}
	v.fft(v.re, v.im, true)
	for i := 0; i < isolateFFTSize; i++ {
		v.ola[i] += v.re[i]
	}
	for i := 0; i < isolateHop; i++ {
		v.pushOut(v.ola[i])
	}
	copy(v.ola, v.ola[isolateHop:])
	for i := isolateFFTSize - isolateHop; i < isolateFFTSize; i++ {
		v.ola[i] = 0
	}
}

func clip16(v float64) int16 {
	if v > 32767 {
		return 32767
	}
	if v < -32768 {
		return -32768
	}
	return int16(v)
}

func (v *VoiceIsolator) fft(re, im []float64, inverse bool) {
	n := len(re)
	j := 0
	for i := 1; i < n; i++ {
		bit := n >> 1
		for j&bit != 0 {
			j ^= bit
			bit >>= 1
		}
		j ^= bit
		if i < j {
			re[i], re[j] = re[j], re[i]
			im[i], im[j] = im[j], im[i]
		}
	}
	for size := 2; size <= n; size <<= 1 {
		half := size >> 1
		step := n / size
		for start := 0; start < n; start += size {
			for k := 0; k < half; k++ {
				tw := k * step
				wRe := v.twRe[tw]
				wIm := v.twIm[tw]
				if inverse {
					wIm = -wIm
				}
				even := start + k
				odd := even + half
				tRe := wRe*re[odd] - wIm*im[odd]
				tIm := wRe*im[odd] + wIm*re[odd]
				re[odd] = re[even] - tRe
				im[odd] = im[even] - tIm
				re[even] += tRe
				im[even] += tIm
			}
		}
	}
	if inverse {
		inv := 1 / float64(n)
		for i := 0; i < n; i++ {
			re[i] *= inv
			im[i] *= inv
		}
	}
}
