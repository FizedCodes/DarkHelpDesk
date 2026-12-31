package capture

import "testing"

func TestActiveCaptureExcludesDXGIWait(t *testing.T) {
	got := ActiveCaptureNs(38_000_000, 30_000_000)
	if got != 8_000_000 {
		t.Fatalf("active capture=%d", got)
	}
	if ActiveCaptureNs(5_000_000, 0) != 5_000_000 {
		t.Fatal("a frame with no wait keeps its capture time")
	}
}
