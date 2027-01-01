package encode

import (
	"strings"
	"time"

	"darkhelpdesk/streamer/internal/diag"
)

const (
	levelFailWindow     = 3 * time.Second
	stepDownMinInterval = 2 * time.Second
	levelGrace          = 1500 * time.Millisecond
	stepUpAfter         = 30 * time.Second
	keyframeResetEvery  = 5 * time.Second
	hardwareBanAfter    = 2
	otherOpenCap        = 6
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
	e.progressAt = time.Time{}
	e.outputProgress = 0
	e.submittedSinceOutput = 0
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
	e.refreshBlacklistLocked()
	if e.persistedMatchedBan && e.ladder.Rung == RungMatchedHWCPU {
		diag.Printf("ladder skip blacklisted MFT on same-level reset: %s", why)
		e.startupSkipApplied = false
		e.applyStartupBlacklistLocked()
		e.startupSkipApplied = true
		return
	}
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
	e.noteHardwareFailureLocked()
	if e.stepUpPending {
		e.noteStepUpResultLocked(false)
		return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
	}
	if ImmediateFallbackError(why) {
		// ProcessOutput / MFT timeout must not stall the tile. Leave this rung
		// now and encode the same frame on the next working encoder.
		e.resetAtLevel = true
		e.lastStepAt = time.Time{}
		if len(src) > 0 {
			return e.stepDownUntilOutputLocked(encoder, width, height, src, quality)
		}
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

// ImmediateFallbackError is true for encoder faults that must leave the current
// rung on the same frame: ProcessOutput failure, async MFT timeout, E_UNEXPECTED.
func ImmediateFallbackError(why string) bool {
	return isPersistentMFTError(why) || containsAny(why, "timed out waiting for MFT event", "MFT event 601", "QSV skipped for this session")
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

func (e *fallbackEncoder) openOtherHardwareLocked() {
	if e.otherHW != nil || e.captureLUID == 0 || !e.ladder.AllowOtherHW {
		return
	}
	now := e.now()
	if e.otherOpenTries >= otherOpenCap {
		return
	}
	if !e.otherOpenNext.IsZero() && now.Before(e.otherOpenNext) {
		return
	}
	enc, err := openOtherHardware(e.captureLUID, e.captureVendor)
	if err != nil {
		e.otherOpenTries++
		wait := time.Second << (e.otherOpenTries - 1)
		if wait > 30*time.Second {
			wait = 30 * time.Second
		}
		e.otherOpenNext = now.Add(wait)
		diag.Printf("other-adapter NVENC open failed captureLUID=%#x try=%d/%d backoff=%s: %v", e.captureLUID, e.otherOpenTries, otherOpenCap, wait, err)
		return
	}
	e.otherHW = enc
	diag.Printf("encoder path captureLUID=%#x fallback=other-adapter NVENC opened", e.captureLUID)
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
	} else if !e.usingSoftware && e.ladder.AllowOtherHW && e.ladder.Rung == RungMatchedHWCPU {
		if e.otherHW == nil {
			e.openOtherHardwareLocked()
		}
		if e.otherHW != nil && !e.otherBanned {
			e.fallbackReason = friendlyOtherAdapterReason(e.hardware, e.otherHW)
			e.logStepLocked("matched hardware -> other-adapter NVENC (share then readback)", reason)
			e.ladder.NoteMatchedHWFailure()
			encoder = e.otherHW
			stepped = true
		}
	}
	if !stepped && e.ladder.Rung == RungOtherHWCPU && e.shareOn && !e.shareFailed {
		e.shareFailed = true
		e.fallbackReason = "cross-adapter share failed: " + reason
		e.logStepLocked("other-adapter share -> NVENC CPU readback", reason)
		SetCrossAdapterShare(e.otherHW, false)
		encoder = e.otherHW
		stepped = true
	}
	if !stepped && e.softwareH264 != nil && !e.usingSoftware {
		e.fallbackReason = "Hardware encoder failed – using software"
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
	} else if !stepped && !e.usingJPEG {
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

func (e *fallbackEncoder) stepDownUntilOutputLocked(encoder Encoder, srcW, srcH int, src []byte, quality int) (Encoded, error) {
	var last Encoded
	for step := 0; step < 7; step++ {
		e.lastStepAt = time.Time{}
		out, err := e.stepDownLocked(encoder, srcW, srcH, src, quality)
		last = out
		if err != nil {
			return out, err
		}
		if len(out.Bytes) > 0 && !out.Buffering {
			return out, nil
		}
		if e.usingJPEG {
			break
		}
		encoder = e.activeH264()
	}
	if last.Codec == "" {
		last = Encoded{Codec: "h264", Buffering: true, Width: srcW, Height: srcH}
	}
	return last, nil
}

func (e *fallbackEncoder) logStepLocked(step, reason string) {
	if e.lastLoggedStep == step {
		return
	}
	e.lastLoggedStep = step
	diag.Printf("ladder step %s: %s", step, reason)
}

func (e *fallbackEncoder) maybeStepUpLocked() {
	if e.usingJPEG || e.stableSince.IsZero() || e.recoveryBusy || e.stepUpStopped {
		return
	}
	now := e.now()
	wait := stepUpAfter
	if e.stepUpAttempts > 0 {
		wait = stepUpBackoff(e.stepUpAttempts)
	}
	if wait <= 0 {
		e.stepUpStopped = true
		return
	}
	if now.Sub(e.stableSince) < wait {
		return
	}
	if !e.stepUpBackoff.IsZero() && now.Before(e.stepUpBackoff) {
		return
	}
	if !e.atLowerLevelLocked() {
		return
	}
	if !e.stepUpOneLevelLocked() {
		return
	}
	e.stepUpTried = true
	e.stepUpPending = true
	diag.Printf("ladder step-up attempt=%d", e.stepUpAttempts+1)
}

func stepUpBackoff(failedAttempts int) time.Duration {
	switch failedAttempts {
	case 1:
		return 2 * time.Minute
	case 2:
		return 8 * time.Minute
	default:
		return 0
	}
}

func (e *fallbackEncoder) atLowerLevelLocked() bool {
	return e.usingSoftware || e.gpuConvertOff || e.zeroCopyFailed || e.ladder.Rung != RungMatchedHWCPU
}

func (e *fallbackEncoder) stepUpOneLevelLocked() bool {
	switch {
	case e.usingSoftware:
		if e.ladder.AllowOtherHW && e.otherHW != nil && !e.otherBanned {
			e.usingSoftware = false
			e.ladder.Rung = RungOtherHWCPU
			e.ladder.OtherFailed = false
			releaseSoftwareBuffers(e.softwareH264)
		} else if !e.matchedBanned {
			e.usingSoftware = false
			e.ladder.Rung = RungMatchedHWCPU
			e.ladder.MatchedFailed = false
			releaseSoftwareBuffers(e.softwareH264)
		} else {
			return false
		}
	case e.ladder.Rung == RungOtherHWCPU:
		if e.matchedBanned {
			return false
		}
		e.ladder.Rung = RungMatchedHWCPU
		e.ladder.MatchedFailed = false
	case e.gpuConvertOff:
		if e.matchedBanned {
			return false
		}
		e.gpuConvertOff = false
		if e.gpuConvertOn {
			SetGPUConvert(e.hardware, true)
		}
	case e.zeroCopyFailed:
		if e.matchedBanned {
			return false
		}
		e.zeroCopyFailed = false
		if e.zeroCopyOn {
			SetZeroCopy(e.hardware, true)
		}
	default:
		return false
	}
	e.armLevelLocked()
	e.lastLoggedStep = ""
	return true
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
	e.stepUpAttempts++
	wait := stepUpBackoff(e.stepUpAttempts)
	if wait <= 0 {
		e.stepUpStopped = true
		diag.Printf("ladder step-up stopped after %d failed attempts", e.stepUpAttempts)
	} else {
		e.stepUpBackoff = e.now().Add(wait)
	}
	e.stepUpTried = true
	e.stableSince = e.now()
}

func (e *fallbackEncoder) noteOutputProgressLocked() {
	e.outputProgress++
	e.progressAt = e.now()
	e.submittedSinceOutput = 0
}

func (e *fallbackEncoder) noteHardwareFailureLocked() {
	if e.usingSoftware || e.usingJPEG {
		return
	}
	if e.ladder.Rung == RungOtherHWCPU {
		e.otherHWFails++
		if e.otherHWFails >= hardwareBanAfter {
			e.otherBanned = true
			id := encoderIdentity(e.otherHW)
			diag.Printf("ladder blacklist other-adapter hardware after %d failures captureLUID=%#x encoderLUID=%#x clsid=%s mode=crossAdapter", e.otherHWFails, e.captureLUID, id.LUID, id.CLSID)
			RememberCrossAdapter(e.captureLUID, id)
		}
		return
	}
	e.matchedHWFails++
	if e.matchedHWFails >= hardwareBanAfter {
		e.matchedBanned = true
		id := encoderIdentity(e.hardware)
		diag.Printf("ladder blacklist matched hardware after %d failures captureLUID=%#x encoderLUID=%#x clsid=%s", e.matchedHWFails, e.captureLUID, id.LUID, id.CLSID)
		RememberBlacklist(id.LUID, id)
	}
}

func (e *fallbackEncoder) repairKeyframeLocked(encoder Encoder, out Encoded) Encoded {
	if out.JPEG || packetHasCompleteIDR(out.Bytes) {
		return out
	}
	annex := annexFromPacket(out.Bytes)
	if !AnnexBIsKeyframe(annex) {
		return out
	}
	sps, pps := parameterSetsOf(encoder)
	if len(sps) == 0 || len(pps) == 0 {
		sps, pps = e.cachedSPS, e.cachedPPS
	} else {
		e.cachedSPS, e.cachedPPS = sps, pps
	}
	fixed := PrependAnnexBParameterSets(annex, sps, pps)
	if !AnnexBHasIDRWithParameterSets(fixed) {
		return out
	}
	if startsWithAnnexB(out.Bytes) {
		out.Bytes = fixed
		return out
	}
	if len(out.Bytes) >= 9 {
		packet := append([]byte(nil), out.Bytes[:9]...)
		packet[0] = 1
		out.Bytes = append(packet, fixed...)
	}
	return out
}

func parameterSetsOf(encoder Encoder) ([]byte, []byte) {
	if reporter, ok := encoder.(interface{ ParameterSets() ([]byte, []byte) }); ok {
		return reporter.ParameterSets()
	}
	return nil, nil
}

func (e *fallbackEncoder) noteMissingKeyframeLocked(encoder Encoder, width, height int) (Encoded, error) {
	// A delta while waiting for an IDR is not an encoder failure.
	e.needKeyframe = true
	_ = encoder
	return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
}

func (e *fallbackEncoder) rememberParameterSetsLocked(encoder Encoder, packet []byte) {
	if sps, pps := AnnexBParameterSets(annexFromPacket(packet)); len(sps) > 0 && len(pps) > 0 {
		e.cachedSPS, e.cachedPPS = sps, pps
		return
	}
	if sps, pps := parameterSetsOf(encoder); len(sps) > 0 && len(pps) > 0 {
		e.cachedSPS, e.cachedPPS = sps, pps
	}
}

func (e *fallbackEncoder) noteFormatLocked(width, height int) {
	if e.cacheWidth != 0 && (e.cacheWidth != width || e.cacheHeight != height) {
		e.cachedSPS, e.cachedPPS = nil, nil
	}
	e.cacheWidth, e.cacheHeight = width, height
}

func (e *fallbackEncoder) refreshBlacklistLocked() {
	id := encoderIdentity(e.hardware)
	luid := id.LUID
	if luid == 0 {
		luid = e.captureLUID
	}
	if luid != 0 && (Blacklisted(luid, id.CLSID, id.Driver) || (id.CLSID == "" && BlacklistedLUID(luid, id.Driver))) {
		e.matchedBanned = true
		e.persistedMatchedBan = true
	}
	if e.captureLUID != 0 && BlacklistedLUID(e.captureLUID, "") && (id.LUID == 0 || id.LUID == e.captureLUID) {
		e.matchedBanned = true
		e.persistedMatchedBan = true
	}
	if e.otherHW != nil {
		other := encoderIdentity(e.otherHW)
		otherLUID := other.LUID
		if otherLUID != 0 && CrossAdapterBlacklisted(e.captureLUID, otherLUID, other.CLSID, other.Driver) {
			e.otherBanned = true
			e.persistedOtherBan = true
		}
	}
}

func (e *fallbackEncoder) applyStartupBlacklistOnceLocked() {
	if e.startupSkipApplied {
		return
	}
	e.refreshBlacklistLocked()
	if e.persistedMatchedBan || e.persistedOtherBan {
		e.applyStartupBlacklistLocked()
	}
	if e.captureLUID != 0 || e.persistedMatchedBan || e.persistedOtherBan {
		e.startupSkipApplied = true
	}
}

func (e *fallbackEncoder) applyStartupBlacklistLocked() {
	if e.usingJPEG {
		return
	}
	if e.persistedOtherBan && e.ladder.Rung == RungOtherHWCPU {
		diag.Printf("ladder skip blacklisted other-adapter hardware")
		e.ladder.NoteOtherHWFailure()
		if e.softwareH264 != nil {
			e.usingSoftware = true
			prepareSoftwareEncoder(e.softwareH264)
		}
	}
	matchedUnavailable := e.persistedMatchedBan || e.matchedBanned || encoderPathSoftware(e.hardware)
	if !matchedUnavailable || e.ladder.Rung != RungMatchedHWCPU || e.usingSoftware {
		e.promoteOtherAdapterLocked()
		return
	}
	diag.Printf("ladder skip matched hardware captureLUID=%#x banned=%v software=%v", e.captureLUID, e.persistedMatchedBan, encoderPathSoftware(e.hardware))
	e.ladder.NoteMatchedHWFailure()
	e.zeroCopyFailed = true
	e.gpuConvertOff = true
	if e.otherHW == nil {
		e.openOtherHardwareLocked()
	}
	if e.ladder.AllowOtherHW && e.otherHW != nil && !e.otherBanned {
		e.usingSoftware = false
		diag.Printf("ladder step matched -> other-adapter NVENC share/readback")
		return
	}
	if e.softwareH264 != nil {
		if e.ladder.Rung == RungOtherHWCPU {
			e.ladder.NoteOtherHWFailure()
		}
		e.usingSoftware = true
		prepareSoftwareEncoder(e.softwareH264)
	}
}

func friendlyOtherAdapterReason(matched, other Encoder) string {
	from := "Quick Sync"
	if matched != nil {
		if reporter, ok := matched.(PathReporter); ok {
			path := reporter.Path()
			if path != "" && path != "QSV" && !strings.Contains(strings.ToLower(path), "intel") && !strings.Contains(strings.ToLower(path), "quick") {
				from = "Matched encoder"
			}
		}
	}
	to := "NVIDIA"
	if other != nil {
		if reporter, ok := other.(PathReporter); ok && reporter.Path() != "" && reporter.Path() != "NVENC" {
			to = reporter.Path()
		}
	}
	if from == "Quick Sync" {
		return "Quick Sync unavailable – using " + to
	}
	return from + " unavailable – using " + to
}

func encoderPathSoftware(enc Encoder) bool {
	if enc == nil {
		return true
	}
	if reporter, ok := enc.(PathReporter); ok {
		path := reporter.Path()
		return path == "SW" || path == "software" || path == "JPEG"
	}
	return false
}

func (e *fallbackEncoder) promoteOtherAdapterLocked() {
	if e.usingJPEG || e.usingSoftware {
		return
	}
	if e.ladder.Rung != RungMatchedHWCPU {
		return
	}
	if !(e.persistedMatchedBan || e.matchedBanned || encoderPathSoftware(e.hardware)) {
		return
	}
	if e.otherHW == nil {
		e.openOtherHardwareLocked()
	}
	if !e.ladder.AllowOtherHW || e.otherHW == nil || e.otherBanned {
		return
	}
	e.ladder.NoteMatchedHWFailure()
	e.zeroCopyFailed = true
	e.gpuConvertOff = true
	e.usingSoftware = false
	diag.Printf("ladder promote other-adapter hardware captureLUID=%#x", e.captureLUID)
}

func releaseSoftwareBuffers(enc Encoder) {
	if enc == nil {
		return
	}
	if releaser, ok := enc.(interface{ ReleaseBuffers() }); ok {
		releaser.ReleaseBuffers()
	}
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
