package audio

import (
	"math"
	"testing"
	"time"
)

func isolateSineStereo(freq float64, frames int, amp float64) []int16 {
	out := make([]int16, frames*2)
	for i := 0; i < frames; i++ {
		s := int16(amp * math.Sin(2*math.Pi*freq*float64(i)/CanonicalRate))
		out[i*2] = s
		out[i*2+1] = s
	}
	return out
}

func noiseStereo(frames int, amp float64, seed uint32) []int16 {
	out := make([]int16, frames*2)
	x := seed
	for i := 0; i < frames; i++ {
		x = x*1664525 + 1013904223
		n := (float64(int32(x>>8)%20001) - 10000) / 10000
		s := int16(amp * n)
		out[i*2] = s
		out[i*2+1] = s
	}
	return out
}

func rmsTail(samples []int16, skipFrames int) float64 {
	if skipFrames*2 >= len(samples) {
		skipFrames = 0
	}
	return rmsStereo(samples[skipFrames*2:])
}

func processChunks(iso *VoiceIsolator, pcm []int16) []int16 {
	out := make([]int16, 0, len(pcm))
	chunk := CanonicalChunkFrames * CanonicalChannels
	for i := 0; i < len(pcm); i += chunk {
		end := i + chunk
		if end > len(pcm) {
			end = len(pcm)
		}
		out = append(out, iso.Process(pcm[i:end])...)
	}
	return out
}

func TestVoiceIsolationHighpassAttenuatesFanRumble(t *testing.T) {
	iso := NewVoiceIsolator()
	rumble := isolateSineStereo(50, CanonicalRate, 8000)
	out := processChunks(iso, rumble)
	inRMS := rmsTail(rumble, CanonicalRate/5)
	outRMS := rmsTail(out, CanonicalRate/5)
	if outRMS > inRMS*0.45 {
		t.Fatalf("100 Hz high-pass should cut 50 Hz rumble, in=%.1f out=%.1f", inRMS, outRMS)
	}
}

func TestVoiceIsolationSuppressesSteadyNoiseAndKeepsVoiceBand(t *testing.T) {
	iso := NewVoiceIsolator()
	noise := noiseStereo(CanonicalRate, 3500, 7)
	_ = processChunks(iso, noise)
	noiseOut := processChunks(iso, noise)
	noiseInRMS := rmsTail(noise, CanonicalRate/4)
	noiseOutRMS := rmsTail(noiseOut, CanonicalRate/4)
	if noiseOutRMS > noiseInRMS*0.7 {
		t.Fatalf("spectral suppressor should attenuate steady noise, in=%.1f out=%.1f", noiseInRMS, noiseOutRMS)
	}

	voiceIso := NewVoiceIsolator()
	_ = processChunks(voiceIso, noise)
	voice := isolateSineStereo(1000, CanonicalRate, 7000)
	mixed := make([]int16, len(voice))
	for i := range mixed {
		sum := int(voice[i]) + int(noise[i])/3
		if sum > 32767 {
			sum = 32767
		}
		if sum < -32768 {
			sum = -32768
		}
		mixed[i] = int16(sum)
	}
	voiceOut := processChunks(voiceIso, mixed)
	voiceInRMS := rmsTail(voice, CanonicalRate/4)
	voiceOutRMS := rmsTail(voiceOut, CanonicalRate/4)
	if voiceOutRMS < voiceInRMS*0.35 {
		t.Fatalf("voice-band tone should remain audible, in=%.4f out=%.4f", voiceInRMS, voiceOutRMS)
	}
	if voiceOutRMS < noiseOutRMS {
		t.Fatalf("voice energy %.4f should stay above residual noise %.4f", voiceOutRMS, noiseOutRMS)
	}
}

func TestVoiceIsolationLatencyAndCPUStayLow(t *testing.T) {
	iso := NewVoiceIsolator()
	pcm := isolateSineStereo(440, CanonicalRate, 4000)
	start := time.Now()
	out := processChunks(iso, pcm)
	elapsed := time.Since(start)
	if len(out) != len(pcm) {
		t.Fatalf("isolator must keep chunk length, in=%d out=%d", len(pcm), len(out))
	}
	if elapsed > 80*time.Millisecond {
		t.Fatalf("1s of isolation took %s, expected well under realtime", elapsed)
	}
}

func TestVoiceIsolationWorksAlongsideAGC(t *testing.T) {
	iso := NewVoiceIsolator()
	proc := NewVoiceProcessor()
	pcm := isolateSineStereo(800, CanonicalChunkFrames*20, 2500)
	isolated := processChunks(iso, pcm)
	processed := proc.ProcessMic(isolated[len(isolated)-CanonicalChunkFrames*2:], 80, false, true)
	if peakAbs(processed) == 0 {
		t.Fatal("AGC after isolation produced silence")
	}
}
