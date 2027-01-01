package capture

import (
	"testing"
	"time"
)

func TestFrameMostlyBlackDetectsEmptyCapture(t *testing.T) {
	black := make([]byte, 8*8*4)
	if !FrameMostlyBlack(black, 8, 8) {
		t.Fatal("solid black frame must be reported")
	}
	lit := append([]byte(nil), black...)
	lit[0], lit[1], lit[2] = 40, 40, 40
	lit[16], lit[17], lit[18] = 50, 10, 10
	if FrameMostlyBlack(lit, 8, 8) {
		t.Fatal("frames with visible pixels must not be treated as black")
	}
}

func TestDXGIRetryDueOnBackoffAndDisplayChange(t *testing.T) {
	now := time.Unix(100, 0)
	if !DXGIRetryDue(time.Time{}, now, 2, 0) {
		t.Fatal("first attempt must run immediately")
	}
	if DXGIRetryDue(now, now.Add(time.Second), 2, 2) {
		t.Fatal("retry must wait for the backoff interval")
	}
	if !DXGIRetryDue(now, now.Add(5*time.Second), 2, 2) {
		t.Fatal("retry must run after the backoff interval")
	}
	if !DXGIRetryDue(now, now.Add(time.Second), 3, 2) {
		t.Fatal("display changes must retry DXGI immediately")
	}
}
