package capture

const (
	idleCaptureHz        = 8
	idleAcquireTimeoutMS = 125
	idleAfterQuietFrames = 8
)

// IdleCaptureHz is the DXGI poll rate used after the desktop stays unchanged.
func IdleCaptureHz() int { return idleCaptureHz }

// IdleAcquireTimeoutMS is the AcquireNextFrame wait while the desktop is idle.
// A newly presented frame returns immediately so capture ramps back to full FPS.
func IdleAcquireTimeoutMS() int { return idleAcquireTimeoutMS }

// StaticCaptureFPS drops the capture loop to 5-10 Hz after a quiet stretch and
// restores the requested FPS as soon as a frame changes.
func StaticCaptureFPS(requested int, quietFrames int, dirty bool) int {
	if requested <= 0 {
		requested = 30
	}
	if dirty || quietFrames < idleAfterQuietFrames {
		return requested
	}
	idle := idleCaptureHz
	if idle > requested {
		return requested
	}
	if idle < 5 {
		return 5
	}
	return idle
}

// AcquireTimeoutForPace is the DXGI wait for the current capture pace.
func AcquireTimeoutForPace(fps int, firstFrame, idle bool) int {
	if firstFrame {
		return AcquireTimeoutMS(fps, true)
	}
	if idle {
		return idleAcquireTimeoutMS
	}
	return AcquireTimeoutMS(fps, false)
}

// NextQuietFrames tracks how long the desktop has been unchanged.
func NextQuietFrames(quiet int, dirty bool) int {
	if dirty {
		return 0
	}
	if quiet < 1_000_000 {
		return quiet + 1
	}
	return quiet
}
