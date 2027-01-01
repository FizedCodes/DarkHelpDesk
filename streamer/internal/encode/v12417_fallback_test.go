package encode

import (
	"sync/atomic"
	"testing"
	"time"
)

type timeoutZeroCopyEncoder struct {
	captured atomic.Int64
	encoded  atomic.Int64
	resets   atomic.Int64
}

func (e *timeoutZeroCopyEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	e.encoded.Add(1)
	return Encoded{Codec: "h264", Bytes: completeIDRAnnexB(), Width: width, Height: height}, nil
}
func (e *timeoutZeroCopyEncoder) EncodeCaptured(int, int, []byte, uintptr, uintptr, int, bool) (Encoded, error) {
	e.captured.Add(1)
	return Encoded{}, errString("timed out waiting for MFT event 601")
}
func (e *timeoutZeroCopyEncoder) RequestKeyframe() {}
func (e *timeoutZeroCopyEncoder) Codec() string    { return "h264" }
func (e *timeoutZeroCopyEncoder) Close()           {}
func (e *timeoutZeroCopyEncoder) ResetEncoder()    { e.resets.Add(1) }
func (e *timeoutZeroCopyEncoder) Path() string     { return "NVENC" }
func (e *timeoutZeroCopyEncoder) ConvertPath() string {
	return "CPU"
}

func TestZeroCopyTimeoutFallsBackToCPUCopyWithoutRetry(t *testing.T) {
	hw := &timeoutZeroCopyEncoder{}
	enc := &fallbackEncoder{hardware: hw, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	enc.SetZeroCopy(true)
	bgra := make([]byte, 8*8*4)
	out, err := enc.EncodeCaptured(8, 8, bgra, 1, 1, 6, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Bytes) == 0 || out.Buffering {
		t.Fatalf("timeout must fall back to CPU copy on the same frame: %+v", out)
	}
	if !enc.ZeroCopyFailed() {
		t.Fatal("zero-copy timeout must latch")
	}
	if hw.resets.Load() == 0 {
		t.Fatal("timed-out MFT must be reopened before the CPU copy")
	}
	if got := enc.FallbackReason(); got == "" || got == "zero-copy failed" {
		t.Fatalf("stats must keep the timeout reason, got %q", got)
	}
	before := hw.captured.Load()
	out, err = enc.EncodeCaptured(8, 8, bgra, 1, 1, 6, false)
	if err != nil || len(out.Bytes) == 0 {
		t.Fatalf("latched CPU path must keep encoding: %+v %v", out, err)
	}
	if hw.captured.Load() != before {
		t.Fatal("zero-copy must not be retried after a timeout")
	}
}

func TestWatchdogStepsDownAfterTwoSecondsWithoutOutput(t *testing.T) {
	enc := &fallbackEncoder{hardware: silentEncoder{}, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	bgra := make([]byte, 8*8*4)
	enc.NoteCapture()
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	enc.clock = func() time.Time { return now }
	enc.watchStarted = now.Add(-2100 * time.Millisecond)
	enc.graceUntil = now.Add(-time.Millisecond)
	enc.NoteCapture()
	if !enc.Watchdog() {
		t.Fatal("watchdog must fire after 2s without output")
	}
	if !enc.pendingStepDown {
		t.Fatal("2s without output must reopen on the next rung")
	}
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if !enc.usingSoftware || len(out.Bytes) == 0 {
		t.Fatalf("next rung must produce output, software=%v out=%+v", enc.usingSoftware, out)
	}
}
