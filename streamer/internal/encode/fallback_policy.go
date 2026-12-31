package encode

import (
	"time"

	"darkhelpdesk/streamer/internal/diag"
)

const (
	levelFailWindow     = 3 * time.Second
	stepDownMinInterval = 2 * time.Second
	levelGrace          = 1500 * time.Millisecond
	stepUpAfter         = 30 * time.Second
)

func (e *fallbackEncoder) now() time.Time {
	if e.clock != nil {
		return e.clock()
	}
	return time.Now()
}

func (e *fallbackEncoder) armLevelLocked() {
	now := e.now()
	e.graceUntil = now.Add(levelGrace)
	e.stableSince = time.Time{}
	e.levelFails = nil
	e.resetAtLevel = false
	e.fails = 0
	e.stallSince = time.Time{}
	e.needKeyframe = true
	e.pendingStepDown = false
	e.recoveryBusy = false
	e.submittedCount = 0
	e.encodedCount = 0
	e.watchStarted = now
	e.lastOutputAt = time.Time{}
}

func (e *fallbackEncoder) recentFailsLocked(now time.Time) int {
	kept := e.levelFails[:0]
	for _, at := range e.levelFails {
		if now.Sub(at) <= levelFailWindow {
			kept = append(kept, at)
		}
	}
	e.levelFails = kept
	return len(kept)
}

func (e *fallbackEncoder) canStepDownLocked(now time.Time) bool {
	if e.usingJPEG {
		return false
	}
	if !e.lastStepAt.IsZero() && now.Sub(e.lastStepAt) < stepDownMinInterval {
		return false
	}
	return true
}

func (e *fallbackEncoder) resetSameLevelLocked(why string) {
	e.resetAtLevel = true
	e.needKeyframe = true
	e.graceUntil = e.now().Add(levelGrace)
	e.recoveryBusy = true
	enc := e.activeH264()
	diag.Printf("ladder same-level reset: %s", why)
	if enc == nil {
		return
	}
	if resetter, ok := enc.(interface{ ResetEncoder() }); ok {
		resetter.ResetEncoder()
	}
	enc.RequestKeyframe()
}

func (e *fallbackEncoder) noteFailureLocked(encoder Encoder, width, height int, src []byte, quality int, why string) (Encoded, error) {
	now := e.now()
	e.fails++
	e.reason = why
	e.fallbackReason = why
	e.levelFails = append(e.levelFails, now)
	fails := e.recentFailsLocked(now)
	diag.Errorf("h264 encode failed consecutive=%d window=%d: %s", e.fails, fails, why)
	e.needKeyframe = true
	if encoder != nil {
		encoder.RequestKeyframe()
	}
	if e.stepUpPending {
		e.noteStepUpResultLocked(false)
		return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
	}
	if !e.resetAtLevel {
		e.resetSameLevelLocked(why)
		return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
	}
	if fails >= 2 || (e.resetAtLevel && fails >= 1) {
		if e.canStepDownLocked(now) {
			return e.stepDownLocked(encoder, width, height, src, quality)
		}
	}
	return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
}

func isPersistentMFTError(why string) bool {
	return containsAny(why, "0x8000ffff", "0x8000FFFF", "E_UNEXPECTED", "ProcessOutput", "ProcessInput")
}

func containsAny(s string, parts ...string) bool {
	for _, part := range parts {
		if len(part) > 0 && (len(s) >= len(part)) {
			for i := 0; i+len(part) <= len(s); i++ {
				if s[i:i+len(part)] == part {
					return true
				}
			}
		}
	}
	return false
}

