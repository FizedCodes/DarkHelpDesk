package encode

import (
	"bytes"
	"image"
	"image/jpeg"
	"sync"
	"time"

	"darkhelpdesk/streamer/internal/diag"
)

type Encoded struct {
	Codec     string
	Bytes     []byte
	Width     int
	Height    int
	JPEG      bool
	Buffering bool
}

var errNeedMoreInput = errString("h264 buffering")

type Encoder interface {
	Encode(width, height int, bgra []byte, quality int) (Encoded, error)
	RequestKeyframe()
	Codec() string
	Close()
}

type lowDataSetter interface {
	SetLowData(bool)
}

type fpsSetter interface {
	SetFPS(int)
}

type bitrateScaleSetter interface {
	SetBitrateScale(float64)
}

type fallbackResetter interface {
	ResetFallback()
}

type adapterBinder interface {
	BindAdapter(uint64, uint32)
}

// BindAdapter selects the hardware encoder on the capture adapter LUID.
func BindAdapter(enc Encoder, luid uint64, vendor uint32) {
	if binder, ok := enc.(adapterBinder); ok {
		binder.BindAdapter(luid, vendor)
	}
}

func setEncoderLowData(enc Encoder, lowData bool) {
	if setter, ok := enc.(lowDataSetter); ok {
		setter.SetLowData(lowData)
	}
}

func setEncoderFPS(enc Encoder, fps int) {
	if setter, ok := enc.(fpsSetter); ok {
		setter.SetFPS(fps)
	}
}

func SetBitrateScale(enc Encoder, scale float64) {
	if setter, ok := enc.(bitrateScaleSetter); ok {
		setter.SetBitrateScale(scale)
	}
}

func ResetFallback(enc Encoder) {
	if resetter, ok := enc.(fallbackResetter); ok {
		resetter.ResetFallback()
	}
}

// UseSoftwareH264 reports whether a previous hardware async MFT timeout should
// keep later monitor, quality, and FPS reconfigurations on software H.264.
func UseSoftwareH264(hwFailed bool) bool {
	return hwFailed
}

func Open() Encoder {
	if enc, err := openHardware(); err == nil && enc != nil {
		diag.Printf("opened H.264 encoder codec=%s", enc.Codec())
		sw, swErr := openSoftwareH264Encoder()
		if swErr != nil {
			diag.Printf("software H.264 encoder unavailable: %v", swErr)
		}
		return &fallbackEncoder{hardware: enc, softwareH264: sw, software: jpegEncoder{}}
	} else if err != nil {
		diag.Printf("encoder=jpeg H.264 encoder unavailable: %v", err)
	}
	diag.Printf("encoder=jpeg")
	return jpegEncoder{}
}

func JPEG() Encoder { return jpegEncoder{} }

const jpegFallbackAfter = 8
const hardwareFallbackAfter = 2

type fallbackEncoder struct {
	mu                   sync.Mutex
	hardware             Encoder
	softwareH264         Encoder
	software             jpegEncoder
	fails                int
	reason               string
	usingSoftware        bool
	usingJPEG            bool
	lowData              bool
	fps                  int
	bitrateScale         float64
	h264MaxWidth         int
	scaleBuf             []byte
	ladder               EncoderLadder
	otherHW              Encoder
	captureLUID          uint64
	captureVendor        uint32
	hwName               string
	fallbackReason       string
	lastOutputAt         time.Time
	stallSince           time.Time
	zeroCopyFailed       bool
	gpuConvertOff        bool
	needKeyframe         bool
	pendingStepDown      bool
	capturedCount        uint64
	encodedCount         uint64
	watchStarted         time.Time
	zeroCopyOn           bool
	gpuConvertOn         bool
	levelFails           []time.Time
	resetAtLevel         bool
	lastStepAt           time.Time
	graceUntil           time.Time
	stableSince          time.Time
	stepUpTried          bool
	stepUpBackoff        time.Time
	recoveryBusy         bool
	submittedCount       uint64
	lastLoggedStep       string
	clock                func() time.Time
	stepUpPending        bool
	outputProgress       uint64
	progressAt           time.Time
	lastKeyReset         time.Time
	matchedHWFails       int
	otherHWFails         int
	otherOpenTries       int
	otherOpenNext        time.Time
	matchedBanned        bool
	otherBanned          bool
	stepUpAttempts       int
	stepUpStopped        bool
	submittedSinceOutput uint64
	cachedSPS            []byte
	cachedPPS            []byte
	cacheWidth           int
	cacheHeight          int
	startupSkipApplied   bool
	persistedMatchedBan  bool
	persistedOtherBan    bool
	shareOn              bool
	shareFailed          bool
	shareFrames          int
	shareWindowAt        time.Time
	readbackFrames       int
	readbackWindowAt     time.Time
	shareFPS             float64
	readbackFPS          float64
	motionActive         bool
}

