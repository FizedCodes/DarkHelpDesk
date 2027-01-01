package audio

import (
	"math"
	"testing"
	"time"
)

func mixStereo(a, b []int16) []int16 {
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

func speechLikeStereo(frames int, amp float64) []int16 {
	out := make([]int16, frames*2)
	for i := 0; i < frames; i++ {
		t := float64(i) / CanonicalRate
		env := 0.55 + 0.45*math.Sin(2*math.Pi*3*t)
		s := amp * env * (0.62*math.Sin(2*math.Pi*180*t) + 0.28*math.Sin(2*math.Pi*360*t) + 0.10*math.Sin(2*math.Pi*720*t))
		v := int16(s)
		out[i*2] = v
		out[i*2+1] = v
	}
	return out
}

func fanNoiseStereo(frames int, amp float64, seed uint32) []int16 {
	out := noiseStereo(frames, amp, seed)
	rumble := isolateSineStereo(90, frames, amp*0.7)
	return mixStereo(out, rumble)
}

func processRNNoiseChunks(rnn *RNNoiseIsolator, pcm []int16) []int16 {
	out := make([]int16, 0, len(pcm))
	chunk := CanonicalChunkFrames * CanonicalChannels
	for i := 0; i < len(pcm); i += chunk {
		end := i + chunk
		if end > len(pcm) {
			end = len(pcm)
		}
		out = append(out, rnn.Process(pcm[i:end], CanonicalRate)...)
	}
	return out
}

func TestRNNoiseAvailableAndDefaultMode(t *testing.T) {
	if !RNNoiseAvailable() {
		t.Fatal("embedded RNNoise model should load in the pure-Go port")
	}
	if DefaultIsolationMode() != IsolationLight {
		t.Fatalf("default isolation mode=%s", DefaultIsolationMode())
	}
	if NormalizeIsolationMode("standard") != IsolationStandard {
		t.Fatal("standard mode should stay standard")
	}
	if NormalizeIsolationMode("strong") != IsolationStrong {
		t.Fatal("saved strong mode should stay strong")
	}
	if NormalizeIsolationMode("") != IsolationLight {
		t.Fatal("empty mode should default to light")
	}
}

func TestRNNoiseResamplesTo48kTenMsFrames(t *testing.T) {
	rnn := NewRNNoiseIsolator()
	if rnn == nil {
		t.Fatal("RNNoise isolator missing")
	}
	if rnn.den.FrameSize() != rnnoiseFrame {
		t.Fatalf("RNNoise frame=%d, want %d", rnn.den.FrameSize(), rnnoiseFrame)
	}
	in := isolateSineStereo(440, 441, 5000) // 10 ms at 44.1 kHz
	out := rnn.Process(in, 44100)
	if len(out) != len(in) {
		t.Fatalf("resampled RNNoise must keep caller length, in=%d out=%d", len(in), len(out))
	}
}

func TestRNNoiseSuppressesFanNoiseAndKeepsSpeech(t *testing.T) {
	rnn := NewRNNoiseIsolator()
	if rnn == nil {
		t.Fatal("RNNoise isolator missing")
	}
	noise := fanNoiseStereo(CanonicalRate, 4200, 19)
	_ = processRNNoiseChunks(rnn, noise)
	noiseOut := processRNNoiseChunks(rnn, noise)
	noiseInRMS := rmsTail(noise, CanonicalRate/4)
	noiseOutRMS := rmsTail(noiseOut, CanonicalRate/4)
	if noiseOutRMS > noiseInRMS*0.35 {
		t.Fatalf("Strong (AI) should heavily suppress steady fan noise, in=%.1f out=%.1f", noiseInRMS, noiseOutRMS)
	}

	speechRNN := NewRNNoiseIsolator()
	_ = processRNNoiseChunks(speechRNN, noise)
	speech := speechLikeStereo(CanonicalRate, 9000)
	mixed := mixStereo(speech, fanNoiseStereo(CanonicalRate, 1800, 23))
	speechOut := processRNNoiseChunks(speechRNN, mixed)
	speechInRMS := rmsTail(speech, CanonicalRate/4)
	speechOutRMS := rmsTail(speechOut, CanonicalRate/4)
	if speechOutRMS < speechInRMS*0.28 {
		t.Fatalf("speech-like signal should remain audible, in=%.1f out=%.1f", speechInRMS, speechOutRMS)
	}
	if speechOutRMS < noiseOutRMS {
		t.Fatalf("speech energy %.1f should stay above residual fan noise %.1f", speechOutRMS, noiseOutRMS)
	}
}

func TestRNNoiseCPUBudget(t *testing.T) {
	rnn := NewRNNoiseIsolator()
	if rnn == nil {
		t.Fatal("RNNoise isolator missing")
	}
	pcm := speechLikeStereo(CanonicalRate, 6000)
	start := time.Now()
	out := processRNNoiseChunks(rnn, pcm)
	elapsed := time.Since(start)
	if len(out) != len(pcm) {
		t.Fatalf("RNNoise must keep chunk length, in=%d out=%d", len(pcm), len(out))
	}
	if elapsed > 250*time.Millisecond {
		t.Fatalf("1s of RNNoise took %s, expected well under realtime", elapsed)
	}
}

func TestStrongIsolationFallsBackToStandard(t *testing.T) {
	iso := NewVoiceIsolator()
	noise := noiseStereo(CanonicalChunkFrames*20, 3000, 5)
	out, used, rnn := ApplyVoiceIsolation(iso, nil, noise, IsolationStandard)
	if used != IsolationStandard {
		t.Fatalf("used=%s", used)
	}
	if rnn != nil {
		t.Fatal("standard mode should not construct RNNoise")
	}
	if len(out) != len(noise) {
		t.Fatalf("standard isolation length %d", len(out))
	}
	strong, usedStrong, rnn2 := ApplyVoiceIsolation(iso, nil, noise, IsolationStrong)
	if RNNoiseAvailable() {
		if usedStrong != IsolationStrong || rnn2 == nil {
			t.Fatalf("strong mode should use RNNoise, used=%s rnn=%v", usedStrong, rnn2 != nil)
		}
	} else if usedStrong != IsolationStandard {
		t.Fatal("missing RNNoise must fall back to standard")
	}
	if len(strong) != len(noise) {
		t.Fatalf("strong isolation length %d", len(strong))
	}
}

func TestDSPOrderHighpassAGCIsolationGateWithRNNoise(t *testing.T) {
	iso := NewVoiceIsolator()
	proc := NewVoiceProcessor()
	noise := fanNoiseStereo(CanonicalChunkFrames*30, 2500, 11)
	speech := speechLikeStereo(CanonicalChunkFrames*30, 7000)
	mixed := mixStereo(speech, noise)
	out, rnn := ProcessMicDSP(iso, nil, proc, mixed, 80, false, true, true, IsolationStrong)
	if peakAbs(out) == 0 {
		t.Fatal("ordered DSP silenced the speech-like mix")
	}
	if RNNoiseAvailable() && rnn == nil {
		t.Fatal("strong isolation should keep an RNNoise instance")
	}
}
