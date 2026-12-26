package audio

import (
	"encoding/binary"
	"math"
	"testing"
)

func TestFloat32MonoResamplesToCanonicalStereo(t *testing.T) {
	format := Format{SampleRate: 16000, Channels: 1, Bits: 32, Float: true}
	raw := make([]byte, 160*4)
	for i := 0; i < 160; i++ {
		binary.LittleEndian.PutUint32(raw[i*4:], math.Float32bits(0.5))
	}
	out := DecodeToCanonical(raw, format)
	if len(out) < 2 {
		t.Fatal("expected canonical stereo samples")
	}
	if len(out)%2 != 0 {
		t.Fatalf("stereo length %d", len(out))
	}
	// 160 frames at 16 kHz is 10 ms, about 480 frames at 48 kHz.
	frames := len(out) / 2
	if frames < 470 || frames > 490 {
		t.Fatalf("resampled frames=%d", frames)
	}
	if out[0] < 15000 || out[1] != out[0] {
		t.Fatalf("mono float was not upmixed: %d %d", out[0], out[1])
	}
}

func TestInt16StereoAndSoftMix(t *testing.T) {
	format := Format{SampleRate: 48000, Channels: 2, Bits: 16}
	raw := make([]byte, 8)
	binary.LittleEndian.PutUint16(raw[0:], uint16(1000))
	binary.LittleEndian.PutUint16(raw[2:], uint16(2000))
	binary.LittleEndian.PutUint16(raw[4:], uint16(3000))
	binary.LittleEndian.PutUint16(raw[6:], uint16(4000))
	out := DecodeToCanonical(raw, format)
	if len(out) != 4 || out[0] != 1000 || out[3] != 4000 {
		t.Fatalf("stereo decode: %v", out)
	}
	mixed := MixStereo([]int16{30000, 30000}, []int16{30000, 30000}, 1)
	if mixed[0] <= 30000 || mixed[0] > 32767 {
		t.Fatalf("soft clip failed: %d", mixed[0])
	}
	framed := FramePCM16(48000, 2, out)
	if len(framed) != 5+len(out)*2 || framed[4] != 2 {
		t.Fatalf("framed pcm header %v", framed[:5])
	}
}

func TestDownsampleStereoLowData(t *testing.T) {
	in := []int16{1, 2, 3, 4, 5, 6, 7, 8}
	out := DownsampleStereo(in)
	if len(out) != 4 || out[0] != 1 || out[1] != 2 || out[2] != 5 || out[3] != 6 {
		t.Fatalf("downsample=%v", out)
	}
}

func TestSilentWasapiBufferIsZeros(t *testing.T) {
	dirty := []byte{1, 2, 3, 4, 5, 6, 7, 8}
	got := CaptureBytes(dirty, 2, Format{SampleRate: 48000, Channels: 2, Bits: 16}, 0x2)
	if len(got) != 8 {
		t.Fatalf("silent len=%d", len(got))
	}
	for _, b := range got {
		if b != 0 {
			t.Fatalf("silent buffer was not zero: %v", got)
		}
	}
}