func (e *fallbackEncoder) SetLowData(lowData bool) {
	e.mu.Lock()
	e.lowData = lowData
	e.mu.Unlock()
	setEncoderLowData(e.hardware, lowData)
	setEncoderLowData(e.softwareH264, lowData)
}

func (e *fallbackEncoder) SetFPS(fps int) {
	fps = ClampFPS(fps)
	e.mu.Lock()
	e.fps = fps
	e.mu.Unlock()
	setEncoderFPS(e.hardware, fps)
	setEncoderFPS(e.softwareH264, fps)
}

func (e *fallbackEncoder) SetBitrateScale(scale float64) {
	if scale <= 0 {
		scale = 1
	}
	e.mu.Lock()
	e.bitrateScale = scale
	e.mu.Unlock()
	setEncoderBitrateScale(e.hardware, scale)
	setEncoderBitrateScale(e.softwareH264, scale)
}

func (e *fallbackEncoder) SetGPUConvert(enabled bool) {
	e.mu.Lock()
	e.gpuConvertOn = enabled
	if !enabled {
		e.gpuConvertOff = true
	}
	if e.gpuConvertOff {
		enabled = false
	}
	e.mu.Unlock()
	SetGPUConvert(e.hardware, enabled)
	SetGPUConvert(e.otherHW, enabled)
	SetGPUConvert(e.softwareH264, enabled)
}

func (e *fallbackEncoder) SetCrossAdapterShare(enabled bool) {
	e.mu.Lock()
	e.shareOn = enabled
	if !enabled {
		e.shareFailed = true
	}
	e.mu.Unlock()
	SetCrossAdapterShare(e.hardware, enabled)
	SetCrossAdapterShare(e.otherHW, enabled)
}

func (e *fallbackEncoder) LastShareNs() int64 {
	e.mu.Lock()
	enc := e.activeH264()
	e.mu.Unlock()
	return EncoderShareNs(enc)
}

func (e *fallbackEncoder) SetZeroCopy(enabled bool) {
	e.mu.Lock()
	e.zeroCopyOn = enabled
	if e.zeroCopyFailed {
		enabled = false
	}
	e.mu.Unlock()
	SetZeroCopy(e.hardware, enabled)
	SetZeroCopy(e.otherHW, enabled)
	SetZeroCopy(e.softwareH264, enabled)
}

