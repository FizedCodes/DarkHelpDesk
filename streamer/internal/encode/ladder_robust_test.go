package encode

import (
	"sync/atomic"
	"testing"
	"time"
)

type once601Encoder struct {
	left atomic.Int64
}

func (e *once601Encoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	if e.left.Add(-1) >= 0 {
		return Encoded{}, errString("timed out waiting for MFT event 601")
	}
	return Encoded{Codec: "h264", Bytes: completeIDRAnnexB(), Width: width, Height: height}, nil
}
func (e *once601Encoder) RequestKeyframe() {}
func (e *once601Encoder) Codec() string    { return "h264" }
func (e *once601Encoder) Close()           {}
func (e *once601Encoder) ResetEncoder()    {}

type alwaysFailEncoder struct {
	resets atomic.Int64
}

func (e *alwaysFailEncoder) Encode(int, int, []byte, int) (Encoded, error) {
	return Encoded{}, errString("ProcessOutput 0x80004005")
}
func (e *alwaysFailEncoder) RequestKeyframe() {}
func (e *alwaysFailEncoder) Codec() string    { return "h264" }
func (e *alwaysFailEncoder) Close()           {}
func (e *alwaysFailEncoder) ResetEncoder()    { e.resets.Add(1) }

type latencyEncoder struct {
	left int
}

func (e *latencyEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	if e.left > 0 {
		e.left--
		return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
	}
	return Encoded{Codec: "h264", Bytes: completeIDRAnnexB(), Width: width, Height: height}, nil
}
func (e *latencyEncoder) RequestKeyframe() {}
func (e *latencyEncoder) Codec() string    { return "h264" }
func (e *latencyEncoder) Close()           {}

type silentThenJPEG struct{}

