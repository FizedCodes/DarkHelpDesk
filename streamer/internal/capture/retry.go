package capture

import "time"

const dxgiRetryInterval = 4 * time.Second

// DXGIRetryDue reports whether a failed or partial DXGI init should be retried.
func DXGIRetryDue(lastAttempt, now time.Time, monitorCount, lastMonitorCount int) bool {
	if lastAttempt.IsZero() {
		return true
	}
	if monitorCount != lastMonitorCount {
		return true
	}
	return now.Sub(lastAttempt) >= dxgiRetryInterval
}