func (e *fallbackEncoder) EncodeCaptured(width, height int, bgra []byte, texture, device uintptr, quality int, needScale bool) (Encoded, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.maybeRetryH264Locked()
	e.maybeStepUpLocked()
	e.applyStartupBlacklistOnceLocked()
	e.promoteOtherAdapterLocked()
	e.maybeShareReadbackFallbackLocked()
	sharePath := e.shareOn && !e.shareFailed && e.ladder.Rung == RungOtherHWCPU
	if (e.zeroCopyFailed || e.usingSoftware || e.usingJPEG || !e.zeroCopyOn) && !sharePath {
		texture, device = 0, 0
	}
	e.noteFormatLocked(width, height)
	encoder := e.activeH264()
	if e.pendingStepDown && encoder != nil && len(bgra) > 0 {
		return e.stepDownLocked(encoder, width, height, bgra, quality)
	}
	if encoder != nil && !e.usingJPEG {
		if captured, ok := encoder.(interface {
			EncodeCaptured(int, int, []byte, uintptr, uintptr, int, bool) (Encoded, error)
		}); ok && texture != 0 && device != 0 && !needScale && !e.usingSoftware {
			out, err := captured.EncodeCaptured(width, height, bgra, texture, device, quality, needScale)
			if err == nil && len(out.Bytes) > 0 && !out.Buffering {
				e.noteOutputProgressLocked()
				e.rememberParameterSetsLocked(encoder, out.Bytes)
				out = e.repairKeyframeLocked(encoder, out)
				if out.JPEG || !e.forceKeyPendingLocked() || packetHasCompleteIDR(out.Bytes) {
					accepted, accErr := e.acceptOutputLocked(out)
					if accErr == nil && !accepted.Buffering {
						return accepted, nil
					}
				}
				return e.noteMissingKeyframeLocked(encoder, width, height)
			}
			if err == nil && (out.Buffering || len(out.Bytes) == 0) {
				return e.noteBufferingLocked(encoder, width, height, "zero-copy buffering")
			}
			if sharePath {
				e.shareFailed = true
				e.fallbackReason = "cross-adapter share failed"
				if err != nil {
					e.fallbackReason = "cross-adapter share failed: " + err.Error()
				}
				diag.Printf("ladder step other-adapter share -> NVENC CPU readback: %s", e.fallbackReason)
				SetCrossAdapterShare(encoder, false)
				if len(bgra) == 0 {
					return Encoded{}, err
				}
				return e.encodeH264Locked(encoder, width, height, bgra, quality, true)
			}
			why := "zero-copy encode failed"
			if err != nil {
				why = err.Error()
			}
			// A zero-copy timeout must not stall the tile. Leave zero-copy now,
			// reopen the MFT, and encode this frame on the CPU-copy path.
			e.zeroCopyFailed = true
			e.fallbackReason = "zero-copy failed: " + why
			e.reason = e.fallbackReason
			SetZeroCopy(encoder, false)
			SetZeroCopy(e.hardware, false)
			if resetter, ok := encoder.(interface{ ResetEncoder() }); ok {
				resetter.ResetEncoder()
			}
			diag.Printf("zero-copy failed, falling back to CPU copy: %s", why)
			if len(bgra) == 0 {
				return e.noteFailureLocked(encoder, width, height, bgra, quality, e.fallbackReason)
			}
			return e.encodeH264Locked(encoder, width, height, bgra, quality, true)
		}
		if len(bgra) == 0 {
			return e.noteFailureLocked(encoder, width, height, bgra, quality, "CPU frame unavailable")
		}
		return e.encodeH264Locked(encoder, width, height, bgra, quality, true)
	}
	if len(bgra) == 0 {
		return Encoded{}, errInvalidFrame
	}
	return e.encodeJPEGLocked(width, height, bgra, quality)
}

func startsWithAnnexB(packet []byte) bool {
	if len(packet) >= 4 && packet[0] == 0 && packet[1] == 0 && packet[2] == 0 && packet[3] == 1 {
		return true
	}
	return len(packet) >= 3 && packet[0] == 0 && packet[1] == 0 && packet[2] == 1
}

func annexFromPacket(packet []byte) []byte {
	if startsWithAnnexB(packet) {
		return packet
	}
	if len(packet) >= 10 && (packet[0] == 0 || packet[0] == 1) && startsWithAnnexB(packet[9:]) {
		return packet[9:]
	}
	return packet
}

func packetHasCompleteIDR(packet []byte) bool {
	return AnnexBHasIDRWithParameterSets(annexFromPacket(packet))
}

// PacketHasCompleteIDR reports whether an encoded H.264 packet is a real IDR
// with SPS and PPS in-band.
func PacketHasCompleteIDR(packet []byte) bool {
	return packetHasCompleteIDR(packet)
}

func (e *fallbackEncoder) forceKeyPendingLocked() bool {
	return e.needKeyframe
}

func (e *fallbackEncoder) acceptOutputLocked(out Encoded) (Encoded, error) {
	if !out.JPEG && e.needKeyframe && !packetHasCompleteIDR(out.Bytes) {
		return Encoded{Codec: out.Codec, Buffering: true, Width: out.Width, Height: out.Height}, nil
	}
	e.fails = 0
	e.reason = ""
	e.lastOutputAt = e.now()
	e.stallSince = time.Time{}
	e.encodedCount++
	e.noteShareOrReadbackFPSLocked()
	e.noteOutputProgressLocked()
	if e.ladder.Rung == RungMatchedHWCPU && !e.usingSoftware && !e.matchedBanned {
		e.matchedHWFails = 0
	}
	if e.ladder.Rung == RungOtherHWCPU && !e.otherBanned {
		e.otherHWFails = 0
	}
	e.levelFails = nil
	e.resetAtLevel = false
	if e.stableSince.IsZero() {
		e.stableSince = e.now()
	}
	if packetHasCompleteIDR(out.Bytes) || out.JPEG {
		e.needKeyframe = false
	}
	e.recoveryBusy = false
	e.noteStepUpResultLocked(true)
	return out, nil
}

