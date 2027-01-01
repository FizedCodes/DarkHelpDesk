package audio

import (
	"sync"

	rnnoise "github.com/VoiceBlender/rnnoise-go"
	"github.com/VoiceBlender/rnnoise-go/model"
)

const (
	IsolationLight    = "light"
	IsolationStandard = "standard"
	IsolationStrong   = "strong"
	rnnoiseFrame      = 480 // 10 ms at 48 kHz
)

var (
	rnnoiseOnce  sync.Once
	rnnoiseModel *rnnoise.Model
	rnnoiseErr   error
)

// RNNoiseAvailable reports whether the embedded RNNoise model loaded.
func RNNoiseAvailable() bool {
	rnnoiseOnce.Do(func() {
		rnnoiseModel, rnnoiseErr = model.Load()
	})
	return rnnoiseErr == nil && rnnoiseModel != nil
}

// NormalizeIsolationMode maps UI / protocol values onto light, standard, or strong.
// Unknown and empty values use Light so a new host does not opt into Strong (AI).
func NormalizeIsolationMode(mode string) string {
	switch mode {
	case IsolationStandard:
		return IsolationStandard
	case IsolationStrong:
		return IsolationStrong
	default:
		return IsolationLight
	}
}

// DefaultIsolationMode is Light: stationary fan and hiss only.
func DefaultIsolationMode() string {
	return IsolationLight
}

// RNNoiseIsolator runs RNNoise on 48 kHz 10 ms mono frames.
type RNNoiseIsolator struct {
	den     *rnnoise.Denoiser
	pending []int16
	out     []int16
	inBuf   []int16
	outBuf  []int16
}

func NewRNNoiseIsolator() *RNNoiseIsolator {
	if !RNNoiseAvailable() {
		return nil
	}
	den, err := rnnoise.New(rnnoise.Options{
		SampleRate:     CanonicalRate,
		Model:          rnnoiseModel,
		Aggressiveness: 1.35,
		GainFloorDB:    -28,
	})
	if err != nil {
		return nil
	}
	return &RNNoiseIsolator{
		den:    den,
		inBuf:  make([]int16, rnnoiseFrame),
		outBuf: make([]int16, rnnoiseFrame),
	}
}

// Process denoises interleaved stereo PCM. sampleRate is resampled to 48 kHz
// for RNNoise and converted back so the caller always receives the original rate.
func (r *RNNoiseIsolator) Process(samples []int16, sampleRate int) []int16 {
	if r == nil || r.den == nil || len(samples) < 2 {
		return samples
	}
	rate := sampleRate
	if rate <= 0 {
		rate = CanonicalRate
	}
	work := samples
	if rate != CanonicalRate {
		work = ResampleStereo(samples, rate, CanonicalRate)
	}
	frames := len(work) / 2
	mono := make([]int16, 0, len(r.pending)+frames)
	mono = append(mono, r.pending...)
	for i := 0; i < frames; i++ {
		l := int(work[i*2])
		rv := int(work[i*2+1])
		mono = append(mono, int16((l+rv)/2))
	}
	produced := 0
	for produced+rnnoiseFrame <= len(mono) {
		copy(r.inBuf, mono[produced:produced+rnnoiseFrame])
		if _, err := r.den.ProcessInt16(r.outBuf, r.inBuf); err != nil {
			copy(r.outBuf, r.inBuf)
		}
		r.out = append(r.out, r.outBuf...)
		produced += rnnoiseFrame
	}
	r.pending = append([]int16(nil), mono[produced:]...)

	need := frames
	outMono := make([]int16, need)
	if len(r.out) >= need {
		copy(outMono, r.out[:need])
		r.out = append([]int16(nil), r.out[need:]...)
	} else {
		copy(outMono[need-len(r.out):], r.out)
		r.out = r.out[:0]
	}
	stereo := make([]int16, need*2)
	for i := 0; i < need; i++ {
		stereo[i*2] = outMono[i]
		stereo[i*2+1] = outMono[i]
	}
	if rate != CanonicalRate {
		back := ResampleStereo(stereo, CanonicalRate, rate)
		want := (len(samples) / 2) * 2
		if len(back) > want {
			return back[:want]
		}
		if len(back) < want {
			padded := make([]int16, want)
			copy(padded, back)
			return padded
		}
		return back
	}
	return stereo
}

// ApplyVoiceIsolation runs Strong (AI) when requested and available.
// Light keeps every voice and only pulls down stationary noise. Standard stays the spectral filter.
func ApplyVoiceIsolation(iso *VoiceIsolator, rnn *RNNoiseIsolator, samples []int16, mode string) ([]int16, string, *RNNoiseIsolator) {
	used := NormalizeIsolationMode(mode)
	if used == IsolationStrong {
		if rnn == nil {
			rnn = NewRNNoiseIsolator()
		}
		if rnn != nil {
			return rnn.Process(samples, CanonicalRate), IsolationStrong, rnn
		}
		used = IsolationStandard
	}
	if iso == nil {
		iso = NewVoiceIsolator()
	}
	iso.light = used == IsolationLight
	return iso.ProcessSpectral(samples), used, rnn
}

// ProcessMicDSP keeps the required order: high-pass -> AGC -> isolation -> gate.
// When AGC and isolation are both off, the mic is a true bypass: volume only.
func ProcessMicDSP(iso *VoiceIsolator, rnn *RNNoiseIsolator, proc *VoiceProcessor, mic []int16, volume int, boost, agc, isolation bool, mode string) ([]int16, *RNNoiseIsolator) {
	if iso == nil {
		iso = NewVoiceIsolator()
	}
	if proc == nil {
		proc = NewVoiceProcessor()
	}
	if MicEffectsBypass(agc, isolation) {
		return proc.ProcessMic(mic, volume, boost, false), rnn
	}
	src := mic
	if isolation {
		src = iso.Highpass(mic)
	}
	processed := proc.ProcessMic(src, volume, boost, agc)
	if isolation {
		var used string
		processed, used, rnn = ApplyVoiceIsolation(iso, rnn, processed, mode)
		_ = used
	}
	return proc.ApplyGate(processed), rnn
}
