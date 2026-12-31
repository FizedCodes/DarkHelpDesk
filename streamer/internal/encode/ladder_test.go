package encode

import (
	"testing"
	"time"
)

func TestLadderGPURejectMovesToCPUConvert(t *testing.T) {
	var ladder EncoderLadder
	if ladder.Rung != RungMatchedHWGPU {
		t.Fatalf("start rung=%s", ladder.Rung)
	}
	ladder.NoteGPUReject()
	if ladder.Rung != RungMatchedHWCPU || !ladder.GPURejected {
		t.Fatalf("QSV DXGI reject must stay on the same encoder with CPU convert, rung=%s", ladder.Rung)
	}
	if ladder.AllowGPUConvert() {
		t.Fatal("GPU convert must stay off after a DXGI sample reject")
	}
	if ladder.PathLabel("Intel Quick Sync Video H.264 Encoder MFT") != "QSV CPU" {
		t.Fatal(ladder.PathLabel("Intel Quick Sync Video H.264 Encoder MFT"))
	}
}

func TestLadderAdvancesToOtherHWThenSoftwareThenJPEG(t *testing.T) {
	var ladder EncoderLadder
	now := time.Now()
	ladder.NoteGPUReject()
	if got := ladder.NoteMatchedHWFailure(now); got != RungOtherHWCPU {
		t.Fatalf("matched HW failure should try another HW encoder, got %s", got)
	}
	if got := ladder.NoteOtherHWFailure(now); got != RungSoftware {
		t.Fatalf("other HW failure should use software H.264, got %s", got)
	}
	if got := ladder.NoteSoftwareFailure(now); got != RungJPEG {
		t.Fatalf("software failure should use JPEG last, got %s", got)
	}
	if ladder.PathLabel("") != "JPEG" {
		t.Fatal(ladder.PathLabel(""))
	}
}

func TestJPEGFallbackRetriesH264AfterDelay(t *testing.T) {
	var ladder EncoderLadder
	now := time.Now()
	ladder.NoteMatchedHWFailure(now)
	ladder.NoteOtherHWFailure(now)
	ladder.NoteSoftwareFailure(now)
	if ladder.ShouldRetryH264(now.Add(20 * time.Second)) {
		t.Fatal("JPEG must not retry H.264 immediately")
	}
	if !ladder.ShouldRetryH264(now.Add(JPEGRetryAfter())) {
		t.Fatal("JPEG must retry H.264 after the retry delay")
	}
	ladder.BeginH264Retry()
	if ladder.Rung != RungSoftware {
		t.Fatalf("after matched+other HW failed, retry should start at software, rung=%s", ladder.Rung)
	}
}

func TestJPEGRetryPrefersMatchedHardwareWhenItNeverFailed(t *testing.T) {
	var ladder EncoderLadder
	now := time.Now()
	ladder.Rung = RungJPEG
	ladder.JPEGSince = now
	ladder.BeginH264Retry()
	if ladder.Rung != RungMatchedHWGPU {
		t.Fatalf("fresh JPEG retry should restore matched HW GPU, rung=%s", ladder.Rung)
	}
}

func TestCapJPEGQualityAndSizeLimits(t *testing.T) {
	if CapJPEGQuality(9) != JPEGFallbackQualityCap() {
		t.Fatalf("JPEG quality cap=%d", CapJPEGQuality(9))
	}
	if JPEGFallbackMaxFPS() > 15 || JPEGFallbackMaxFPS() < 8 {
		t.Fatalf("JPEG FPS cap=%d", JPEGFallbackMaxFPS())
	}
	if JPEGFallbackMaxWidth() > 1280 {
		t.Fatalf("JPEG width cap=%d", JPEGFallbackMaxWidth())
	}
}