func (e *fallbackEncoder) noteBufferingLocked(encoder Encoder, width, height int, why string) (Encoded, error) {
	// Buffering must not reset the consecutive-failure count. Warm-up frames
	// are expected while a new MFT fills its pipeline.
	if e.stallSince.IsZero() {
		e.stallSince = e.now()
	}
	_ = encoder
	_ = why
	return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
}

func (e *fallbackEncoder) shouldStepDownLocked() bool {
	return !e.usingJPEG && ConsecutiveHardwareFallback(e.fails, hardwareFallbackAfter)
}

func (e *fallbackEncoder) keyframeRequiredLocked(encoder Encoder) bool {
	_ = encoder
	return e.needKeyframe
}

func (e *fallbackEncoder) ConvertPath() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.convertPathLocked()
}

func (e *fallbackEncoder) convertPathLocked() string {
	if e.usingJPEG || e.usingSoftware || e.ladder.Rung == RungSoftware || e.ladder.Rung == RungJPEG {
		return "CPU"
	}
	if e.ladder.Rung == RungOtherHWCPU {
		if e.shareOn && !e.shareFailed {
			if path := EncoderConvertPath(e.otherHW); path != "" && path != "CPU" {
				return path
			}
		}
		return "CPU"
	}
	if e.gpuConvertOff || !e.gpuConvertOn {
		return "CPU"
	}
	if e.zeroCopyFailed || !e.zeroCopyOn {
		path := EncoderConvertPath(e.activeH264())
		if path == ConvertGPUZeroCopy || path == "GPU" {
			return "GPU"
		}
		if path == "" {
			return "CPU"
		}
		return path
	}
	return EncoderConvertPath(e.activeH264())
}

func (e *fallbackEncoder) LastConvertNs() int64 {
	e.mu.Lock()
	enc := e.activeH264()
	e.mu.Unlock()
	return EncoderConvertNs(enc)
}

func (e *fallbackEncoder) BindAdapter(luid uint64, vendor uint32) {
	e.mu.Lock()
	changed := e.captureLUID != luid || e.captureVendor != vendor
	e.captureLUID = luid
	e.captureVendor = vendor
	// A live zero-copy timeout stays latched. Rebinding must not retry it.
	if changed && luid != 0 && !e.zeroCopyFailed {
		e.usingSoftware = false
		e.usingJPEG = false
		e.ladder.Rung = RungMatchedHWCPU
		e.ladder.MatchedFailed = false
		e.fallbackReason = ""
		e.reason = ""
	}
	e.mu.Unlock()
	BindAdapter(e.hardware, luid, vendor)
	e.mu.Lock()
	e.startupSkipApplied = false
	e.refreshBlacklistLocked()
	e.mu.Unlock()
}

func (e *fallbackEncoder) SetAllowOtherHW(allow bool) {
	e.mu.Lock()
	e.ladder.AllowOtherHW = allow
	needOpen := allow && e.otherHW == nil && e.captureLUID != 0
	luid, vendor := e.captureLUID, e.captureVendor
	if !needOpen {
		e.refreshBlacklistLocked()
		e.applyStartupBlacklistOnceLocked()
		e.mu.Unlock()
		return
	}
	e.mu.Unlock()
	enc, err := openOtherHardware(luid, vendor)
	if err != nil {
		diag.Printf("other-adapter NVENC open failed captureLUID=%#x: %v", luid, err)
		return
	}
	e.mu.Lock()
	if e.otherHW == nil {
		e.otherHW = enc
	} else {
		enc.Close()
	}
	e.refreshBlacklistLocked()
	e.applyStartupBlacklistOnceLocked()
	e.mu.Unlock()
}

func (e *fallbackEncoder) TargetBitrate() int {
	e.mu.Lock()
	enc := e.activeH264()
	e.mu.Unlock()
	if reporter, ok := enc.(interface{ TargetBitrate() int }); ok {
		return reporter.TargetBitrate()
	}
	return 0
}

