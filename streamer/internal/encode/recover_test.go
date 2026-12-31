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
	at := time.Now()
	for i := 0; i < 24; i++ {
		_, fallback, _ := rec.NoteFailure(at)
		if fallback {
			if !rec.UsingSoftware {
				t.Fatal("fallback must mark software path")
			}
			if rec.ShouldRetryHardware(at.Add(30 * time.Second)) {
				t.Fatal("hardware retry must wait about 60s")
			}
			if !rec.ShouldRetryHardware(at.Add(HardwareRetryAfter())) {
				t.Fatal("hardware must be retried after 60s")
			}
			rec.BeginHardwareRetry()
			if rec.UsingSoftware {
				t.Fatal("retry must leave software fallback")
			}
			return
		}
		if i%2 == 1 {
			at = at.Add(31 * time.Second)
		} else {
			at = at.Add(time.Second)
		}
	}
	t.Fatal("repeated hardware failures must eventually fall back to software")
}

func TestTransientHardwareErrorDetectsTimeoutAndProcessOutput(t *testing.T) {
	if TransientHardwareError(errString("timed out waiting for MFT event 601")) {
		t.Fatal("MFT event 601 timeout must drop the frame, not rebuild NVENC")
	}
	if !MFTNeedInputTimeout(errString("timed out waiting for MFT event 601")) {
		t.Fatal("event 601 must be recognized as a NeedInput wait timeout")
	}
	if !TransientHardwareError(errString("ProcessOutput 0x8000FFFF")) {
		t.Fatal("Intel QSV ProcessOutput 0x8000FFFF must be treated as transient")
	}
	if TransientHardwareError(errString("SetOutputType 0x80004005")) {
		t.Fatal("hard configuration errors must not look transient")
	}
}

func TestNeedMoreInputIsNotAHardwareFailure(t *testing.T) {
	if TransientHardwareError(errString("MF_E_TRANSFORM_NEED_MORE_INPUT")) {
		t.Fatal("NEED_MORE_INPUT is a normal encoder result")
	}
	if TransientHardwareError(errString("ProcessOutput 0xc00d6d72")) {
		t.Fatal("MF_E_TRANSFORM_NEED_MORE_INPUT HRESULT must not recreate the encoder")
	}
}

func TestHardwareRecreateRateLimit(t *testing.T) {
	var rec HWRecovery
	now := time.Now()
	recreates := 0
	for i := 0; i < 12; i++ {
		recreate, _, _ := rec.NoteFailure(now.Add(time.Duration(i) * time.Second))
		if recreate {
			recreates++
		}
	}
	if recreates > RecreateRateLimit() {
		t.Fatalf("hardware recreates=%d exceeded limit %d per %s", recreates, RecreateRateLimit(), RecreateRateWindow())
	}
	if recreates != RecreateRateLimit() {
		t.Fatalf("expected the rate limit to allow %d recreates, got %d", RecreateRateLimit(), recreates)
	}
	if rec.AllowRecreate(now.Add(12 * time.Second)) {
		t.Fatal("a fourth recreate inside 30s must be blocked")
	}
	if !rec.RateLimited {
		t.Fatal("hitting the recreate cap must be recorded")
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
