package audio

import "testing"

func TestBalanceSingleSidedStereoCopiesVoiceToBothEars(t *testing.T) {
	mic := make([]int16, 8)
	mic[0], mic[2], mic[4], mic[6] = 4000, 4200, 3800, 4100
	out := BalanceSingleSidedStereo(mic)
	if out[1] != out[0] || out[3] != out[2] {
		t.Fatalf("left-only mic was not balanced: %v", out)
	}
}

func TestVoiceAGCRaisesQuietMicWithoutHardClip(t *testing.T) {
	proc := NewVoiceProcessor()
	quiet := make([]int16, CanonicalChunkFrames*2)
	for i := range quiet {
		quiet[i] = 400
	}
	var processed []int16
	for i := 0; i < 24; i++ {
		processed = proc.ProcessMic(quiet, 80, false, true)
	}
	if peakAbs(processed) <= 400 {
		t.Fatalf("AGC should raise a quiet mic, peak=%d", peakAbs(processed))
	}
	if peakAbs(processed) > 32767 {
		t.Fatal("processed mic clipped past int16")
	}
}

func TestDesktopDucksWhileMicSpeechIsPresent(t *testing.T) {
	proc := NewVoiceProcessor()
	desktop := make([]int16, CanonicalChunkFrames*2)
	mic := make([]int16, len(desktop))
	for i := range desktop {
		desktop[i] = 12000
		mic[i] = 6000
	}
	_ = proc.ProcessMic(mic, 100, false, true)
	var ducked []int16
	for i := 0; i < 12; i++ {
		ducked = proc.DuckDesktop(desktop, true)
	}
	if peakAbs(ducked) >= 12000 {
		t.Fatalf("desktop audio was not ducked: peak=%d", peakAbs(ducked))
	}
	mixed := MixVoiceAndDesktop(ducked, mic)
	if peakAbs(mixed) > 32767 {
		t.Fatal("final mix exceeded int16")
	}
}

func TestAGCDoesNotBoostNearNoiseFloor(t *testing.T) {
	proc := NewVoiceProcessor()
	noise := make([]int16, CanonicalChunkFrames*2)
	for i := range noise {
		noise[i] = 80
	}
	var processed []int16
	for i := 0; i < 20; i++ {
		processed = proc.ProcessMic(noise, 80, false, true)
	}
	if proc.agcGain > 1.6 {
		t.Fatalf("AGC should freeze near the noise floor, gain=%.2f peak=%d", proc.agcGain, peakAbs(processed))
	}
}

func TestDSPOrderHighpassThenAGCThenIsolation(t *testing.T) {
	iso := NewVoiceIsolator()
	proc := NewVoiceProcessor()
	noise := noiseStereo(CanonicalChunkFrames*30, 2500, 11)
	tone := isolateSineStereo(1000, CanonicalChunkFrames*30, 6000)
	mixed := make([]int16, len(tone))
	for i := range mixed {
		sum := int(tone[i]) + int(noise[i])/2
		if sum > 32767 {
			sum = 32767
		}
		if sum < -32768 {
			sum = -32768
		}
		mixed[i] = int16(sum)
	}
	hp := iso.Highpass(mixed)
	agc := proc.ProcessMic(hp, 80, false, true)
	out := iso.ProcessSpectral(agc)
	gated := proc.ApplyGate(out)
	if peakAbs(gated) == 0 {
		t.Fatal("ordered DSP silenced the tone")
	}
	if isolateHPHz != 150 || isolateFloor != 0.02 || isolateOverSub < 2.0 || isolateOverSub > 2.5 {
		t.Fatalf("unexpected isolation params hp=%.1f floor=%.3f over=%.2f", isolateHPHz, isolateFloor, isolateOverSub)
	}
	if voiceMaxAGC < 8 {
		t.Fatalf("AGC max gain should exceed the old 4x cap, got %.1f", voiceMaxAGC)
	}
}

func TestMicGainDbMatchesPercent(t *testing.T) {
	if MicGainDb(100, false) != 0 {
		t.Fatalf("100%% should be 0 dB, got %v", MicGainDb(100, false))
	}
	if MicGainDb(200, true) < 5.9 || MicGainDb(200, true) > 6.1 {
		t.Fatalf("200%% should be about +6 dB, got %v", MicGainDb(200, true))
	}
}
