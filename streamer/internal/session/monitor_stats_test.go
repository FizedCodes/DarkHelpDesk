package session

import (
	"testing"
	"time"
)

func TestSentMonitorStatsNeverIdleWhileSending(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	fps, kbps, idle := SentMonitorStats(90, 180_000, 3*time.Second, now, now)
	if idle {
		t.Fatal("sent frames must clear idle")
	}
	if fps < 29 || fps > 31 {
		t.Fatalf("fps=%v", fps)
	}
	if kbps <= 0 {
		t.Fatalf("kbps=%v", kbps)
	}
}

func TestIdleWhileSendingOverridesDirtyIdle(t *testing.T) {
	if IdleWhileSending(true, true) {
		t.Fatal("must not mark idle while frames are being sent")
	}
	if !IdleWhileSending(true, false) {
		t.Fatal("dirty-idle with no sends stays idle")
	}
}