func (e *fallbackEncoder) Path() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.usingJPEG || e.ladder.Rung == RungJPEG {
		return "JPEG"
	}
	if e.usingSoftware || e.ladder.Rung == RungSoftware {
		return "SW"
	}
	if e.ladder.Rung == RungOtherHWCPU && e.otherHW != nil {
		if reporter, ok := e.otherHW.(PathReporter); ok {
			if path := reporter.Path(); path != "" && path != PendingPath {
				return path
			}
		}
		return e.ladder.PathLabel(e.hwName)
	}
	if reporter, ok := e.hardware.(PathReporter); ok {
		if path := reporter.Path(); path != "" && path != PendingPath {
			return path
		}
	}
	if e.hwName != "" {
		return e.ladder.PathLabel(e.hwName)
	}
	if e.encodedCount > 0 {
		return e.ladder.PathLabel(e.hwName)
	}
	return e.ladder.PathLabel(e.hwName)
}

func (e *fallbackEncoder) maybeRetryH264Locked() {
	if !e.usingJPEG {
		return
	}
	if e.ladder.ShouldRetryH264(time.Now()) {
		diag.Printf("retrying hardware after software fallback")
		e.ladder.BeginH264Retry()
		e.usingJPEG = false
		e.usingSoftware = e.ladder.Rung == RungSoftware
		e.fails = 0
		if e.hardware != nil {
			e.hardware.RequestKeyframe()
		}
	}
}

func (e *fallbackEncoder) ResetFallback() {
	e.mu.Lock()
	e.usingJPEG = false
	e.fails = 0
	e.reason = ""
	e.h264MaxWidth = 0
	e.ladder.Reset()
	e.fallbackReason = ""
	e.zeroCopyFailed = false
	e.gpuConvertOff = false
	e.needKeyframe = true
	e.pendingStepDown = false
	e.stallSince = time.Time{}
	e.mu.Unlock()
	if e.hardware != nil {
		e.hardware.RequestKeyframe()
	}
	if e.softwareH264 != nil {
		e.softwareH264.RequestKeyframe()
	}
}

func setEncoderBitrateScale(enc Encoder, scale float64) {
	if setter, ok := enc.(bitrateScaleSetter); ok {
		setter.SetBitrateScale(scale)
	}
}

func (e *fallbackEncoder) capH264Frame(width, height int, bgra []byte) (int, int, []byte) {
	maxW := e.h264MaxWidth
	if maxW <= 0 || width <= maxW || width <= 0 || height <= 0 {
		return width, height, bgra
	}
	dstW := maxW
	dstH := height * dstW / width
	dstW &^= 1
	dstH &^= 1
	if dstW < 2 {
		dstW = 2
	}
	if dstH < 2 {
		dstH = 2
	}
	e.scaleBuf = ScaleBGRAInto(e.scaleBuf, width, height, dstW, dstH, bgra)
	return dstW, dstH, e.scaleBuf
}

func (e *fallbackEncoder) activeH264() Encoder {
	if e.ladder.Rung == RungOtherHWCPU && e.otherHW != nil {
		return e.otherHW
	}
	if e.usingSoftware && e.softwareH264 != nil {
		return e.softwareH264
	}
	return e.hardware
}

func (e *fallbackEncoder) encodeJPEGLocked(width, height int, bgra []byte, quality int) (Encoded, error) {
	quality = CapJPEGQuality(quality)
	if width > jpegFallbackMaxW {
		dstW := jpegFallbackMaxW
		dstH := height * dstW / width
		dstW &^= 1
		dstH &^= 1
		if dstW < 2 {
			dstW = 2
		}
		if dstH < 2 {
			dstH = 2
		}
		e.scaleBuf = ScaleBGRAInto(e.scaleBuf, width, height, dstW, dstH, bgra)
		width, height, bgra = dstW, dstH, e.scaleBuf
	}
	return e.software.Encode(width, height, bgra, quality)
}

func (e *fallbackEncoder) Encode(width, height int, bgra []byte, quality int) (Encoded, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.maybeRetryH264Locked()
	e.maybeStepUpLocked()
	e.applyStartupBlacklistOnceLocked()
	e.promoteOtherAdapterLocked()
	encoder := e.activeH264()
	if encoder != nil && !e.usingJPEG {
		return e.encodeH264Locked(encoder, width, height, bgra, quality, true)
	}
	out, err := e.encodeJPEGLocked(width, height, bgra, quality)
	if err == nil && len(out.Bytes) > 0 {
		return e.acceptOutputLocked(out)
	}
	return out, err
}

