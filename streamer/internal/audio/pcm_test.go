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

func stereoPacket(frames int, start int16) []byte {
	raw := make([]byte, frames*4)
	for i := 0; i < frames; i++ {
		sample := start + int16(i)
		binary.LittleEndian.PutUint16(raw[i*4:], uint16(sample))
		binary.LittleEndian.PutUint16(raw[i*4+2:], uint16(sample+1))
	}
	return raw
}

func TestTakeFramesConcealsUnderrunInsteadOfHardZero(t *testing.T) {
	var fifo SampleFIFO
	fifo.EnableConceal(true)
	fifo.Push([]int16{1000, -1000})
	out := fifo.TakeFrames(2)
	if fifo.Underruns != 1 {
		t.Fatalf("underruns=%d", fifo.Underruns)
	}
	if fifo.Concealed != 1 {
		t.Fatalf("concealed=%d", fifo.Concealed)
	}
	if out[2] == 0 && out[3] == 0 {
		t.Fatal("concealed underrun must fade the last sample, not hard-zero")
	}
	if out[2] >= 1000 || out[2] <= 0 {
		t.Fatalf("fade expected, got %d", out[2])
	}
}

func TestDrainTenMsPacketsIntoTwentyMsFrames(t *testing.T) {
	format := Format{SampleRate: 48000, Channels: 2, Bits: 16}
	first := stereoPacket(480, 1000)
	second := stereoPacket(480, 1480)
	drained := DrainCapturePackets([]CapturePacket{
		{Data: first, Frames: 480},
		{Data: second, Frames: 480},
	}, format)
	if len(drained) != CanonicalChunkFrames*CanonicalChannels {
		t.Fatalf("drained samples=%d", len(drained))
	}
	var fifo SampleFIFO
	fifo.Push(drained)
	chunk := fifo.TakeFrames(CanonicalChunkFrames)
	if fifo.Len() != 0 {
		t.Fatalf("fifo leftover=%d", fifo.Len())
	}
	if chunk[0] != 1000 || chunk[1] != 1001 {
		t.Fatalf("first frame lost: %d %d", chunk[0], chunk[1])
	}
	if chunk[479*2] != 1479 || chunk[480*2] != 1480 {
		t.Fatalf("packet boundary dropped: %d %d", chunk[479*2], chunk[480*2])
	}
	last := CanonicalChunkFrames - 1
	if chunk[last*2] != 1959 || chunk[last*2+1] != 1960 {
		t.Fatalf("last frame lost: %d %d", chunk[last*2], chunk[last*2+1])
	}
}

func TestParseExtensibleFloatAtOffset24(t *testing.T) {
	raw := make([]byte, 40)
	raw[0], raw[1] = 0xFE, 0xFF // WAVE_FORMAT_EXTENSIBLE
	raw[2], raw[3] = 8, 0       // 8 channels
	binary.LittleEndian.PutUint32(raw[4:8], 96000)
	raw[14], raw[15] = 32, 0
	raw[16], raw[17] = 22, 0
	binary.LittleEndian.PutUint32(raw[24:28], 3) // KSDATAFORMAT_SUBTYPE_IEEE_FLOAT
	got := ParseWaveFormat(raw)
	if !got.Float || got.SampleRate != 96000 || got.Channels != 8 || got.Bits != 32 {
		t.Fatalf("extensible float parse: %+v", got)
	}
}

func TestMasterMuteLeavesMicAudible(t *testing.T) {
	desktop := []int16{4000, 4000}
	mic := []int16{2500, 2500}
	mixed := MixDesktopAndMic(desktop, mic, 100, true, 100)
	if mixed[0] < 2000 || mixed[1] < 2000 {
		t.Fatalf("muted desktop silenced the mic: %v", mixed)
	}
	quiet := MixDesktopAndMic(desktop, mic, 0, false, 100)
	if quiet[0] < 2000 {
		t.Fatalf("zero desktop volume silenced the mic: %v", quiet)
	}
}

func TestMixCanonicalSoftClipsAndDeviceSwitchKeepsOldOnFailure(t *testing.T) {
	mixed := MixCanonical([]int16{20000, -20000}, []int16{20000, -20000})
	if mixed[0] <= 20000 || mixed[0] > 32767 {
		t.Fatalf("expected soft-clipped sum, got %d", mixed[0])
	}
	active, err := ApplyDeviceSwitch("auto", "sonar-media", func(string) error {
		return errString("device busy")
	})
	if err == nil || active != "auto" {
		t.Fatalf("failed switch marked device active: active=%s err=%v", active, err)
	}
	active, err = ApplyDeviceSwitch("auto", "sonar-media", func(string) error { return nil })
	if err != nil || active != "sonar-media" {
		t.Fatalf("successful switch: active=%s err=%v", active, err)
	}
}

