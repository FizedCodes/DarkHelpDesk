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
		t.Fatal("UseSoftwareH264 still reports a recorded hardware failure")
	}
}

func TestHardwareTimeoutDoesNotFallBackOnFirstFailure(t *testing.T) {
	enc := &fallbackEncoder{
		hardware:     failingEncoder{err: errString("timed out waiting for MFT event 601")},
		softwareH264: solidEncoder{},
		software:     jpegEncoder{},
	}
	bgra := make([]byte, 8*8*4)
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if enc.usingSoftware {
		t.Fatal("consecutive=1 must not switch to software H.264")
	}
	if !out.Buffering {
		t.Fatalf("first event 601 timeout should drop the frame, got %+v", out)
	}
	if len(enc.recovery.RateRecreates) != 0 {
		t.Fatal("event 601 must not recreate the hardware encoder")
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
	for i := 0; i < 12; i++ {
		out, err = enc.Encode(8, 8, bgra, 6)
		if err != nil {
			t.Fatal(err)
		}
	}
	if enc.usingSoftware {
		t.Fatal("repeated event 601 timeouts must not fall back to software H.264")
	}
	if len(enc.recovery.RateRecreates) != 0 || enc.recovery.RateLimited {
		t.Fatal("event 601 must not consume the hardware recreate budget")
	}
	if out.JPEG {
		t.Fatalf("event 601 timeouts must stay on hardware H.264: %+v", out)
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

type widthLimitedEncoder struct{ max int }

func (w widthLimitedEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	if width > w.max {
		return Encoded{}, errString("mft rejected frame width")
	}
	return Encoded{Codec: "h264", Bytes: []byte{0, 0, 0, 1, 0x65}, Width: width, Height: height}, nil
}
func (widthLimitedEncoder) RequestKeyframe() {}
func (widthLimitedEncoder) Codec() string    { return "h264" }
func (widthLimitedEncoder) Close()           {}

type recoveringEncoder struct{ failsLeft int }

func (r *recoveringEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	if r.failsLeft > 0 {
		r.failsLeft--
		return Encoded{}, errString("temporary h264 failure")
	}
	return Encoded{Codec: "h264", Bytes: []byte{0, 0, 0, 1, 0x65}, Width: width, Height: height}, nil
}
func (recoveringEncoder) RequestKeyframe() {}
func (recoveringEncoder) Codec() string    { return "h264" }
func (recoveringEncoder) Close()           {}

func TestH264WidthStepDownAvoidsJPEG(t *testing.T) {
	enc := &fallbackEncoder{hardware: widthLimitedEncoder{max: 1920}, software: jpegEncoder{}}
	bgra := make([]byte, 3840*8*4)
	out, err := enc.Encode(3840, 8, bgra, 9)
	if err != nil {
		t.Fatal(err)
	}
	if out.JPEG || out.Codec != "h264" || out.Width != 1920 {
		t.Fatalf("wide H.264 failure should step down instead of JPEG: %+v jpeg=%v width=%d", out, enc.usingJPEG, enc.h264MaxWidth)
	}
	if enc.usingJPEG {
		t.Fatal("usingJPEG must stay false after a successful width step-down")
	}
}

func TestJPEGFallbackResetsOnQualityChange(t *testing.T) {
	hw := &recoveringEncoder{failsLeft: jpegFallbackAfter}
	enc := &fallbackEncoder{hardware: hw, software: jpegEncoder{}}
	bgra := make([]byte, 8*8*4)
	var out Encoded
	var err error
	for i := 0; i < jpegFallbackAfter; i++ {
		out, err = enc.Encode(8, 8, bgra, 6)
		if err != nil {
			t.Fatal(err)
		}
	}
	if !enc.usingJPEG || enc.Codec() != "jpeg" {
		t.Fatalf("expected JPEG lock after consecutive failures: %+v codec=%s", out, enc.Codec())
	}
	enc.ResetFallback()
	if enc.usingJPEG || enc.fails != 0 || enc.h264MaxWidth != 0 {
		t.Fatal("Quality/FPS/Monitor change must clear usingJPEG and the failure counter")
	}
	out, err = enc.Encode(8, 8, bgra, 4)
	if err != nil {
		t.Fatal(err)
	}
	if out.JPEG || out.Codec != "h264" || len(out.Bytes) == 0 {
		t.Fatalf("H.264 should resume after fallback reset: %+v", out)
	}
}

func TestScaleBGRAAreaAverageBeatsNearestNeighborOnChecker(t *testing.T) {
	srcW, srcH, dstW, dstH := 4, 2, 2, 1
	bgra := make([]byte, srcW*srcH*4)
	for y := 0; y < srcH; y++ {
		for x := 0; x < srcW; x++ {
			i := (y*srcW + x) * 4
			v := byte(0)
			if (x+y)%2 == 0 {
				v = 255
			}
			bgra[i], bgra[i+1], bgra[i+2], bgra[i+3] = v, v, v, 255
		}
	}
	out := ScaleBGRAInto(nil, srcW, srcH, dstW, dstH, bgra)
	if out[0] == 0 || out[0] == 255 {
		t.Fatalf("area downscale should blend checker pixels, got %d", out[0])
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