func (e *fallbackEncoder) encodeH264Locked(encoder Encoder, srcW, srcH int, src []byte, quality int, allowStepDown bool) (Encoded, error) {
	width, height, bgra := e.capH264Frame(srcW, srcH, src)
	e.noteFormatLocked(width, height)
	setEncoderLowData(encoder, e.lowData)
	if e.fps > 0 {
		setEncoderFPS(encoder, e.fps)
	}
	if e.bitrateScale > 0 {
		setEncoderBitrateScale(encoder, e.bitrateScale)
	}
	if e.pendingStepDown {
		return e.stepDownLocked(encoder, srcW, srcH, src, quality)
	}
	out, err := encoder.Encode(width, height, bgra, quality)
	if err == nil && out.Buffering {
		return e.noteBufferingLocked(encoder, width, height, "encoder buffering")
	}
	if err == errNeedMoreInput {
		return e.noteBufferingLocked(encoder, width, height, "h264 buffering")
	}
	if err == nil && len(out.Bytes) > 0 {
		e.noteOutputProgressLocked()
		e.rememberParameterSetsLocked(encoder, out.Bytes)
		out = e.repairKeyframeLocked(encoder, out)
		if !out.JPEG && e.keyframeRequiredLocked(encoder) && !packetHasCompleteIDR(out.Bytes) {
			return e.noteMissingKeyframeLocked(encoder, width, height)
		}
		return e.acceptOutputLocked(out)
	}
	why := "h264 encoder returned an empty frame"
	if err != nil {
		why = err.Error()
	}
	if allowStepDown && width > 1920 {
		next := NextH264MaxWidth(width)
		if next < width {
			diag.Errorf("h264 step-down width %d -> %d after encode failure: %s", width, next, why)
			e.h264MaxWidth = next
			e.fails = 0
			encoder.RequestKeyframe()
			return e.encodeH264Locked(encoder, srcW, srcH, src, quality, next > 1920)
		}
	}
	return e.noteFailureLocked(encoder, width, height, src, quality, why)
}

func (e *fallbackEncoder) RequestKeyframe() {
	e.mu.Lock()
	e.needKeyframe = true
	encoder := e.activeH264()
	e.mu.Unlock()
	if encoder != nil {
		encoder.RequestKeyframe()
	}
}

func (e *fallbackEncoder) NoteCapture() {
	e.mu.Lock()
	e.capturedCount++
	e.submittedCount++
	e.submittedSinceOutput++
	if e.watchStarted.IsZero() {
		e.watchStarted = e.now()
	}
	if e.graceUntil.IsZero() {
		e.graceUntil = e.now().Add(levelGrace)
	}
	e.mu.Unlock()
}

func (e *fallbackEncoder) Watchdog() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.submittedSinceOutput == 0 || e.usingJPEG || e.pendingStepDown {
		return false
	}
	now := e.now()
	if e.recoveryBusy && !e.graceUntil.IsZero() && now.Before(e.graceUntil) {
		return false
	}
	if !e.graceUntil.IsZero() && now.Before(e.graceUntil) {
		return false
	}
	e.recoveryBusy = false
	progressAt := e.progressAt
	if progressAt.IsZero() {
		progressAt = e.lastOutputAt
	}
	if progressAt.IsZero() {
		progressAt = e.watchStarted
	}
	if progressAt.IsZero() || now.Sub(progressAt) < levelGrace {
		return false
	}
	if now.Sub(progressAt) >= 2*time.Second {
		e.fallbackReason = "encode watchdog: no output for 2s"
		e.reason = e.fallbackReason
		e.needKeyframe = true
		e.recoveryBusy = true
		e.resetSameLevelLocked("watchdog 2s")
		if e.canStepDownLocked(now) {
			e.pendingStepDown = true
		}
		diag.Printf("ladder watchdog 2s: submitted=%d encoded=%d", e.submittedCount, e.encodedCount)
		return true
	}
	e.fallbackReason = "encode watchdog: captured frames advanced without output"
	e.reason = e.fallbackReason
	e.needKeyframe = true
	e.recoveryBusy = true
	diag.Printf("ladder watchdog: submitted=%d encoded=%d progress=%d", e.submittedCount, e.encodedCount, e.outputProgress)
	if !e.resetAtLevel {
		e.resetSameLevelLocked("watchdog")
		return true
	}
	if e.canStepDownLocked(now) {
		e.pendingStepDown = true
	}
	return true
}

