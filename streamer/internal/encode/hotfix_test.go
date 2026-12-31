package encode

import (
	"sync/atomic"
	"testing"
	"time"
)

type qsvUnexpectedEncoder struct {
	calls atomic.Int64
}

func (q *qsvUnexpectedEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	q.calls.Add(1)
	return Encoded{}, errString("ProcessOutput 0x8000ffff")
}
func (q *qsvUnexpectedEncoder) RequestKeyframe() {}
func (q *qsvUnexpectedEncoder) Codec() string    { return "h264" }
func (q *qsvUnexpectedEncoder) Close()           {}
func (q *qsvUnexpectedEncoder) Path() string     { return "QSV CPU" }

type countingSolidEncoder struct {
	calls atomic.Int64
}

func (c *countingSolidEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	c.calls.Add(1)
	return Encoded{Codec: "h264", Bytes: completeIDRAnnexB(), Width: width, Height: height}, nil
}
func (c *countingSolidEncoder) RequestKeyframe() {}
func (c *countingSolidEncoder) Codec() string    { return "h264" }
func (c *countingSolidEncoder) Close()           {}
func (c *countingSolidEncoder) Path() string     { return "NVENC CPU" }

type bufferingAfterFailEncoder struct {
	failsLeft int
	fails     int
}

func (b *bufferingAfterFailEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	if b.failsLeft > 0 {
		b.failsLeft--
		b.fails++
		return Encoded{}, errString("ProcessOutput 0x8000ffff")
	}
	return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
}
func (b *bufferingAfterFailEncoder) RequestKeyframe() {}
func (b *bufferingAfterFailEncoder) Codec() string    { return "h264" }
func (b *bufferingAfterFailEncoder) Close()           {}

type incompleteKeyframeEncoder struct {
	keys atomic.Int64
}

func (e *incompleteKeyframeEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	return Encoded{Codec: "h264", Bytes: []byte{0, 0, 0, 1, 0x65, 0x88}, Width: width, Height: height}, nil
}
func (e *incompleteKeyframeEncoder) RequestKeyframe() { e.keys.Add(1) }
func (e *incompleteKeyframeEncoder) Codec() string    { return "h264" }
func (e *incompleteKeyframeEncoder) Close()           {}

type silentEncoder struct{}

func (silentEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
}
func (silentEncoder) RequestKeyframe() {}
func (silentEncoder) Codec() string    { return "h264" }
func (silentEncoder) Close()           {}

func TestQSVProcessOutputUnexpectedFallsBackWithoutStallingTheOtherMonitor(t *testing.T) {
	qsv := &qsvUnexpectedEncoder{}
	nvenc := &countingSolidEncoder{}
	intel := &fallbackEncoder{hardware: qsv, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	nvidia := &fallbackEncoder{hardware: nvenc, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	bgra := make([]byte, 8*8*4)
	deadline := time.Now().Add(time.Second)
	var intelOut Encoded
	for time.Now().Before(deadline) {
		var err error
		intelOut, err = intel.Encode(8, 8, bgra, 6)
		if err != nil {
			t.Fatal(err)
		}
		nvOut, err := nvidia.Encode(8, 8, bgra, 6)
		if err != nil {
			t.Fatal(err)
		}
		if nvOut.Buffering || len(nvOut.Bytes) == 0 {
			t.Fatalf("NVIDIA monitor stalled while QSV failed: %+v", nvOut)
		}
		if intel.usingSoftware && len(intelOut.Bytes) > 0 && !intelOut.Buffering {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !intel.usingSoftware {
		t.Fatalf("QSV ProcessOutput E_UNEXPECTED must fall back within about 1s, software=%v fails=%d", intel.usingSoftware, intel.fails)
	}
	if nvenc.calls.Load() < 2 {
		t.Fatal("the healthy monitor must keep encoding")
	}
}

func TestGPUConvert601BufferingDoesNotResetConsecutiveFailures(t *testing.T) {
	hw := &bufferingAfterFailEncoder{failsLeft: 1}
	enc := &fallbackEncoder{hardware: hw, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	bgra := make([]byte, 8*8*4)
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	if enc.fails != 1 {
		t.Fatalf("first ProcessOutput failure must count, fails=%d", enc.fails)
	}
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if enc.fails == 0 {
		t.Fatal("601/buffering must not reset the consecutive-failure count")
	}
	if enc.fails < 1 {
		t.Fatalf("buffering cleared the failure count: %+v fails=%d", out, enc.fails)
	}
	if enc.usingSoftware {
		t.Fatal("one failure plus buffering must not cascade to software")
	}
}

func TestKeyframeWithoutSPSPPSIsRetried(t *testing.T) {
	hw := &incompleteKeyframeEncoder{}
	enc := &fallbackEncoder{hardware: hw, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	enc.RequestKeyframe()
	bgra := make([]byte, 8*8*4)
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if !out.Buffering || packetHasCompleteIDR(out.Bytes) {
		t.Fatalf("incomplete keyframe must be retried, got %+v", out)
	}
	if hw.keys.Load() < 2 {
		t.Fatalf("missing SPS/PPS must re-request a keyframe, requests=%d", hw.keys.Load())
	}
	if !enc.needKeyframe {
		t.Fatal("keyframe request must stay pending until a real IDR+SPS+PPS packet is produced")
	}
}

func TestEncodeWatchdogStepsDownWhenCaptureAdvancesWithoutOutput(t *testing.T) {
	enc := &fallbackEncoder{hardware: silentEncoder{}, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	bgra := make([]byte, 8*8*4)
	enc.NoteCapture()
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	enc.clock = func() time.Time { return now }
	enc.watchStarted = now.Add(-1600 * time.Millisecond)
	enc.graceUntil = now.Add(-time.Millisecond)
	enc.NoteCapture()
	if !enc.Watchdog() {
		t.Fatal("watchdog must fire when submitted frames advance without encoded output after grace")
	}
	if enc.usingSoftware {
		t.Fatal("the first watchdog must reset the same level, not step down")
	}
	now = now.Add(1600 * time.Millisecond)
	enc.graceUntil = now.Add(-time.Millisecond)
	enc.NoteCapture()
	if !enc.Watchdog() {
		t.Fatal("a silent level after reset must be allowed to step down")
	}
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if !enc.usingSoftware || out.JPEG || len(out.Bytes) == 0 {
		t.Fatalf("watchdog must step down the ladder and produce output, software=%v out=%+v", enc.usingSoftware, out)
	}
}

func TestTilePathLabels(t *testing.T) {
	if got := TilePathLabel("QSV CPU", "GPU"); got != "QSV · readback" {
		t.Fatalf("got %q", got)
	}
	if got := TilePathLabel("NVENC CPU", ConvertGPUZeroCopy); got != "NVENC · GPU zero-copy" {
		t.Fatalf("got %q", got)
	}
	if got := TilePathLabel("SW", "CPU"); got != "SW" {
		t.Fatalf("got %q", got)
	}
}
