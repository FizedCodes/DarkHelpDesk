package encode

import (
	"testing"
	"time"
)

func TestQSVTimeoutFallsBackToOtherAdapterNVENCNotSoftware(t *testing.T) {
	ResetQSVSessionForTest()
	RememberQSVTimeout(0x808601, "timed out waiting for MFT event 601")
	qsv := failingEncoder{err: errString("timed out waiting for MFT event 601")}
	nvenc := namedSolidEncoder{path: "NVENC CPU"}
	enc := &fallbackEncoder{hardware: qsv, otherHW: nvenc, softwareH264: namedSolidEncoder{path: "SW"}, software: jpegEncoder{}}
	enc.ladder.AllowOtherHW = true
	enc.ladder.Rung = RungMatchedHWCPU
	enc.captureLUID = 0x808601
	enc.captureVendor = 0x8086
	bgra := make([]byte, 8*8*4)
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Bytes) == 0 || out.Buffering {
		t.Fatalf("QSV 601 must encode on NVENC in the same frame: %+v", out)
	}
	if enc.usingSoftware {
		t.Fatalf("QSV failure must not fall through to software while NVENC is available, reason=%s", enc.fallbackReason)
	}
	if enc.ladder.Rung != RungOtherHWCPU {
		t.Fatalf("rung=%s", enc.ladder.Rung)
	}
	if _, skipped := QSVSessionSkipped(0x10de01); skipped {
		t.Fatal("QSV session memory must not mark the NVENC adapter failed")
	}
}

func TestNVENCKeepsPreviousMFTWaits(t *testing.T) {
	if NeedInputWaitFor(false) != 250*time.Millisecond {
		t.Fatalf("NVENC need-input wait=%s", NeedInputWaitFor(false))
	}
	if ConfigureNeedInputWaitFor(false) != 3*time.Second {
		t.Fatalf("NVENC configure wait=%s", ConfigureNeedInputWaitFor(false))
	}
	if NeedInputWaitFor(true) != QSVNeedInputTimeout {
		t.Fatal("QSV must keep the short per-frame wait")
	}
	if ConfigureNeedInputWaitFor(true) != QSVConfigureNeedInputTimeout {
		t.Fatal("QSV must keep the short configure wait")
	}
}
