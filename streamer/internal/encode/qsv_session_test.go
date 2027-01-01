package encode

import (
	"testing"
	"time"
)

func TestQSVSessionSkipRemembersAdapter(t *testing.T) {
	ResetQSVSessionForTest()
	RememberQSVTimeout(0x11, "timed out waiting for MFT event 601")
	reason, ok := QSVSessionSkipped(0x11)
	if !ok || reason == "" {
		t.Fatalf("expected remembered QSV timeout, ok=%v reason=%q", ok, reason)
	}
	if _, other := QSVSessionSkipped(0x22); other {
		t.Fatal("other adapter must not inherit the QSV skip")
	}
	if QSVNeedInputTimeout >= 250*time.Millisecond {
		t.Fatal("QSV need-input wait must be shorter than the old 250ms stall")
	}
	if NeedInputWaitFor(false) != 250*time.Millisecond || ConfigureNeedInputWaitFor(false) != 3*time.Second {
		t.Fatal("non-QSV encoders must keep the previous MFT waits")
	}
}
