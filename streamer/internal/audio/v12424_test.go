package audio

import "testing"

func TestTrackClockContinuityIsPerTrack(t *testing.T) {
	desktop := &TrackClock{}
	mic := &TrackClock{}
	frame := CanonicalRate / 50
	for i := 0; i < 5; i++ {
		got := desktop.Advance(frame)
		want := uint64(i * frame)
		if got != want {
			t.Fatalf("desktop frame %d timestamp=%d want %d", i, got, want)
		}
	}
	if mic.Samples() != 0 || mic.Frames() != 0 {
		t.Fatalf("mic clock moved with desktop: samples=%d frames=%d", mic.Samples(), mic.Frames())
	}
	for i := 0; i < 3; i++ {
		got := mic.Advance(frame)
		want := uint64(i * frame)
		if got != want {
			t.Fatalf("mic frame %d timestamp=%d want %d", i, got, want)
		}
	}
	if desktop.Samples() != uint64(5*frame) || desktop.Frames() != 5 {
		t.Fatalf("desktop clock=%d/%d", desktop.Samples(), desktop.Frames())
	}
	if mic.Samples() != uint64(3*frame) || mic.Frames() != 3 {
		t.Fatalf("mic clock=%d/%d", mic.Samples(), mic.Frames())
	}
}

func TestDefaultAGCMatchesV12422(t *testing.T) {
	chunk := make([]int16, CanonicalRate/50*CanonicalChannels)
	for i := range chunk {
		chunk[i] = int16((i%97 - 48) * 40)
	}
	quiet := make([]int16, len(chunk))
	for i := range quiet {
		quiet[i] = int16((i % 11) - 5)
	}
	proc := NewVoiceProcessor()
	ref := NewVoiceProcessor()
	if proc.noiseAware {
		t.Fatal("noise-aware AGC must be off by default")
	}
	for _, input := range [][]int16{chunk, quiet, chunk, quiet} {
		got := proc.ProcessMic(input, 84, false, true)
		want := v12422AGC(ref, input, 84)
		if len(got) != len(want) {
			t.Fatalf("len %d want %d", len(got), len(want))
		}
		for i := range got {
			if got[i] != want[i] {
				t.Fatalf("sample %d got %d want %d", i, got[i], want[i])
			}
		}
	}
}

func v12422AGC(p *VoiceProcessor, samples []int16, volume int) []int16 {
	balanced := BalanceSingleSidedStereo(samples)
	gain := float64(MicGain(volume, volume > 100))
	level := rmsStereo(balanced)
	if p.noiseRMS == 0 {
		p.noiseRMS = level
	} else if level < p.noiseRMS {
		p.noiseRMS = 0.8*p.noiseRMS + 0.2*level
	} else {
		p.noiseRMS = 0.98*p.noiseRMS + 0.02*level
	}
	nearNoise := level < 0.01 && level <= maxFloat(voiceNoiseFloor*0.6, p.noiseRMS*1.35)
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
	out := make([]int16, len(balanced))
	for i, sample := range balanced {
		x := float64(sample) / 32768 * p.agcGain * gain
		ax := x
		if ax < 0 {
			ax = -ax
		}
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

func maxFloat(a, b float64) float64 {
	if a > b {
		return a
	}
	return b
}
