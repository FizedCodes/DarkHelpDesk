package capture

import (
	"testing"
	"time"
)

func TestMonitorCacheAvoidsPerFrameRefresh(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	if !monitorsNeedRefresh(0, time.Time{}, now, false) {
		t.Fatal("empty cache must refresh")
	}
	if monitorsNeedRefresh(2, now, now.Add(time.Second), false) {
		t.Fatal("cached monitors must not refresh every frame")
	}
	if !monitorsNeedRefresh(2, now, now.Add(5*time.Second), false) {
		t.Fatal("cache should refresh after 5 seconds")
	}
	if !monitorsNeedRefresh(2, now, now.Add(time.Second), true) {
		t.Fatal("explicit refresh must bypass the cache")
	}
}
