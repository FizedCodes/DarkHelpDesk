package encode

import (
	"testing"
	"time"
)

func TestFallbackLadderOrderSingleAdapterSkipsOtherHW(t *testing.T) {
	if NextLadderRung(RungMatchedHWCPU, false) != RungSoftware {
		t.Fatal("single-adapter matched failure must go to software H.264")
	}
	if NextLadderRung(RungSoftware, false) != RungJPEG {
		t.Fatal("software failure must go to JPEG last")
	}
}

func TestFallbackLadderOrderHybridTriesOtherHWCPU(t *testing.T) {
	if NextLadderRung(RungMatchedHWCPU, true) != RungOtherHWCPU {
		t.Fatal("hybrid matched failure must try the other hardware encoder with CPU NV12")
	}
	if NextLadderRung(RungOtherHWCPU, true) != RungSoftware {
		t.Fatal("other hardware failure must go to software H.264")
	}
	if NextLadderRung(RungSoftware, true) != RungJPEG {
		t.Fatal("software failure must go to JPEG last")
	}
}

func TestLadderAdvancesAndRetriesH264AfterJPEG(t *testing.T) {
	var ladder EncoderLadder
	ladder.AllowOtherHW = true
	if ladder.NoteMatchedHWFailure() != RungOtherHWCPU {
		t.Fatal("expected other hardware rung")
	}
	if ladder.NoteOtherHWFailure() != RungSoftware {
		t.Fatal("expected software rung")
	}
	now := time.Now()
	if ladder.NoteSoftwareFailure(now) != RungJPEG {
		t.Fatal("expected JPEG rung")
	}
	if ladder.ShouldRetryH264(now.Add(10 * time.Second)) {
		t.Fatal("JPEG must wait 45s before retrying H.264")
	}
	if !ladder.ShouldRetryH264(now.Add(45 * time.Second)) {
		t.Fatal("JPEG must retry H.264 after 45s")
	}
	ladder.BeginH264Retry()
	if ladder.Rung != RungSoftware {
		t.Fatalf("retry rung=%s", ladder.Rung)
	}
}

func TestJPEGFallbackCaps(t *testing.T) {
	if JPEGFallbackMaxFPS() != 12 || JPEGFallbackMaxWidth() != 1280 || JPEGFallbackQualityCap() != 4 {
		t.Fatal("JPEG fallback caps")
	}
	if CapJPEGQuality(6) != 4 {
		t.Fatal("q6 must cap to q4 on JPEG fallback")
	}
}