func (e *fallbackEncoder) StepDown() {
	e.mu.Lock()
	e.pendingStepDown = true
	e.needKeyframe = true
	e.mu.Unlock()
}

func (e *fallbackEncoder) ResetEncoder() {
	e.mu.Lock()
	if e.recoveryBusy && e.pendingStepDown {
		e.mu.Unlock()
		return
	}
	e.recoveryBusy = true
	e.needKeyframe = true
	e.stallSince = time.Time{}
	e.resetSameLevelLocked("keyframe stall")
	e.mu.Unlock()
}

func (e *fallbackEncoder) RecoveryBusy() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.recoveryBusy
}

func (e *fallbackEncoder) FallbackReason() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.fallbackReason != "" {
		return e.fallbackReason
	}
	return e.reason
}

func (e *fallbackEncoder) ZeroCopyFailed() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.zeroCopyFailed
}

func (e *fallbackEncoder) TilePath() string {
	return TilePathLabel(e.Path(), e.ConvertPath())
}

func (e *fallbackEncoder) Codec() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if encoder := e.activeH264(); encoder != nil && !e.usingJPEG {
		return encoder.Codec()
	}
	return "jpeg"
}

func (e *fallbackEncoder) Reason() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.reason
}

func (e *fallbackEncoder) Close() {
	if e.hardware != nil {
		e.hardware.Close()
	}
	if e.otherHW != nil && e.otherHW != e.hardware {
		e.otherHW.Close()
	}
	if e.softwareH264 != nil && e.softwareH264 != e.hardware {
		e.softwareH264.Close()
	}
}

func (jpegEncoder) Path() string { return "JPEG" }

type jpegEncoder struct{}

var rgbaPool = sync.Pool{New: func() any { return []byte(nil) }}

func (jpegEncoder) Encode(width, height int, bgra []byte, quality int) (Encoded, error) {
	if width <= 0 || height <= 0 || len(bgra) < width*height*4 {
		return Encoded{}, errInvalidFrame
	}
	need := width * height * 4
	buf := rgbaPool.Get().([]byte)
	if cap(buf) < need {
		buf = make([]byte, need)
	} else {
		buf = buf[:need]
	}
	for i := 0; i < width*height; i++ {
		src := i * 4
		buf[src+0] = bgra[src+2]
		buf[src+1] = bgra[src+1]
		buf[src+2] = bgra[src+0]
		buf[src+3] = 255
	}
	img := image.RGBA{Pix: buf, Stride: width * 4, Rect: image.Rect(0, 0, width, height)}
	if quality > 0 && quality <= 9 {
		quality = QualityFromSlider(quality, false)
	}
	quality = clampQuality(quality)
	var out bytes.Buffer
	out.Grow(width * height / 4)
	err := jpeg.Encode(&out, &img, &jpeg.Options{Quality: quality})
	rgbaPool.Put(buf[:0])
	if err != nil {
		return Encoded{}, err
	}
	return Encoded{Codec: "jpeg", Bytes: out.Bytes(), Width: width, Height: height, JPEG: true}, nil
}

func (jpegEncoder) RequestKeyframe() {}

func (jpegEncoder) Codec() string { return "jpeg" }

func (jpegEncoder) Close() {}

func (jpegEncoder) SetLowData(bool) {}

func (jpegEncoder) SetFPS(int) {}

func (jpegEncoder) SetBitrateScale(float64) {}

func clampQuality(quality int) int {
	if quality < 30 {
		return 30
	}
	if quality > 90 {
		return 90
	}
	return quality
}

// QualityFromSlider maps the Remote Desktop 1-9 slider onto JPEG quality.
func QualityFromSlider(slider int, lowData bool) int {
	quality := 68
	switch {
	case slider <= 1:
		quality = 40
	case slider <= 3:
		quality = 50
	case slider <= 4:
		quality = 58
	case slider <= 6:
		quality = 68
	default:
		quality = 80
	}
	if lowData && quality > 48 {
		quality = 48
	}
	return quality
}

// ScaleForViewport downscales the combined "all monitors" view using the default quality.
// Single-monitor views keep native resolution.
func ScaleForViewport(width, height int, bgra []byte, monitorID string) (int, int, []byte) {
	dstW, dstH, out, _ := ScaleForViewportInto(nil, width, height, bgra, monitorID, 6, false)
	return dstW, dstH, out
}

