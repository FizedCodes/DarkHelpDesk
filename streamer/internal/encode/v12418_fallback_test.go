package encode

import (
	"sync/atomic"
	"testing"
)

type processOutputFailEncoder struct {
	calls atomic.Int64
}

func (e *processOutputFailEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	e.calls.Add(1)
	return Encoded{}, errString("h264 encode failed: ProcessOutput 0x8000ffff")
}
func (e *processOutputFailEncoder) RequestKeyframe() {}
func (e *processOutputFailEncoder) Codec() string    { return "h264" }
func (e *processOutputFailEncoder) Close()           {}
func (e *processOutputFailEncoder) Path() string     { return "QSV CPU" }
func (e *processOutputFailEncoder) ConvertPath() string {
	return "CPU"
}

type namedSolidEncoder struct {
	path string
}

func (e namedSolidEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	return Encoded{Codec: "h264", Bytes: completeIDRAnnexB(), Width: width, Height: height}, nil
}
func (namedSolidEncoder) RequestKeyframe() {}
func (namedSolidEncoder) Codec() string    { return "h264" }
func (namedSolidEncoder) Close()           {}
func (e namedSolidEncoder) Path() string   { return e.path }
func (namedSolidEncoder) ConvertPath() string {
	return "CPU"
}

func TestProcessOutputUnexpectedFallsBackOnTheSameFrame(t *testing.T) {
	hw := &processOutputFailEncoder{}
	sw := namedSolidEncoder{path: "SW"}
	enc := &fallbackEncoder{hardware: hw, softwareH264: sw, software: jpegEncoder{}}
	bgra := make([]byte, 8*8*4)
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Bytes) == 0 || out.Buffering {
		t.Fatalf("ProcessOutput E_UNEXPECTED must produce a frame on the next rung immediately: %+v", out)
	}
	if !enc.usingSoftware {
		t.Fatalf("failed QSV must leave the matched rung on this frame, software=%v path=%s", enc.usingSoftware, enc.Path())
	}
	if enc.Path() == PendingPath || enc.Path() == "pending" {
		t.Fatal("stats must name the encoder that produced the frame")
	}
	if hw.calls.Load() == 0 {
		t.Fatal("the failing encoder must have been attempted")
	}
}

func TestProcessOutputFallsBackToOtherAdapterNVENCBeforeSoftware(t *testing.T) {
	qsv := &processOutputFailEncoder{}
	nvenc := namedSolidEncoder{path: "NVENC CPU"}
	enc := &fallbackEncoder{hardware: qsv, otherHW: nvenc, softwareH264: namedSolidEncoder{path: "SW"}, software: jpegEncoder{}}
	enc.ladder.AllowOtherHW = true
	enc.BindAdapter(0x808601, 0x8086)
	enc.SetAllowOtherHW(true)
	bgra := make([]byte, 8*8*4)
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Bytes) == 0 || out.Buffering {
		t.Fatalf("Intel ProcessOutput failure must encode on NVENC in the same frame: %+v", out)
	}
	if enc.usingSoftware {
		t.Fatal("Intel display must try cross-adapter NVENC before software")
	}
	if enc.ladder.Rung != RungOtherHWCPU {
		t.Fatalf("expected other-adapter NVENC rung, got %s", enc.ladder.Rung)
	}
	if TileEncoderName(enc.Path()) != "NVENC" && enc.Path() != "NVENC CPU" {
		t.Fatalf("stats must report NVENC after fallback, got %q", enc.Path())
	}
}

func TestTimeoutFallsBackWithoutStalling(t *testing.T) {
	hw := failingEncoder{err: errString("timed out waiting for MFT event 601")}
	enc := &fallbackEncoder{hardware: hw, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	bgra := make([]byte, 8*8*4)
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Bytes) == 0 || out.Buffering {
		t.Fatalf("MFT timeout must fall back on the same frame: %+v", out)
	}
}
