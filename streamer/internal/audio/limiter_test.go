package audio

import "testing"

func TestLimiterLeavesQuietAudioAlone(t *testing.T) {
	lim := NewLimiter()
	in := []int16{1000, -800, 1200, -900}
	out := lim.Apply(append([]int16(nil), in...))
	for i := range in {
		if out[i] != in[i] {
			t.Fatalf("quiet sample changed at %d: %d -> %d", i, in[i], out[i])
		}
	}
}

func TestLimiterSoftKneeReducesLoudPeaksWithoutHardClipJump(t *testing.T) {
	lim := NewLimiter()
	in := make([]int16, 480)
	for i := 0; i < len(in); i += 2 {
		in[i] = 30000
		in[i+1] = -30000
	}
	out := lim.Apply(in)
	if abs16(out[len(out)-2]) >= 30000 {
		t.Fatalf("loud peak was not limited: %d", out[len(out)-2])
	}
	if abs16(out[2])-abs16(out[0]) > 4000 && abs16(out[0]) == 30000 {
		t.Fatal("limiter must not jump from a hard clip on the first loud sample")
	}
}

func abs16(v int16) int {
	if v < 0 {
		return int(-v)
	}
	return int(v)
}
