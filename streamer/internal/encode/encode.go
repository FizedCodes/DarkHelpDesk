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
	mu            sync.Mutex
	hardware      Encoder
	softwareH264  Encoder
	software      jpegEncoder
	fails         int
	reason        string
	usingSoftware bool
	usingJPEG     bool
	lowData       bool
	fps           int
	bitrateScale  float64
	h264MaxWidth  int
	scaleBuf      []byte
	recovery      HWRecovery
	gpuConvert    bool
	hwName        string
	ladder        EncoderLadder
	jpegSince     time.Time
	jpegRetrying  bool
	forceCPU      bool
}

func (e *fallbackEncoder) forceCPULocked() bool {
	return e.forceCPU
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

func (e *fallbackEncoder) ConfiguredFPS() int {
	e.mu.Lock()
	encoder := e.activeH264()
	fps := e.fps
	e.mu.Unlock()
	if reporter, ok := encoder.(interface{ ConfiguredFPS() int }); ok {
		if configured := reporter.ConfiguredFPS(); configured > 0 {
			return configured
		}
	}
	if fps > 0 {
		return fps
	}
	return DefaultFPS()
}

func (e *fallbackEncoder) TargetBitrate() int {
	e.mu.Lock()
	encoder := e.activeH264()
	e.mu.Unlock()
	if reporter, ok := encoder.(interface{ TargetBitrate() int }); ok {
		return reporter.TargetBitrate()
	}
	return 0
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

func (e *fallbackEncoder) ResetFallback() {
	e.mu.Lock()
	e.usingJPEG = false
	e.fails = 0
	e.reason = ""
	e.h264MaxWidth = 0
	e.recovery = HWRecovery{}
	e.usingSoftware = false
	e.ladder.Reset()
	e.jpegSince = time.Time{}
	e.jpegRetrying = false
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
	if e.recovery.ShouldRetryHardware(time.Now()) {
		diag.Printf("encoder=hw-h264 retrying hardware after software fallback")
		e.recovery.BeginHardwareRetry()
		e.usingSoftware = false
		if e.hardware != nil {
			e.hardware.RequestKeyframe()
		}
	}
	if e.usingSoftware && e.softwareH264 != nil {
		return e.softwareH264
	}
	return e.hardware
}

func (e *fallbackEncoder) maybeRetryH264Locked(now time.Time) {
	if !e.usingJPEG {
		return
	}
	if e.jpegSince.IsZero() {
		e.jpegSince = now
		e.ladder.Rung = RungJPEG
		e.ladder.JPEGSince = now
		return
	}
	if now.Sub(e.jpegSince) < JPEGRetryAfter() && !e.ladder.ShouldRetryH264(now) {
		return
	}
	e.usingJPEG = false
	e.fails = 0
	e.jpegRetrying = true
	e.ladder.BeginH264Retry()
	e.jpegSince = time.Time{}
	if e.ladder.Rung == RungSoftware {
		e.usingSoftware = true
	} else {
		e.usingSoftware = false
		e.recovery.BeginHardwareRetry()
	}
}

func (e *fallbackEncoder) Encode(width, height int, bgra []byte, quality int) (Encoded, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.maybeRetryH264Locked(time.Now())
	encoder := e.activeH264()
	if encoder != nil && !e.usingJPEG {
		return e.encodeH264Locked(encoder, width, height, bgra, quality, true)
	}
	quality = CapJPEGQuality(quality)
	return e.software.Encode(width, height, bgra, quality)
}

func (e *fallbackEncoder) EncodeGPU(frame GPUFrame, bgra []byte, quality int) (Encoded, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.maybeRetryH264Locked(time.Now())
	encoder := e.activeH264()
	if encoder != nil && !e.usingJPEG {
		if gpu, ok := encoder.(GPUEncoder); ok && !e.forceCPULocked() && e.ladder.AllowGPUConvert() && frame.AdapterLUID != 0 && frame.Texture != 0 {
			out, err := gpu.EncodeGPU(frame, bgra, quality)
			if err == nil {
				e.fails = 0
				e.recovery.OnSuccess()
				e.ladder.NoteGPUConvertSuccess()
				return out, nil
			}
			e.ladder.NoteGPUConvertFailure(err)
		}
		return e.encodeH264Locked(encoder, frame.Width, frame.Height, bgra, quality, true)
	}
	quality = CapJPEGQuality(quality)
	return e.software.Encode(frame.Width, frame.Height, bgra, quality)
}

func (e *fallbackEncoder) BindAdapter(luid uint64, vendorID uint32) {
	BindEncoderAdapter(e.hardware, luid, vendorID)
}

func (e *fallbackEncoder) BindCaptureDevice(device, context uintptr) {
	BindCaptureDevice(e.hardware, device, context)
}

func (e *fallbackEncoder) Resync() {
	e.mu.Lock()
	encoder := e.activeH264()
	e.mu.Unlock()
	ResyncEncoder(encoder)
}

func (e *fallbackEncoder) Rebuild() {
	e.mu.Lock()
	encoder := e.activeH264()
	e.mu.Unlock()
	RebuildEncoder(encoder)
}

func (e *fallbackEncoder) SetForceCPUConvert(force bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	SetForceCPUConvert(e.hardware, force)
	SetForceCPUConvert(e.softwareH264, force)
	e.forceCPU = force
	if force {
		e.gpuConvert = false
	}
}

func (e *fallbackEncoder) encodeH264Locked(encoder Encoder, srcW, srcH int, src []byte, quality int, allowStepDown bool) (Encoded, error) {
	width, height, bgra := e.capH264Frame(srcW, srcH, src)
	setEncoderLowData(encoder, e.lowData)
	if e.fps > 0 {
		setEncoderFPS(encoder, e.fps)
	}
	if e.bitrateScale > 0 {
		setEncoderBitrateScale(encoder, e.bitrateScale)
	}
	out, err := encoder.Encode(width, height, bgra, quality)
	if err == nil && out.Buffering {
		e.fails = 0
		return out, nil
	}
	if err == errNeedMoreInput || MFTNeedInputTimeout(err) {
		if MFTNeedInputTimeout(err) {
			NoteMFTNeedInputTimeout()
		}
		e.fails = 0
		return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
	}
	if err == nil && len(out.Bytes) > 0 {
		e.fails = 0
		e.reason = ""
		e.recovery.OnSuccess()
		return out, nil
	}
	e.fails++
	if err != nil {
		e.reason = err.Error()
	} else {
		e.reason = "h264 encoder returned an empty frame"
	}
	diag.Errorf("h264 encode failed consecutive=%d: %s", e.fails, e.reason)
	if !e.usingSoftware && TransientHardwareError(err) {
		recreate, fallback, backoff := e.recovery.NoteFailure(time.Now())
		if e.recovery.RateLimited && !recreate && !fallback {
			diag.Errorf("hardware encoder recreate rate limit reached: at most %d rebuilds per %s", RecreateRateLimit(), RecreateRateWindow())
			return Encoded{Codec: encoder.Codec(), Buffering: true, Width: width, Height: height}, nil
		}
		if recreate {
			diag.Printf("encoder=hw-h264 recreate after transient failure consecutive=%d backoff=%s: %s", e.recovery.Consecutive, backoff, e.reason)
			if e.hardware != nil {
				e.hardware.RequestKeyframe()
			}
			if backoff > 0 {
				time.Sleep(backoff)
			}
			e.fails = 0
			return Encoded{Codec: encoder.Codec(), Buffering: true, Width: width, Height: height}, nil
		}
		if fallback && e.softwareH264 != nil {
			diag.Errorf("encoder=sw-h264 falling back from hardware H.264 to software H.264 after repeated failures: %s", e.reason)
			e.usingSoftware = true
			e.fails = 0
			e.softwareH264.RequestKeyframe()
			setEncoderLowData(e.softwareH264, e.lowData)
			if e.fps > 0 {
				setEncoderFPS(e.softwareH264, e.fps)
			}
			if e.bitrateScale > 0 {
				setEncoderBitrateScale(e.softwareH264, e.bitrateScale)
			}
			return e.encodeH264Locked(e.softwareH264, srcW, srcH, src, quality, true)
		}
	}
	if allowStepDown && width > 1920 {
		next := NextH264MaxWidth(width)
		if next < width {
			diag.Errorf("h264 step-down width %d -> %d after encode failure: %s", width, next, e.reason)
			e.h264MaxWidth = next
			e.fails = 0
			encoder.RequestKeyframe()
			return e.encodeH264Locked(encoder, srcW, srcH, src, quality, next > 1920)
		}
	}
	if !e.usingSoftware && e.softwareH264 != nil && ConsecutiveHardwareFallback(e.fails, hardwareFallbackAfter) && e.fails >= hardwareFallbackAfter {
		diag.Errorf("encoder=sw-h264 falling back from hardware H.264 to software H.264: %s", e.reason)
		e.usingSoftware = true
		e.ladder.NoteMatchedHWFailure(time.Now())
		e.ladder.NoteOtherHWFailure(time.Now())
		e.fails = 0
		e.softwareH264.RequestKeyframe()
		setEncoderLowData(e.softwareH264, e.lowData)
		if e.fps > 0 {
			setEncoderFPS(e.softwareH264, e.fps)
		}
		if e.bitrateScale > 0 {
			setEncoderBitrateScale(e.softwareH264, e.bitrateScale)
		}
		return e.encodeH264Locked(e.softwareH264, srcW, srcH, src, quality, true)
	}
	if !ConsecutiveJPEGFallback(e.fails, jpegFallbackAfter) {
		return Encoded{Codec: encoder.Codec(), Buffering: true, Width: width, Height: height}, nil
	}
	e.usingJPEG = true
	e.jpegSince = time.Now()
	e.ladder.NoteSoftwareFailure(e.jpegSince)
	diag.Errorf("encoder=jpeg falling back after %d consecutive H.264 failures: %s", e.fails, e.reason)
	return e.software.Encode(width, height, bgra, CapJPEGQuality(quality))
}

func (e *fallbackEncoder) RequestKeyframe() {
	e.mu.Lock()
	encoder := e.activeH264()
	e.mu.Unlock()
	if encoder != nil {
		encoder.RequestKeyframe()
	}
}

func (e *fallbackEncoder) Codec() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if encoder := e.activeH264(); encoder != nil && !e.usingJPEG {
		return encoder.Codec()
	}
	return "jpeg"
}

func (e *fallbackEncoder) Path() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.usingJPEG {
		return "JPEG"
	}
	if path := e.ladder.PathLabel(e.hwName); path != "" && e.ladder.Rung != RungMatchedHWGPU {
		return path
	}
	if encoder := e.activeH264(); encoder != nil {
		if reporter, ok := encoder.(PathReporter); ok {
			if path := reporter.Path(); path != "" {
				return path
			}
		}
	}
	if e.hardware != nil && !e.usingSoftware {
		return PendingPath
	}
	hardware := !e.usingSoftware && e.hardware != nil
	return EncoderPathLabel(e.hwName, hardware, e.gpuConvert && hardware)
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
	if e.softwareH264 != nil && e.softwareH264 != e.hardware {
		e.softwareH264.Close()
	}
}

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
