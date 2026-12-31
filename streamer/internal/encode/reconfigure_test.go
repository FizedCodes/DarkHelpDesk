package encode

import "testing"

func TestBitrateChangeDoesNotReconfigureTransform(t *testing.T) {
	if BitrateChangeNeedsReconfigure() {
		t.Fatal("bitrate changes must use live ICodecAPI rate control")
	}
	if EncoderReconfigureNeeded(true, false, false, false, false) {
		t.Fatal("a bitrate-only change must not rebuild the transform")
	}
	if !EncoderReconfigureNeeded(true, false, false, false, true) {
		t.Fatal("an FPS change still rebuilds the transform")
	}
	if !EncoderReconfigureNeeded(false, false, false, false, false) {
		t.Fatal("a missing transform must be configured")
	}
}

func TestQ6TwoMonitorBitrateMatchesPR19(t *testing.T) {
	full := BitrateForQuality(6, false, 1920)
	if full != 6_000_000 {
		t.Fatalf("q6 bitrate=%d, want 6000000", full)
	}
	each := BitrateForQualityScaled(6, false, 1920, 0.5)
	if each != 3_000_000 {
		t.Fatalf("two-monitor q6 share=%d, want 3000000", each)
	}
}
