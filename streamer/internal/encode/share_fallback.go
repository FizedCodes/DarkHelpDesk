package encode

import "time"

const (
	shareFPSWindow     = 2 * time.Second
	shareMinMotionFPS  = 15
	shareFallbackSlack = 0.5
)

// ShareBelowReadback reports whether the shared GPU path should yield to NVENC readback.
func ShareBelowReadback(shareFPS, readbackFPS float64, motion bool) bool {
	if !motion {
		return false
	}
	if shareFPS <= 0 {
		return false
	}
	if readbackFPS > 0 {
		return shareFPS+shareFallbackSlack < readbackFPS
	}
	return shareFPS < shareMinMotionFPS
}

func (e *fallbackEncoder) SetMotionActive(active bool) {
	e.mu.Lock()
	e.motionActive = active
	e.mu.Unlock()
}

func (e *fallbackEncoder) noteShareOrReadbackFPSLocked() {
	now := e.now()
	if e.ladder.Rung == RungOtherHWCPU && e.shareOn && !e.shareFailed {
		if e.shareWindowAt.IsZero() {
			e.shareWindowAt = now
		}
		e.shareFrames++
		if now.Sub(e.shareWindowAt) >= shareFPSWindow {
			e.shareFPS = float64(e.shareFrames) / now.Sub(e.shareWindowAt).Seconds()
			e.shareFrames = 0
			e.shareWindowAt = now
		}
		return
	}
	if e.ladder.Rung == RungOtherHWCPU && e.shareFailed {
		if e.readbackWindowAt.IsZero() {
			e.readbackWindowAt = now
		}
		e.readbackFrames++
		if now.Sub(e.readbackWindowAt) >= shareFPSWindow {
			e.readbackFPS = float64(e.readbackFrames) / now.Sub(e.readbackWindowAt).Seconds()
			e.readbackFrames = 0
			e.readbackWindowAt = now
		}
	}
}

func (e *fallbackEncoder) maybeShareReadbackFallbackLocked() {
	if !e.shareOn || e.shareFailed || e.ladder.Rung != RungOtherHWCPU {
		return
	}
	if !ShareBelowReadback(e.shareFPS, e.readbackFPS, e.motionActive) {
		return
	}
	e.shareFailed = true
	e.fallbackReason = "cross-adapter share FPS below NVENC readback"
	e.logStepLocked("other-adapter share -> NVENC CPU readback", e.fallbackReason)
	SetCrossAdapterShare(e.otherHW, false)
}

// ShareFailed reports whether this monitor left the GPU share path.
func (e *fallbackEncoder) ShareFailed() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.shareFailed
}

// SetMotionActive marks whether the monitor currently has motion.
func SetMotionActive(enc Encoder, active bool) {
	if setter, ok := enc.(interface{ SetMotionActive(bool) }); ok {
		setter.SetMotionActive(active)
	}
}
