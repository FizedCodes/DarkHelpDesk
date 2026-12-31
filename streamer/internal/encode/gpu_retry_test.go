package encode

import (
	"testing"
)

func TestGPUConvertTimeoutDoesNotDowngradeOnFirst601(t *testing.T) {
	var ladder EncoderLadder
	err := errString("timed out waiting for MFT event 601")
	if GPUConvertShouldDowngrade(err) {
		t.Fatal("event 601 timeout must be treated as contention, not a permanent GPU reject")
	}
	ladder.NoteGPUConvertFailure(err)
	if !ladder.AllowGPUConvert() || ladder.Rung != RungMatchedHWGPU {
		t.Fatalf("first 601 must keep GPU convert, rung=%s timeouts=%d", ladder.Rung, ladder.GPUTimeouts)
	}
	ladder.NoteGPUConvertFailure(err)
	if !ladder.AllowGPUConvert() {
		t.Fatal("second 601 must still retry GPU convert")
	}
	ladder.NoteGPUConvertFailure(err)
	if !ladder.AllowGPUConvert() || ladder.Rung != RungMatchedHWGPU {
		t.Fatalf("event 601 must keep GPU convert, rung=%s", ladder.Rung)
	}
}

func TestMFTTimeoutLogCountsWithoutPanic(t *testing.T) {
	ResetMFTNeedInputTimeoutLog()
	if NoteMFTNeedInputTimeout() != 1 || NoteMFTNeedInputTimeout() != 2 {
		t.Fatalf("timeout count=%d", MFTNeedInputTimeoutCount())
	}
}

func TestGPUConvertProcessOutputRejectDowngradesImmediately(t *testing.T) {
	var ladder EncoderLadder
	err := errString("ProcessOutput 0x8000FFFF")
	if !GPUConvertShouldDowngrade(err) {
		t.Fatal("QSV ProcessOutput reject must downgrade GPU convert")
	}
	ladder.NoteGPUConvertFailure(err)
	if ladder.AllowGPUConvert() || ladder.Rung != RungMatchedHWCPU {
		t.Fatalf("real DXGI reject must move to CPU convert, rung=%s", ladder.Rung)
	}
}

func TestUnopenedEncoderPathIsPending(t *testing.T) {
	if EncoderPath(nil) != PendingPath {
		t.Fatalf("nil encoder path=%s", EncoderPath(nil))
	}
	enc := &fallbackEncoder{hardware: pendingEncoder{}}
	if enc.Path() != PendingPath {
		t.Fatalf("unopened hardware path=%s", enc.Path())
	}
}

type pendingEncoder struct{}

func (pendingEncoder) Encode(int, int, []byte, int) (Encoded, error) {
	return Encoded{}, nil
}
func (pendingEncoder) RequestKeyframe() {}
func (pendingEncoder) Codec() string    { return "h264" }
func (pendingEncoder) Close()           {}
func (pendingEncoder) Path() string     { return PendingPath }
