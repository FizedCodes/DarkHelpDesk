package encode

import (
	"sync/atomic"
	"testing"
	"time"
)

type lagEncoder struct {
	n int
}

func (e *lagEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	e.n++
	if e.n <= 6 {
		return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
	}
	return Encoded{Codec: "h264", Bytes: completeIDRAnnexB(), Width: width, Height: height}, nil
}
func (e *lagEncoder) RequestKeyframe() {}
func (e *lagEncoder) Codec() string    { return "h264" }
func (e *lagEncoder) Close()           {}

type outOfBandIDREncoder struct {
	resets atomic.Int64
}

func (e *outOfBandIDREncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	idr := []byte{0, 0, 0, 1, 0x65, 0x88}
	return Encoded{Codec: "h264", Bytes: FrameH264(false, 0, idr), Width: width, Height: height}, nil
}
func (e *outOfBandIDREncoder) ParameterSets() ([]byte, []byte) {
	return []byte{0x67, 0x42, 0x00, 0x1e}, []byte{0x68, 0xce, 0x3c, 0x80}
}
func (e *outOfBandIDREncoder) RequestKeyframe() {}
func (e *outOfBandIDREncoder) Codec() string    { return "h264" }
func (e *outOfBandIDREncoder) Close()           {}
func (e *outOfBandIDREncoder) ResetEncoder()    { e.resets.Add(1) }

type labeledHW struct {
	path string
}

func (e labeledHW) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	return Encoded{Codec: "h264", Bytes: completeIDRAnnexB(), Width: width, Height: height}, nil
}
func (labeledHW) RequestKeyframe() {}
func (labeledHW) Codec() string    { return "h264" }
func (labeledHW) Close()           {}
func (e labeledHW) Path() string   { return e.path }
func (labeledHW) ConvertPath() string {
	return ConvertGPUZeroCopy
}

func TestConstantPipelineLatencyDoesNotTripWatchdog(t *testing.T) {
	enc := &fallbackEncoder{hardware: &lagEncoder{}, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	now := time.Now()
	enc.clock = func() time.Time { return now }
	bgra := make([]byte, 8*8*4)
	for i := 0; i < 160; i++ {
		enc.NoteCapture()
		if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
			t.Fatal(err)
		}
		now = now.Add(16 * time.Millisecond)
		if enc.Watchdog() {
			t.Fatalf("a constant pipeline gap must not trip the watchdog at frame %d submitted=%d encoded=%d", i, enc.submittedCount, enc.encodedCount)
		}
	}
	if enc.submittedCount < enc.encodedCount+6 {
		t.Fatalf("expected a steady latency gap, submitted=%d encoded=%d", enc.submittedCount, enc.encodedCount)
	}
	healthy := &fallbackEncoder{hardware: solidEncoder{}, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	out, err := healthy.Encode(8, 8, bgra, 6)
	if err != nil || len(out.Bytes) == 0 {
		t.Fatalf("the other monitor must keep encoding: %+v %v", out, err)
	}
}

func TestOutOfBandSPSPPSArePrependedWithoutReset(t *testing.T) {
	hw := &outOfBandIDREncoder{}
	enc := &fallbackEncoder{hardware: hw, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	enc.RequestKeyframe()
	bgra := make([]byte, 8*8*4)
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if !packetHasCompleteIDR(out.Bytes) {
		t.Fatalf("out-of-band SPS/PPS must be prepended to the IDR, got %x", out.Bytes)
	}
	if hw.resets.Load() != 0 {
		t.Fatalf("repairing SPS/PPS must not reset the encoder, resets=%d", hw.resets.Load())
	}
	healthy := &fallbackEncoder{hardware: solidEncoder{}, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	nv, err := healthy.Encode(8, 8, bgra, 6)
	if err != nil || len(nv.Bytes) == 0 {
		t.Fatalf("the other monitor must keep encoding: %+v %v", nv, err)
	}
}

func TestHardwareBlacklistSkipsStepUp(t *testing.T) {
	hw := &alwaysFailEncoder{}
	enc := &fallbackEncoder{hardware: hw, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	now := time.Now()
	enc.clock = func() time.Time { return now }
	bgra := make([]byte, 8*8*4)
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	if !enc.usingSoftware {
		t.Fatal("ProcessOutput failure must fall back on the same frame")
	}
	now = now.Add(30 * time.Second)
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	if !enc.usingSoftware || !enc.matchedBanned {
		t.Fatalf("two hardware failures must blacklist the MFT and fall back, software=%v banned=%v fails=%d", enc.usingSoftware, enc.matchedBanned, enc.matchedHWFails)
	}
	now = now.Add(30 * time.Second)
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	if !enc.usingSoftware {
		t.Fatal("step-up must skip a blacklisted hardware MFT")
	}
	healthy := &fallbackEncoder{hardware: solidEncoder{}, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	nv, err := healthy.Encode(8, 8, bgra, 6)
	if err != nil || len(nv.Bytes) == 0 {
		t.Fatalf("the other monitor must keep encoding: %+v %v", nv, err)
	}
}

func TestTileLabelUpdatesAfterFallback(t *testing.T) {
	enc := &fallbackEncoder{hardware: labeledHW{path: "NVENC CPU"}, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	enc.zeroCopyOn = true
	enc.gpuConvertOn = true
	if got := enc.TilePath(); got != "NVENC · GPU zero-copy" {
		t.Fatalf("starting label=%q", got)
	}
	enc.zeroCopyFailed = true
	if got := enc.TilePath(); got == "NVENC · GPU zero-copy" {
		t.Fatalf("label stayed on zero-copy after fallback: %q", got)
	}
	enc.gpuConvertOff = true
	if got := enc.TilePath(); got != "NVENC · CPU" {
		t.Fatalf("CPU-convert fallback label=%q", got)
	}
}

func TestMainFrameXSingle601StillSameLevelResetOnly(t *testing.T) {
	TestOne601ResetsSameLevelWithoutStepDown(t)
}
