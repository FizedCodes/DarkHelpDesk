package encode

import (
	"testing"
	"time"
)

func TestNeedInputTimeoutMustNotStarveTransform(t *testing.T) {
	if !MFTNeedInputTimeout(errString("timed out waiting for MFT event 601")) {
		t.Fatal("event 601 timeout must be recognized")
	}
	if TransientHardwareError(errString("timed out waiting for MFT event 601")) {
		t.Fatal("event 601 must not recreate the encoder by itself")
	}
	if !NeedInputStarved(true, false) {
		t.Fatal("a missed NeedInput without ProcessInput starves the MFT")
	}
	if NeedInputStarved(true, true) {
		t.Fatal("feeding the pending NeedInput keeps the transform alive")
	}
}

func TestEncodeWatchdogIsTwoSeconds(t *testing.T) {
	if EncodeWatchdogAfter() != 2*time.Second {
		t.Fatalf("watchdog = %s, want 2s", EncodeWatchdogAfter())
	}
}