func TestOne601ResetsSameLevelWithoutStepDown(t *testing.T) {
	hw := &once601Encoder{}
	hw.left.Store(1)
	other := &countingSolidEncoder{}
	enc := &fallbackEncoder{hardware: hw, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	healthy := &fallbackEncoder{hardware: other, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	bgra := make([]byte, 8*8*4)
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if enc.usingSoftware || enc.zeroCopyFailed || enc.gpuConvertOff {
		t.Fatalf("one 601 must stay on the same level: software=%v", enc.usingSoftware)
	}
	if !enc.resetAtLevel {
		t.Fatal("one 601 must reset the encoder at the same level")
	}
	if out.Buffering && len(out.Bytes) != 0 {
		t.Fatalf("unexpected output %+v", out)
	}
	out, err = enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Bytes) == 0 || enc.usingSoftware {
		t.Fatalf("same-level reset must recover without stepping down: %+v software=%v", out, enc.usingSoftware)
	}
	nv, err := healthy.Encode(8, 8, bgra, 6)
	if err != nil || len(nv.Bytes) == 0 {
		t.Fatalf("the other monitor must keep encoding: %+v %v", nv, err)
	}
}

func TestRepeatedFailuresStepOncePerTwoSeconds(t *testing.T) {
	hw := &alwaysFailEncoder{}
	enc := &fallbackEncoder{hardware: hw, softwareH264: &alwaysFailEncoder{}, software: jpegEncoder{}}
	enc.zeroCopyOn = true
	enc.gpuConvertOn = true
	now := time.Now()
	enc.clock = func() time.Time { return now }
	bgra := make([]byte, 8*8*4)
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	if enc.zeroCopyFailed {
		t.Fatal("the first failure must reset the same level")
	}
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	if !enc.zeroCopyFailed || enc.gpuConvertOff || enc.usingSoftware {
		t.Fatalf("repeated failure must take exactly one step, zero=%v gpu=%v sw=%v", enc.zeroCopyFailed, enc.gpuConvertOff, enc.usingSoftware)
	}
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	if enc.gpuConvertOff || enc.usingSoftware {
		t.Fatal("a second step inside 2s is not allowed")
	}
	now = now.Add(2 * time.Second)
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	if !enc.gpuConvertOff {
		t.Fatal("after 2s the next failure event may take one more step")
	}
	healthy := &fallbackEncoder{hardware: solidEncoder{}, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	nv, err := healthy.Encode(8, 8, bgra, 6)
	if err != nil || len(nv.Bytes) == 0 {
		t.Fatalf("the other monitor must keep encoding: %+v %v", nv, err)
	}
}

func TestSoftwareWarmupLatencyDoesNotTripWatchdog(t *testing.T) {
	sw := &latencyEncoder{left: 5}
	enc := &fallbackEncoder{hardware: silentEncoder{}, softwareH264: sw, software: jpegEncoder{}, usingSoftware: true}
	now := time.Now()
	enc.clock = func() time.Time { return now }
	bgra := make([]byte, 8*8*4)
	var out Encoded
	for i := 0; i < 6; i++ {
		enc.NoteCapture()
		var err error
		out, err = enc.Encode(8, 8, bgra, 6)
		if err != nil {
			t.Fatal(err)
		}
		if enc.Watchdog() && i < 5 {
			t.Fatal("5-frame software buffering must not trip the watchdog during warm-up")
		}
		now = now.Add(16 * time.Millisecond)
	}
	if len(out.Bytes) == 0 {
		t.Fatalf("software encoder should emit after its warm-up: %+v", out)
	}
	if enc.usingJPEG {
		t.Fatal("warm-up latency must not fall through to JPEG")
	}
	healthy := &fallbackEncoder{hardware: solidEncoder{}, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	nv, err := healthy.Encode(8, 8, bgra, 6)
	if err != nil || len(nv.Bytes) == 0 {
		t.Fatalf("the other monitor must keep encoding: %+v %v", nv, err)
	}
}

func TestSilentLevelReachesJPEGAndKeepsOutput(t *testing.T) {
	enc := &fallbackEncoder{
		hardware:     silentEncoder{},
		softwareH264: silentEncoder{},
		software:     jpegEncoder{},
	}
	now := time.Now()
	enc.clock = func() time.Time { return now }
	bgra := make([]byte, 16*16*4)
	for i := range bgra {
		bgra[i] = 40
	}
	var produced int
	for step := 0; step < 12; step++ {
		enc.NoteCapture()
		out, err := enc.Encode(16, 16, bgra, 6)
		if err != nil {
			t.Fatal(err)
		}
		if len(out.Bytes) > 0 {
			produced++
		}
		now = now.Add(2100 * time.Millisecond)
		enc.graceUntil = now.Add(-time.Millisecond)
		enc.Watchdog()
		if enc.usingJPEG && produced > 0 {
			break
		}
	}
	if !enc.usingJPEG {
		t.Fatalf("a silent ladder must reach JPEG, software=%v jpeg=%v", enc.usingSoftware, enc.usingJPEG)
	}
	enc.NoteCapture()
	out, err := enc.Encode(16, 16, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Bytes) == 0 {
		t.Fatal("JPEG floor must keep producing frames")
	}
	healthy := &fallbackEncoder{hardware: solidEncoder{}, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	nv, err := healthy.Encode(16, 16, bgra, 6)
	if err != nil || len(nv.Bytes) == 0 {
		t.Fatalf("the other monitor must keep encoding: %+v %v", nv, err)
	}
}

func TestStepBackUpAfterThirtySecondsStable(t *testing.T) {
	hw := &countingSolidEncoder{}
	enc := &fallbackEncoder{hardware: hw, softwareH264: solidEncoder{}, software: jpegEncoder{}, usingSoftware: true}
	now := time.Now()
	enc.clock = func() time.Time { return now }
	enc.stableSince = now
	bgra := make([]byte, 8*8*4)
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	if !enc.usingSoftware {
		t.Fatal("must stay on software before 30s")
	}
	now = now.Add(30 * time.Second)
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if enc.usingSoftware {
		t.Fatal("after 30s stable the ladder must try one level higher")
	}
	if len(out.Bytes) == 0 {
		t.Fatalf("step-up should keep output: %+v", out)
	}
	healthy := &fallbackEncoder{hardware: solidEncoder{}, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	nv, err := healthy.Encode(8, 8, bgra, 6)
	if err != nil || len(nv.Bytes) == 0 {
		t.Fatalf("the other monitor must keep encoding: %+v %v", nv, err)
	}
}

func TestQSVUnexpectedStillFallsBackQuicklyAndSparesTheOtherMonitor(t *testing.T) {
	TestQSVProcessOutputUnexpectedFallsBackWithoutStallingTheOtherMonitor(t)
}
