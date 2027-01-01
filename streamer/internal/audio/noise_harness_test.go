package audio

import (
	"math"
	"testing"
)

func dbFS(rms float64) float64 {
	if rms <= 1e-12 {
		return -120
	}
	return 20 * math.Log10(rms)
}

func scaleToRMS(samples []int16, target float64) []int16 {
	current := rmsStereo(samples)
	if current <= 1e-12 {
		return samples
	}
	gain := target / current
	out := make([]int16, len(samples))
	for i, sample := range samples {
		out[i] = clip16(float64(sample) * gain)
	}
	return out
}

func brownNoiseStereo(frames int, seed uint32) []int16 {
	out := make([]int16, frames*2)
	x := seed
	var brown float64
	for i := 0; i < frames; i++ {
		x = x*1664525 + 1013904223
		white := (float64(int32(x>>8)%20001) - 10000) / 10000
		brown = 0.98*brown + 0.02*white
		s := clip16(brown * 8 * 32767)
		out[i*2] = s
		out[i*2+1] = s
	}
	return out
}

func speechHarmonicStereo(frames int, f0 float64) []int16 {
	out := make([]int16, frames*2)
	for i := 0; i < frames; i++ {
		t := float64(i) / CanonicalRate
		env := 0.15 + 0.85*math.Max(0, math.Sin(2*math.Pi*3.5*t))
		var s float64
		for h := 1; h <= 8; h++ {
			s += math.Sin(2*math.Pi*f0*float64(h)*t) / float64(h)
		}
		v := clip16(env * s * 4000)
		out[i*2] = v
		out[i*2+1] = v
	}
	return out
}

func mixHarnessStereo(a, b []int16) []int16 {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	out := make([]int16, n)
	for i := 0; i < n; i++ {
		sum := int(a[i]) + int(b[i])
		if sum > 32767 {
			sum = 32767
		}
		if sum < -32768 {
			sum = -32768
		}
		out[i] = int16(sum)
	}
	return out
}

func processLight(iso *VoiceIsolator, pcm []int16) []int16 {
	iso.light = true
	return processChunks(iso, pcm)
}

func TestStationaryNoiseHarnessReducesFanAndKeepsFarSpeech(t *testing.T) {
	fanTarget := math.Pow(10, -28.0/20)
	fan := scaleToRMS(brownNoiseStereo(CanonicalRate*2, 21), fanTarget)
	iso := NewVoiceIsolator()
	_ = processLight(iso, fan[:CanonicalRate*2])
	fanOut := processLight(iso, fan)
	fanInRMS := rmsTail(fan, CanonicalRate/2)
	fanOutRMS := rmsTail(fanOut, CanonicalRate/2)
	reduction := dbFS(fanInRMS) - dbFS(fanOutRMS)
	t.Logf("fan noise reduction %.2f dB (in %.2f dBFS, out %.2f dBFS)", reduction, dbFS(fanInRMS), dbFS(fanOutRMS))
	if reduction < 6 {
		t.Fatalf("stationary fan reduction %.2f dB, want at least 6 dB", reduction)
	}

	for _, level := range []float64{-10, -20} {
		speech := scaleToRMS(speechHarmonicStereo(CanonicalRate, 140), math.Pow(10, level/20))
		speechIso := NewVoiceIsolator()
		_ = processLight(speechIso, fan[:CanonicalRate*2])
		speechOut := processLight(speechIso, speech)
		inRMS := rmsTail(speech, CanonicalRate/4)
		outRMS := rmsTail(speechOut, CanonicalRate/4)
		loss := dbFS(inRMS) - dbFS(outRMS)
		t.Logf("speech at %.0f dBFS attenuation %.2f dB", level, loss)
		if loss > 3 {
			t.Fatalf("speech at %.0f dBFS attenuated %.2f dB, want no more than 3 dB", level, loss)
		}

		mixed := mixHarnessStereo(fan[:len(speech)], speech)
		mixIso := NewVoiceIsolator()
		_ = processLight(mixIso, fan[:CanonicalRate*2])
		mixOut := processLight(mixIso, mixed)
		// Far speech must stay within a few dB of the speech-only output.
		mixRMS := rmsTail(mixOut, CanonicalRate/4)
		if dbFS(outRMS)-dbFS(mixRMS) > 3 && mixRMS < outRMS {
			t.Fatalf("mixed far speech at %.0f dBFS fell %.2f dB below speech-only output", level, dbFS(outRMS)-dbFS(mixRMS))
		}
	}
}
