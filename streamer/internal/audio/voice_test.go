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

func TestMicGainDbMatchesPercent(t *testing.T) {
	if MicGainDb(100, false) != 0 {
		t.Fatalf("100%% should be 0 dB, got %v", MicGainDb(100, false))
	}
	if MicGainDb(200, true) < 5.9 || MicGainDb(200, true) > 6.1 {
		t.Fatalf("200%% should be about +6 dB, got %v", MicGainDb(200, true))
	}
}
