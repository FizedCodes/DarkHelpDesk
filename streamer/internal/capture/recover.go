package capture

import "time"

const (
	captureBackoffMin = 50 * time.Millisecond
	captureBackoffMax = 2 * time.Second
	stuckTimeoutProbe = 20
)

// CaptureRecovery tracks per-output ACCESS_LOST / DuplicateOutput recovery.
type CaptureRecovery struct {
	Failures    int
	Backoff     time.Duration
	NextAttempt time.Time
	DeviceLost  bool
	LastHRESULT uint32
	LastError   string
}

// CaptureBackoffMin is the first ACCESS_LOST retry delay.
func CaptureBackoffMin() time.Duration { return captureBackoffMin }

// CaptureBackoffMax is the ACCESS_LOST retry delay cap.
func CaptureBackoffMax() time.Duration { return captureBackoffMax }

// NextCaptureBackoff doubles the delay from 50ms up to 2s.
func NextCaptureBackoff(prev time.Duration) time.Duration {
	if prev <= 0 {
		return captureBackoffMin
	}
	next := prev * 2
	if next > captureBackoffMax {
		return captureBackoffMax
	}
	if next < captureBackoffMin {
		return captureBackoffMin
	}
	return next
}

// NoteFailure records a capture error and schedules the next retry.
func (r *CaptureRecovery) NoteFailure(now time.Time, hr uint32, msg string) time.Duration {
	if r == nil {
		return captureBackoffMin
	}
	r.Failures++
	r.LastHRESULT = hr
	r.LastError = msg
	r.Backoff = NextCaptureBackoff(r.Backoff)
	r.NextAttempt = now.Add(r.Backoff)
	return r.Backoff
}

// Ready reports whether a recovery attempt may run.
func (r *CaptureRecovery) Ready(now time.Time) bool {
	if r == nil || r.NextAttempt.IsZero() {
		return true
	}
	return !now.Before(r.NextAttempt)
}

// OnSuccess clears backoff after the output produces a frame.
func (r *CaptureRecovery) OnSuccess() {
	if r == nil {
		return
	}
	r.Failures = 0
	r.Backoff = 0
	r.NextAttempt = time.Time{}
	r.DeviceLost = false
	r.LastHRESULT = 0
	r.LastError = ""
}

// DeviceRemovedHRESULT is DXGI_ERROR_DEVICE_REMOVED.
const DeviceRemovedHRESULT = 0x887A0005

// AccessLostHRESULT is DXGI_ERROR_ACCESS_LOST.
const AccessLostHRESULT = 0x887A0026

// IsDeviceRemoved reports a removed D3D device that must be recreated.
func IsDeviceRemoved(hr uint32) bool {
	return hr == DeviceRemovedHRESULT || hr == 0x887A0007 // DEVICE_RESET
}

// IsAccessLost reports DXGI duplication invalidation.
func IsAccessLost(hr uint32) bool {
	return hr == AccessLostHRESULT
}

// OutputRect is a desktop rectangle used to detect mode changes.
type OutputRect struct {
	X, Y, Width, Height, Rotation int
}

// OutputsNeedReenumerate reports a desktop rect, resolution, or rotation change.
func OutputsNeedReenumerate(prev, next []OutputRect) bool {
	if len(prev) != len(next) {
		return true
	}
	for i := range prev {
		if prev[i] != next[i] {
			return true
		}
	}
	return false
}

// TextureNeedsRecreate reports an in-place capture size change.
func TextureNeedsRecreate(haveTex bool, oldW, oldH, newW, newH int) bool {
	if newW <= 0 || newH <= 0 {
		return false
	}
	if !haveTex {
		return true
	}
	return oldW != newW || oldH != newH
}

// MonitorPixelsChanged treats DXGI dirty or a pixel-hash mismatch as motion.
func MonitorPixelsChanged(dxgiDirty bool, prev, next []byte, width, height int) bool {
	if dxgiDirty {
		return true
	}
	if len(next) == 0 {
		return false
	}
	if len(prev) == 0 {
		return true
	}
	return FrameChanged(prev, next, width, height)
}

// StuckTimeoutsBeforeProbe is how many DXGI timeouts trigger a GDI pixel probe.
func StuckTimeoutsBeforeProbe() int { return stuckTimeoutProbe }
