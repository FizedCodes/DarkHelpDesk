package encode

import "testing"

type bufferingEncoder struct{}

func (bufferingEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
}
func (bufferingEncoder) RequestKeyframe() {}
func (bufferingEncoder) Codec() string    { return "h264" }
func (bufferingEncoder) Close()           {}

type failingEncoder struct{ err error }

func (f failingEncoder) Encode(int, int, []byte, int) (Encoded, error) {
	return Encoded{}, f.err
}
func (failingEncoder) RequestKeyframe() {}
func (failingEncoder) Codec() string    { return "h264" }
func (failingEncoder) Close()           {}

func TestCOMInitAcceptsSOKAndSFalse(t *testing.T) {
	if !COMInitOK(0) || !COMInitOK(1) || COMInitOK(0x800401F0) {
		t.Fatal("COM init HRESULT handling is wrong")
	}
}

func TestMfNoEventsAvailableMasksHRESULT(t *testing.T) {
	if !MfNoEventsAvailable(0xC00D3E80) {
		t.Fatal("zero-extended MF_E_NO_EVENTS_AVAILABLE must be treated as a normal empty poll")
	}
	if !MfNoEventsAvailable(uintptr(0xFFFFFFFFC00D3E80)) {
		t.Fatal("sign-extended MF_E_NO_EVENTS_AVAILABLE must be treated as a normal empty poll")
	}
	if MfNoEventsAvailable(0xC00D3E8C) {
		t.Fatal("the old incorrect MF_E_NO_EVENTS_AVAILABLE constant must not match")
	}
	if MfNoEventsAvailable(0x80004005) {
		t.Fatal("unexpected HRESULTs must still be reported")
	}
}

type solidEncoder struct{}

func (solidEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	return Encoded{Codec: "h264", Bytes: []byte{0, 0, 0, 1, 0x65}, Width: width, Height: height}, nil
}
func (solidEncoder) RequestKeyframe() {}
func (solidEncoder) Codec() string    { return "h264" }
func (solidEncoder) Close()           {}

func TestStickyHardwareFailureSkipsHardwareOnReconfigure(t *testing.T) {
	if UseSoftwareH264(false) {
		t.Fatal("hardware should still be attempted before a timeout fallback")
	}
	if !UseSoftwareH264(true) {
		t.Fatal("after a hardware MFT timeout, later reconfigure must stay on software H.264")
	}
}

func TestHardwareTimeoutFallsBackToSoftwareH264(t *testing.T) {
	enc := &fallbackEncoder{
		hardware:     failingEncoder{err: errString("timed out waiting for MFT event 601")},
		softwareH264: solidEncoder{},
		software:     jpegEncoder{},
	}
	bgra := make([]byte, 8*8*4)
	var out Encoded
	var err error
	for i := 0; i < hardwareFallbackAfter; i++ {
		out, err = enc.Encode(8, 8, bgra, 6)
		if err != nil {
			t.Fatal(err)
		}
	}
	if out.JPEG || out.Codec != "h264" || len(out.Bytes) == 0 {
		t.Fatalf("expected software H.264 after hardware timeouts: %+v", out)
	}
	if enc.Codec() != "h264" || !enc.usingSoftware {
		t.Fatalf("codec=%s software=%v", enc.Codec(), enc.usingSoftware)
	}
}

func TestTransientH264FailureDoesNotFlipToJPEG(t *testing.T) {
	enc := &fallbackEncoder{hardware: failingEncoder{err: errString("ProcessInput 0x800401F0")}, software: jpegEncoder{}}
	bgra := make([]byte, 8*8*4)
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if out.JPEG || out.Codec != "h264" || !out.Buffering {
		t.Fatalf("transient failure flipped codec: %+v", out)
	}
	if enc.Reason() == "" {
		t.Fatal("expected HRESULT reason to be recorded")
	}
	for i := 0; i < jpegFallbackAfter; i++ {
		out, err = enc.Encode(8, 8, bgra, 6)
		if err != nil {
			t.Fatal(err)
		}
	}
	if !out.JPEG || enc.Codec() != "jpeg" {
		t.Fatalf("expected JPEG after consecutive failures: %+v codec=%s", out, enc.Codec())
	}
}

func TestH264BufferingDoesNotFallBackToJPEG(t *testing.T) {
	enc := &fallbackEncoder{hardware: bufferingEncoder{}, software: jpegEncoder{}}
	bgra := make([]byte, 4*4*4)
	out, err := enc.Encode(4, 4, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if !out.Buffering || out.JPEG || out.Codec != "h264" || len(out.Bytes) != 0 {
		t.Fatalf("buffering fell back to JPEG: %+v", out)
	}
}