// ScaleForViewportInto downscales the combined "all monitors" view into dst when needed.
func ScaleForViewportInto(dst []byte, width, height int, bgra []byte, monitorID string, quality int, lowData bool) (int, int, []byte, []byte) {
	return ScaleForViewportSharpInto(dst, width, height, bgra, monitorID, quality, lowData, false)
}

// ScaleForViewportSharpInto applies Sharp Text viewport caps when requested.
func ScaleForViewportSharpInto(dst []byte, width, height int, bgra []byte, monitorID string, quality int, lowData bool, sharp bool) (int, int, []byte, []byte) {
	if monitorID != "" && monitorID != "all" {
		return width, height, bgra, dst
	}
	maxW := ViewportMaxWidthSharp(quality, lowData, sharp)
	if width <= maxW || width <= 0 || height <= 0 {
		return width, height, bgra, dst
	}
	dstW := maxW
	dstH := height * dstW / width
	if dstH < 1 {
		dstH = 1
	}
	dstW &^= 1
	dstH &^= 1
	if dstW < 2 {
		dstW = 2
	}
	if dstH < 2 {
		dstH = 2
	}
	out := ScaleBGRAInto(dst, width, height, dstW, dstH, bgra)
	return dstW, dstH, out, out
}

func scaleBGRARows(dst []byte, srcW, srcH, dstW, dstH int, bgra []byte, y0, y1 int) {
	for y := y0; y < y1; y++ {
		srcY0 := y * srcH / dstH
		srcY1 := (y + 1) * srcH / dstH
		if srcY1 <= srcY0 {
			srcY1 = srcY0 + 1
		}
		if srcY1 > srcH {
			srcY1 = srcH
		}
		dstRow := y * dstW * 4
		for x := 0; x < dstW; x++ {
			srcX0 := x * srcW / dstW
			srcX1 := (x + 1) * srcW / dstW
			if srcX1 <= srcX0 {
				srcX1 = srcX0 + 1
			}
			if srcX1 > srcW {
				srcX1 = srcW
			}
			var b, g, r, a, n int
			for sy := srcY0; sy < srcY1; sy++ {
				row := sy * srcW * 4
				for sx := srcX0; sx < srcX1; sx++ {
					si := row + sx*4
					b += int(bgra[si])
					g += int(bgra[si+1])
					r += int(bgra[si+2])
					a += int(bgra[si+3])
					n++
				}
			}
			if n < 1 {
				n = 1
			}
			di := dstRow + x*4
			dst[di] = byte(b / n)
			dst[di+1] = byte(g / n)
			dst[di+2] = byte(r / n)
			dst[di+3] = byte(a / n)
		}
	}
}

func scaleBGRASerial(dst []byte, srcW, srcH, dstW, dstH int, bgra []byte) {
	scaleBGRARows(dst, srcW, srcH, dstW, dstH, bgra, 0, dstH)
}

// ScaleBGRAInto downscales BGRA pixels into dst using GOMAXPROCS workers.
func ScaleBGRAInto(dst []byte, srcW, srcH, dstW, dstH int, bgra []byte) []byte {
	need := dstW * dstH * 4
	if cap(dst) < need {
		dst = make([]byte, need)
	} else {
		dst = dst[:need]
	}
	workers := pixelWorkers(dstH)
	if workers <= 1 || dstH < 2 {
		scaleBGRASerial(dst, srcW, srcH, dstW, dstH, bgra)
		return dst
	}
	var wg sync.WaitGroup
	rows := (dstH + workers - 1) / workers
	for w := 0; w < workers; w++ {
		y0 := w * rows
		y1 := y0 + rows
		if y1 > dstH {
			y1 = dstH
		}
		if y0 >= y1 {
			continue
		}
		wg.Add(1)
		go func(start, end int) {
			defer wg.Done()
			scaleBGRARows(dst, srcW, srcH, dstW, dstH, bgra, start, end)
		}(y0, y1)
	}
	wg.Wait()
	return dst
}

// ReasonReporter is implemented by encoders that can explain a JPEG fallback.
type ReasonReporter interface {
	Reason() string
}

var errInvalidFrame = errString("invalid frame")

type errString string

func (e errString) Error() string { return string(e) }