type errString string

func (e errString) Error() string { return string(e) }

func TestMicBoostSoftClipKnee(t *testing.T) {
	if MicGain(250, false) != 1 {
		t.Fatalf("boost off must clamp to 100%%, got %v", MicGain(250, false))
	}
	if MicGain(250, true) != 2.5 {
		t.Fatalf("boost gain=%v", MicGain(250, true))
	}
	boosted := ApplyMicGain([]int16{20000, -20000}, 300, true)
	if boosted[0] <= 20000 || boosted[0] > 32767 {
		t.Fatalf("300%% boost should raise then soft-limit: %d", boosted[0])
	}
	if boosted[0] == 32767 && boosted[1] == -32768 {
		t.Fatal("tanh knee should avoid hard digital clipping at 300%")
	}
	mixed := MixStereo([]int16{1000, 1000}, []int16{20000, -20000}, MicGain(300, true))
	if mixed[0] > 32767 || mixed[0] < 20000 {
		t.Fatalf("boosted mix=%d", mixed[0])
	}
}

func TestDesktopDriftCorrectionKeepsOverflowNearZero(t *testing.T) {
	var fifo SampleFIFO
	target := CanonicalChunkFrames * CanonicalChannels * 4
	overflows := 0
	for tick := 0; tick < 400; tick++ {
		chunk := make([]int16, CanonicalChunkFrames*CanonicalChannels+4)
		fifo.Push(chunk)
		fifo.CorrectDesktopDrift(target)
		if fifo.Len() > SampleFIFOMaxSamples {
			overflows++
		}
		_ = fifo.TakeFrames(CanonicalChunkFrames)
	}
	if fifo.Overflows != 0 || overflows != 0 {
		t.Fatalf("drift correction let overflow grow: overflows=%d len=%d", fifo.Overflows, fifo.Len())
	}
	if fifo.Len() > target*2 {
		t.Fatalf("fifo stayed too full: %d", fifo.Len())
	}

	var slow SampleFIFO
	for tick := 0; tick < 80; tick++ {
		slow.Push(make([]int16, CanonicalChunkFrames*CanonicalChannels-4))
		slow.CorrectDesktopDrift(target)
		_ = slow.TakeFrames(CanonicalChunkFrames)
	}
	if slow.Len() == 0 {
		t.Fatal("slow clock insert left the fifo empty")
	}
}

func TestSampleFIFODropsOldestPastCap(t *testing.T) {
	var fifo SampleFIFO
	first := make([]int16, SampleFIFOMaxSamples)
	for i := range first {
		first[i] = 1
	}
	fifo.Push(first)
	if fifo.Len() != SampleFIFOMaxSamples {
		t.Fatalf("fifo len=%d want %d", fifo.Len(), SampleFIFOMaxSamples)
	}
	extra := []int16{9, 9, 9, 9}
	fifo.Push(extra)
	if fifo.Len() != SampleFIFOMaxSamples {
		t.Fatalf("capped fifo grew to %d", fifo.Len())
	}
	got := fifo.TakeFrames(SampleFIFOMaxSamples / CanonicalChannels)
	if len(got) != SampleFIFOMaxSamples {
		t.Fatalf("take len=%d", len(got))
	}
	if got[0] != 1 {
		t.Fatalf("expected remaining oldest sample 1, got %d", got[0])
	}
	tail := got[len(got)-4:]
	if tail[0] != 9 || tail[1] != 9 || tail[2] != 9 || tail[3] != 9 {
		t.Fatalf("newest samples were dropped: %v", tail)
	}
	stale := make([]int16, SampleFIFOMaxSamples*3)
	for i := range stale {
		stale[i] = int16(i + 1)
	}
	fifo.Push(stale)
	if fifo.Len() > SampleFIFOMaxSamples {
		t.Fatalf("fifo stayed unbounded: %d", fifo.Len())
	}
	kept := fifo.TakeFrames(2)
	want := stale[len(stale)-SampleFIFOMaxSamples]
	if kept[0] != want {
		t.Fatalf("oldest kept=%d want %d", kept[0], want)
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
