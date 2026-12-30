package encode

import (
	"testing"
	"time"
)

func TestSingleHardwareFailureDoesNotFallBack(t *testing.T) {
	var rec HWRecovery
	now := time.Now()
	recreate, fallback, backoff := rec.NoteFailure(now)
	if !recreate || fallback {
		t.Fatalf("consecutive=1 must recreate hardware, not fall back: recreate=%v fallback=%v consecutive=%d", recreate, fallback, rec.Consecutive)
	}
	if rec.Consecutive != 1 {
		t.Fatalf("consecutive=%d", rec.Consecutive)
	}
	if backoff <= 0 {
		t.Fatal("hardware recreate must back off before retry")
	}
	if ConsecutiveHardwareFallback(1, hardwareFallbackAfter) {
		t.Fatal("threshold is 2, so consecutive=1 must not fall back")
	}
}

func TestHardwareFallbackAfterRepeatedFailuresThenRetry(t *testing.T) {
	var rec HWRecovery
	now := time.Now()
	for i := 0; i < 16; i++ {
		_, fallback, _ := rec.NoteFailure(now.Add(time.Duration(i) * time.Second))
		if fallback {
			if !rec.UsingSoftware {
				t.Fatal("fallback must mark software path")
			}
			if rec.ShouldRetryHardware(now.Add(time.Duration(i)*time.Second + 30*time.Second)) {
				t.Fatal("hardware retry must wait about 60s")
			}
			if !rec.ShouldRetryHardware(now.Add(time.Duration(i)*time.Second + HardwareRetryAfter())) {
				t.Fatal("hardware must be retried after 60s")
			}
			rec.BeginHardwareRetry()
			if rec.UsingSoftware {
				t.Fatal("retry must leave software fallback")
			}
			return
		}
	}
	t.Fatal("repeated hardware failures must eventually fall back to software")
}

func TestTransientHardwareErrorDetectsTimeoutAndProcessOutput(t *testing.T) {
	if !TransientHardwareError(errString("timed out waiting for MFT event 601")) {
		t.Fatal("MFT event timeout must be treated as transient")
	}
	if !TransientHardwareError(errString("ProcessOutput 0x8000FFFF")) {
		t.Fatal("Intel QSV ProcessOutput 0x8000FFFF must be treated as transient")
	}
	if TransientHardwareError(errString("SetOutputType 0x80004005")) {
		t.Fatal("hard configuration errors must not look transient")
	}
}

func TestHardwareSuccessClearsConsecutive(t *testing.T) {
	var rec HWRecovery
	rec.NoteFailure(time.Now())
	rec.OnSuccess()
	if rec.Consecutive != 0 {
		t.Fatal("a successful hardware frame must clear consecutive failures")
	}
}
