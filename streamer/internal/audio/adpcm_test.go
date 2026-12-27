package audio

import (
	"math"
	"testing"
)

func sineStereo(frames int) []int16 {
	out := make([]int16, frames*2)
	for i := 0; i < frames; i++ {
		sample := int16(math.Sin(2*math.Pi*float64(i)/48) * 12000)
		out[i*2] = sample
		out[i*2+1] = sample / 2
	}
	return out
}

func TestADPCMStereoRoundTripAndCompression(t *testing.T) {
	pcm := sineStereo(960)
	framed := FrameADPCM(48000, 2, pcm)
	pcmBytes := 5 + len(pcm)*2
	if len(framed)*3 > pcmBytes {
		t.Fatalf("ADPCM packet %d is not ~4x smaller than PCM %d", len(framed), pcmBytes)
	}
	rate, channels, decoded, ok := DecodeADPCM(framed)
	if !ok || rate != 48000 || channels != 2 || len(decoded) != len(pcm) {
		t.Fatalf("decode failed rate=%d ch=%d n=%d ok=%v", rate, channels, len(decoded), ok)
	}
	var errSq, sigSq float64
	maxErr := 0
	for i := range pcm {
		diff := int(decoded[i]) - int(pcm[i])
		if diff < 0 {
			diff = -diff
		}
		if diff > maxErr {
			maxErr = diff
		}
		errSq += float64(diff * diff)
		sigSq += float64(int(pcm[i]) * int(pcm[i]))
	}
	snr := 10 * math.Log10(sigSq/(errSq+1))
	if snr < 20 {
		t.Fatalf("stereo SNR %.1f dB too low, maxErr=%d", snr, maxErr)
	}
}

func TestADPCMMonoRoundTrip(t *testing.T) {
	pcm := make([]int16, 960)
	for i := range pcm {
		pcm[i] = int16(math.Sin(2*math.Pi*float64(i)/32) * 8000)
	}
	framed := FrameADPCM(48000, 1, pcm)
	rate, channels, decoded, ok := DecodeADPCM(framed)
	if !ok || rate != 48000 || channels != 1 || len(decoded) != len(pcm) {
		t.Fatalf("mono decode failed")
	}
	if decoded[0] != pcm[0] {
		t.Fatalf("mono predictor sample lost: %d vs %d", decoded[0], pcm[0])
	}
}

func TestADPCMLowDataPacketIsAboutFourTimesSmaller(t *testing.T) {
	pcm := sineStereo(480)
	framedPCM := FramePCM16(24000, 2, pcm)
	framedADPCM := FrameADPCM(24000, 2, pcm)
	if len(framedPCM) != 1925 {
		t.Fatalf("pcm bytes=%d", len(framedPCM))
	}
	if len(framedADPCM) < 480 || len(framedADPCM) > 500 {
		t.Fatalf("adpcm bytes=%d, want ~490", len(framedADPCM))
	}
}

func TestADPCMPacketsAreSelfContained(t *testing.T) {
	first := FrameADPCM(48000, 2, sineStereo(960))
	secondPCM := sineStereo(960)
	for i := range secondPCM {
		secondPCM[i] = -secondPCM[i]
	}
	second := FrameADPCM(48000, 2, secondPCM)
	_, _, decoded, ok := DecodeADPCM(second)
	if !ok {
		t.Fatal("second packet failed")
	}
	if decoded[0] != secondPCM[0] {
		t.Fatalf("dropped previous packet corrupted predictor: %d vs %d", decoded[0], secondPCM[0])
	}
	_ = first
}