func (e *fallbackEncoder) stepDownLocked(encoder Encoder, srcW, srcH int, src []byte, quality int) (Encoded, error) {
	now := e.now()
	e.pendingStepDown = false
	if !e.canStepDownLocked(now) {
		return Encoded{Codec: "h264", Buffering: true, Width: srcW, Height: srcH}, nil
	}
	reason := e.reason
	if reason == "" {
		reason = e.fallbackReason
	}
	stepped := false
	if e.zeroCopyOn && !e.zeroCopyFailed && e.ladder.Rung == RungMatchedHWCPU && !e.usingSoftware {
		e.zeroCopyFailed = true
		e.fallbackReason = "zero-copy failed: " + reason
		e.logStepLocked("zero-copy -> GPU-convert+readback", reason)
		SetZeroCopy(encoder, false)
		SetZeroCopy(e.hardware, false)
		stepped = true
	} else if e.gpuConvertOn && !e.gpuConvertOff && e.ladder.Rung == RungMatchedHWCPU && !e.usingSoftware {
		e.gpuConvertOff = true
		e.fallbackReason = "GPU-convert failed: " + reason
		e.logStepLocked("GPU-convert+readback -> CPU convert", reason)
		SetGPUConvert(encoder, false)
		SetGPUConvert(e.hardware, false)
		stepped = true
	} else if !e.usingSoftware && e.ladder.AllowOtherHW && e.otherHW != nil && e.ladder.Rung == RungMatchedHWCPU {
		e.fallbackReason = "matched hardware failed: " + reason
		e.logStepLocked("CPU convert -> other-adapter hardware", reason)
		e.ladder.NoteMatchedHWFailure()
		encoder = e.otherHW
		stepped = true
	} else if e.softwareH264 != nil && !e.usingSoftware {
		e.fallbackReason = "hardware failed: " + reason
		e.logStepLocked("hardware -> Microsoft software H.264", reason)
		if e.ladder.Rung == RungOtherHWCPU {
			e.ladder.NoteOtherHWFailure()
		} else {
			e.ladder.NoteMatchedHWFailure()
			if e.ladder.Rung == RungOtherHWCPU {
				e.ladder.NoteOtherHWFailure()
			}
		}
		e.usingSoftware = true
		e.zeroCopyFailed = true
		prepareSoftwareEncoder(e.softwareH264)
		encoder = e.softwareH264
		stepped = true
	} else if !e.usingJPEG {
		e.usingJPEG = true
		e.zeroCopyFailed = true
		e.ladder.NoteSoftwareFailure(now)
		e.fallbackReason = "software H.264 failed: " + reason
		e.logStepLocked("software H.264 -> JPEG", reason)
		diag.Errorf("encoder=jpeg falling back after software H.264 failed: %s", reason)
		stepped = true
	}
	if !stepped {
		return Encoded{Codec: "h264", Buffering: true, Width: srcW, Height: srcH}, nil
	}
	e.lastStepAt = now
	e.armLevelLocked()
	e.stepUpTried = false
	if e.usingJPEG {
		if len(src) == 0 {
			return Encoded{Codec: "jpeg", Buffering: true, Width: srcW, Height: srcH}, nil
		}
		out, err := e.encodeJPEGLocked(srcW, srcH, src, quality)
		if err == nil && len(out.Bytes) > 0 {
			return e.acceptOutputLocked(out)
		}
		return out, err
	}
	if encoder == nil {
		encoder = e.activeH264()
	}
	if encoder != nil {
		setEncoderLowData(encoder, e.lowData)
		if e.fps > 0 {
			setEncoderFPS(encoder, e.fps)
		}
		if e.bitrateScale > 0 {
			setEncoderBitrateScale(encoder, e.bitrateScale)
		}
		encoder.RequestKeyframe()
	}
	if len(src) == 0 || encoder == nil {
		return Encoded{Codec: "h264", Buffering: true, Width: srcW, Height: srcH}, nil
	}
	// Encode once at the new level. A failure here is recorded, but this event
	// must not cascade into a second step.
	out, err := encoder.Encode(srcW&^1, srcH&^1, src, quality)
	if err == nil && len(out.Bytes) > 0 && !out.Buffering {
		if e.needKeyframe && !packetHasCompleteIDR(out.Bytes) && !out.JPEG {
			return Encoded{Codec: "h264", Buffering: true, Width: srcW, Height: srcH}, nil
		}
		return e.acceptOutputLocked(out)
	}
	if err == nil && (out.Buffering || len(out.Bytes) == 0) {
		return e.noteBufferingLocked(encoder, srcW, srcH, "new level buffering")
	}
	why := "new level encode failed"
	if err != nil {
		why = err.Error()
	}
	e.fails++
	e.reason = why
	e.levelFails = append(e.levelFails, e.now())
	return Encoded{Codec: "h264", Buffering: true, Width: srcW, Height: srcH}, nil
}

func (e *fallbackEncoder) logStepLocked(step, reason string) {
	if e.lastLoggedStep == step {
		return
	}
	e.lastLoggedStep = step
	diag.Printf("ladder step %s: %s", step, reason)
}

func (e *fallbackEncoder) maybeStepUpLocked() {
	if e.usingJPEG || e.stableSince.IsZero() || e.recoveryBusy {
		return
	}
	now := e.now()
	if now.Sub(e.stableSince) < stepUpAfter {
		return
	}
	if e.stepUpTried && (e.stepUpBackoff.IsZero() || now.Before(e.stepUpBackoff)) {
		return
	}
	if !e.atLowerLevelLocked() {
		return
	}
	e.stepUpTried = true
	e.stepUpPending = true
	e.stepUpOneLevelLocked()
	diag.Printf("ladder step-up after 30s stable")
}

func (e *fallbackEncoder) atLowerLevelLocked() bool {
	return e.usingSoftware || e.gpuConvertOff || e.zeroCopyFailed || e.ladder.Rung != RungMatchedHWCPU
}

func (e *fallbackEncoder) stepUpOneLevelLocked() {
	switch {
	case e.usingSoftware:
		e.usingSoftware = false
		e.ladder.Rung = RungMatchedHWCPU
		e.ladder.MatchedFailed = false
	case e.ladder.Rung == RungOtherHWCPU:
		e.ladder.Rung = RungMatchedHWCPU
		e.ladder.MatchedFailed = false
	case e.gpuConvertOff:
		e.gpuConvertOff = false
		if e.gpuConvertOn {
			SetGPUConvert(e.hardware, true)
		}
	case e.zeroCopyFailed:
		e.zeroCopyFailed = false
		if e.zeroCopyOn {
			SetZeroCopy(e.hardware, true)
		}
	}
	e.armLevelLocked()
	e.lastLoggedStep = ""
}

func (e *fallbackEncoder) noteStepUpResultLocked(ok bool) {
	if !e.stepUpPending {
		return
	}
	e.stepUpPending = false
	if ok {
		e.stepUpTried = false
		e.stableSince = e.now()
		return
	}
	e.stepDownLocked(e.activeH264(), 0, 0, nil, 6)
	e.stepUpBackoff = e.now().Add(stepUpAfter)
	e.stepUpTried = true
}

func prepareSoftwareEncoder(enc Encoder) {
	if enc == nil {
		return
	}
	SetZeroCopy(enc, false)
	SetGPUConvert(enc, false)
	if prep, ok := enc.(interface{ PrepareSoftware() }); ok {
		prep.PrepareSoftware()
	}
	enc.RequestKeyframe()
}
