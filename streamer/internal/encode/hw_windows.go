//go:build windows

package encode

import (
	"fmt"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/winptr"
)

var peakVBROnce sync.Once
var cbrOnce sync.Once
var maxQPOnce sync.Once

const (
	mfVersion                      = 0x00020070
	mftEnumFlagSyncMFT             = 0x00000001
	mftEnumFlagHardware            = 0x00000004
	mftEnumFlagSortAndFilter       = 0x00000040
	mftMessageCommandFlush         = 0x00000000
	mftMessageNotifyBeginStreaming = 0x10000000
	mftMessageNotifyStartOfStream  = 0x10000003
	mftOutputStreamProvidesSamples = 0x00000100
	mfETransformNeedMoreInput      = 0xC00D6D72
	mfETransformStreamChange       = 0xC00D6D61
	mfENoEventsAvailable           = 0xC00D3E80
	clsctxInprocServer             = 0x1
	// IMFMediaEventGenerator: IUnknown 0-2, GetEvent=3, BeginGetEvent=4, EndGetEvent=5, QueueEvent=6.
	imfMediaEventGeneratorGetEvent = 3
	// IMFMediaEvent inherits IMFAttributes (IUnknown 0-2 + 30 attribute methods = 3-32), so GetType is 33.
	imfMediaEventGetType = 33
)

type mfEncoder struct {
	mu                sync.Mutex
	transform         uintptr
	width             int
	height            int
	bitrate           int
	frames            int
	forceKey          bool
	sps               []byte
	pps               []byte
	sampleTime        int64
	started           int64
	async             bool
	events            uintptr
	needInputTimeouts int
	needInputCount    int
	haveOutputCount   int
	hardware          bool
	hwFailed          bool
	nv12Buf           []byte
	loggedSPS         bool
	qualityVsSpeed    int
	qualitySlider     int
	lowData           bool
	fps               int
	configuredFPS     int
	hwName            string
	d3dDevice         uintptr
	d3dContext        uintptr
	dxgiManager       uintptr
	d3dResetToken     uint32
	d3dAttached       bool
	outBuf            []byte
	annexBuf          []byte
	bitrateScale      float64
	bitrateReadback   int
	captureLUID       uint64
	captureVendor     uint32
	encoderLUID       uint64
	allowOtherHW      bool
	gpu               *gpuConverter
	convert           *ConvertHysteresis
	convertPath       ConvertPath
	lastConvertNs     int64
	gpuConvertEnabled bool
	zeroCopyEnabled   bool
	zeroCopyActive    bool
	d3dOwned          bool
	softwareOnly      bool
	lastForceKey      time.Time
	mftCLSID          string
	driverVersion     string
	lastFormatW       int
	lastFormatH       int
	share             *shareSession
	shareEnabled      bool
	shareActive       bool
	shareFailed       bool
	lastShareNs       int64
	shareLabel        string
}

func (e *mfEncoder) SetLowData(lowData bool) {
	e.mu.Lock()
	e.lowData = lowData
	e.mu.Unlock()
}

func (e *mfEncoder) SetFPS(fps int) {
	e.mu.Lock()
	fps = ClampFPS(fps)
	e.fps = fps
	e.mu.Unlock()
}

func (e *mfEncoder) SetBitrateScale(scale float64) {
	if scale <= 0 {
		scale = 1
	}
	e.mu.Lock()
	e.bitrateScale = scale
	e.mu.Unlock()
}

func (e *mfEncoder) frameRate() int {
	if e.fps <= 0 {
		return 60
	}
	return ClampFPS(e.fps)
}

func (e *mfEncoder) BindAdapter(luid uint64, vendor uint32) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if luid == 0 {
		return
	}
	if e.captureLUID == luid && e.captureVendor == vendor {
		return
	}
	e.captureLUID = luid
	e.captureVendor = vendor
	if e.allowOtherHW {
		// Cross-adapter NVENC keeps its own device and MFT. Rebinding to the
		// capture LUID would tear that setup down on every frame.
		return
	}
	if e.transform != 0 && (e.encoderLUID == 0 || e.encoderLUID != luid) {
		if e.events != 0 {
			release(e.events)
			e.events = 0
		}
		release(e.transform)
		e.transform = 0
		e.releaseD3D()
		e.width, e.height, e.bitrate = 0, 0, 0
	}
}

func (e *mfEncoder) LastConvertNs() int64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.lastConvertNs
}

func (e *mfEncoder) ConvertPath() string {
	if e.shareActive && e.shareLabel != "" {
		return e.shareLabel
	}
	if e.zeroCopyActive {
		return ConvertGPUZeroCopy
	}
	if e.convertPath == ConvertGPU {
		return "GPU"
	}
	return "CPU"
}

func (e *mfEncoder) SetCrossAdapterShare(enabled bool) {
	e.mu.Lock()
	e.shareEnabled = enabled
	if !enabled {
		e.shareActive = false
	}
	e.mu.Unlock()
}

func (e *mfEncoder) LastShareNs() int64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.lastShareNs
}

func (e *mfEncoder) SetZeroCopy(enabled bool) {
	e.mu.Lock()
	e.zeroCopyEnabled = enabled
	if !enabled {
		e.zeroCopyActive = false
	}
	e.mu.Unlock()
}

func (e *mfEncoder) SetGPUConvert(enabled bool) {
	e.mu.Lock()
	e.gpuConvertEnabled = enabled
	if !enabled {
		e.convertPath = ConvertCPU
	}
	e.mu.Unlock()
}

func (e *mfEncoder) Path() string {
	if e.hwName != "" {
		return shortHWPath(e.hwName)
	}
	if e.hardware {
		return shortHWPath(e.hwName)
	}
	if e.transform != 0 {
		return "SW"
	}
	return PendingPath
}

func (e *mfEncoder) TargetBitrate() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.bitrate > 0 {
		return e.bitrate
	}
	return e.bitrateReadback
}

func (e *mfEncoder) logEncoderPath() {
	if e.hardware {
		name := e.hwName
		if name == "" {
			name = "hardware H.264 MFT"
		}
		diag.Printf("encoder=hw-h264 name=%q async=%v d3d11=%v", name, e.async, e.d3dAttached)
		return
	}
	diag.Printf("encoder=sw-h264 name=%q async=%v", "CMSH264EncoderMFT", e.async)
}

type mftOutputStreamInfo struct {
	Flags     uint32
	Size      uint32
	Alignment uint32
}

type mftOutputDataBuffer struct {
	StreamID uint32
	Sample   uintptr
	Status   uint32
	Events   uintptr
}

func openHardware() (Encoder, error) {
	return startEncoderThread(openHardwareOnThread)
}

func openOtherHardware(luid uint64, vendor uint32) (Encoder, error) {
	return startEncoderThread(func() (Encoder, error) {
		if err := mfStartup(); err != nil {
			return nil, err
		}
		enc := &mfEncoder{allowOtherHW: true, captureLUID: luid, captureVendor: vendor}
		if err := enc.openTransform(); err != nil {
			mfShutdown()
			return nil, err
		}
		return enc, nil
	})
}

func openSoftwareH264Encoder() (Encoder, error) {
	return startEncoderThread(func() (Encoder, error) {
		if err := mfStartup(); err != nil {
			return nil, err
		}
		enc := &mfEncoder{softwareOnly: true}
		transform, err := activateSoftwareH264()
		if err != nil {
			mfShutdown()
			return nil, err
		}
		enc.transform = transform
		enc.async = transformIsAsync(transform)
		enc.logEncoderPath()
		return enc, nil
	})
}

func openHardwareOnThread() (Encoder, error) {
	if err := mfStartup(); err != nil {
		return nil, err
	}
	// Do not activate an MFT until BindAdapter knows which GPU owns the display.
	// Opening with LUID 0 selected the first NVENC and could consume the
	// NVIDIA session before the NVIDIA display was bound.
	return &mfEncoder{}, nil
}

func (e *mfEncoder) openTransform() error {
	var transform uintptr
	var err error
	hardware := false
	if e.softwareOnly || UseSoftwareH264(e.hwFailed) {
		transform, err = activateSoftwareH264()
		hardware = false
	} else {
		transform, err = e.activateHardwareH264()
		hardware = err == nil
		if err != nil {
			diag.Printf("hardware H.264 MFT unavailable captureLUID=%#x vendor=%#x: %v", e.captureLUID, e.captureVendor, err)
			if e.captureLUID != 0 || e.captureVendor != 0 {
				// Keep the failure on the hardware encoder so the ladder can
				// try the other adapter and record why software was chosen.
				return err
			}
			transform, err = activateSoftwareH264()
		}
	}
	if err != nil {
		return err
	}
	e.transform = transform
	e.async = transformIsAsync(transform)
	if e.async {
		if unlockErr := unlockAsyncTransform(transform); unlockErr != nil {
			diag.Errorf("async MFT unlock failed: %v", unlockErr)
			release(transform)
			e.transform = 0
			if hardware {
				transform, err = activateSoftwareH264()
				if err != nil {
					return err
				}
				e.transform = transform
				e.async = transformIsAsync(transform)
				hardware = false
			} else {
				return unlockErr
			}
		}
	}
	e.hardware = hardware
	if e.hardware && transformD3D11Aware(transform) && !e.d3dAttached && !e.allowOtherHW {
		if err := e.attachD3DManager(transform); err != nil {
			diag.Errorf("hardware H.264 MFT rejected D3D11 manager after unlock: %v", err)
		}
	}
	e.logEncoderPath()
	return nil
}

func (e *mfEncoder) Encode(width, height int, bgra []byte, quality int) (Encoded, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	width &^= 1
	height &^= 1
	if width < 2 || height < 2 {
		return Encoded{}, fmt.Errorf("frame too small for H.264")
	}
	slider := quality
	if slider > 9 {
		slider = 6
	}
	e.qualitySlider = slider
	scale := e.bitrateScale
	if scale <= 0 {
		scale = 1
	}
	bitrate := BitrateForQualityScaled(slider, e.lowData, width, scale)
	qualityVsSpeed := QualityVsSpeed(slider)
	if e.qsvMatched() {
		if reason, skipped := QSVSessionSkipped(e.captureLUID); skipped {
			diag.Printf("encoder path captureLUID=%#x selected=QSV result=session-skip reason=%s fallback=other-adapter NVENC CPU copy", e.captureLUID, reason)
			return Encoded{}, fmt.Errorf("%s", QSVSkipError())
		}
	}
	if e.transform == 0 || e.width != width || e.height != height || e.qualityVsSpeed != qualityVsSpeed || e.configuredFPS != e.frameRate() {
		if err := e.configure(width, height, bitrate, qualityVsSpeed); err != nil {
			return Encoded{}, err
		}
	} else if e.bitrate != bitrate {
		e.bitrateReadback = applyRateControl(e.transform, bitrate, MaxQPForQuality(slider))
		e.bitrate = bitrate
	}
	convertStart := time.Now()
	if e.gpuConvertEnabled && e.hardware && !e.allowOtherHW {
		if e.convert == nil {
			e.convert = NewConvertHysteresis(gpuConvertAvailable())
		}
		path := e.convert.Observe(time.Now(), e.lastConvertNs, 0, false)
		e.convertPath = path
		if path == ConvertGPU {
			nv12, convErr := e.convertBGRAToNV12GPU(width, height, bgra)
			e.lastConvertNs = time.Since(convertStart).Nanoseconds()
			if convErr != nil {
				diag.Printf("convert=CPU-convert GPU convert failed: %v", convErr)
				e.convert.Observe(time.Now(), e.lastConvertNs, 3, true)
				e.convertPath = ConvertCPU
				e.nv12Buf = BGRAToNV12Into(e.nv12Buf, width, height, bgra)
			} else {
				e.nv12Buf = nv12
			}
		} else {
			e.nv12Buf = BGRAToNV12Into(e.nv12Buf, width, height, bgra)
			e.lastConvertNs = time.Since(convertStart).Nanoseconds()
			e.convertPath = ConvertCPU
		}
	} else {
		e.nv12Buf = BGRAToNV12Into(e.nv12Buf, width, height, bgra)
		e.convertPath = ConvertCPU
		e.lastConvertNs = time.Since(convertStart).Nanoseconds()
	}
	nv12 := e.nv12Buf
	if len(nv12) == 0 {
		return Encoded{}, fmt.Errorf("nv12 conversion failed")
	}
	keyEvery := e.frameRate() * 2
	if keyEvery < 30 {
		keyEvery = 30
	}
	key := e.forceKey || e.frames%keyEvery == 0
	e.forceKey = false
	if key {
		_ = codecSetBool(e.transform, guidAVEncVideoForceKeyFrame, true)
	}
	annex, err := e.encodeNV12(nv12, key)
	if err != nil && e.hardware && e.async && isNeedInputTimeout(err) {
		e.forceKey = key
		if e.gpuConvertEnabled && e.convertPath == ConvertGPU {
			if e.convert != nil {
				e.convert.NoteNeedInputTimeout()
			}
			e.gpuConvertEnabled = false
			e.convertPath = ConvertCPU
			diag.Printf("ladder GPU-convert 601 timeout -> CPU convert")
		}
		e.needInputTimeouts++
		diag.Errorf("h264 encode failed consecutive=%d: MFT event 601", e.needInputTimeouts)
		return Encoded{}, err
	} else if err == nil {
		e.needInputTimeouts = 0
	}
	if err == errNeedMoreInput || (err == nil && len(annex) == 0) {
		if key {
			e.forceKey = true
		}
		return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
	}
	if err != nil || len(annex) == 0 {
		return Encoded{}, fmt.Errorf("h264 encode failed: %v", err)
	}
	out := e.finishAnnex(annex, key, width, height)
	return out, nil
}

func (e *mfEncoder) ResetEncoder() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.events != 0 {
		release(e.events)
		e.events = 0
	}
	if e.transform != 0 {
		release(e.transform)
		e.transform = 0
	}
	e.forceKey = true
	e.needInputTimeouts = 0
	e.needInputCount = 0
	e.haveOutputCount = 0
	e.width, e.height = 0, 0
	if e.softwareOnly || !e.hardware {
		e.releaseD3D()
		e.hardware = false
	}
}

func (e *mfEncoder) PrepareSoftware() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.softwareOnly = true
	e.hardware = false
	e.zeroCopyEnabled = false
	e.gpuConvertEnabled = false
	e.releaseD3D()
	if e.events != 0 {
		release(e.events)
		e.events = 0
	}
	if e.transform != 0 {
		release(e.transform)
		e.transform = 0
	}
	e.width, e.height = 0, 0
	e.forceKey = true
}

func (e *mfEncoder) Codec() string { return "h264" }

func (e *mfEncoder) RequestKeyframe() {
	e.mu.Lock()
	now := time.Now()
	if e.lastForceKey.IsZero() || now.Sub(e.lastForceKey) >= 2*time.Second {
		e.forceKey = true
		e.lastForceKey = now
	}
	e.mu.Unlock()
}

func (e *mfEncoder) ReleaseBuffers() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.nv12Buf = nil
	e.annexBuf = nil
	e.outBuf = nil
	e.sps, e.pps = nil, nil
}

func (e *mfEncoder) Close() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.events != 0 {
		release(e.events)
		e.events = 0
	}
	if e.transform != 0 {
		release(e.transform)
		e.transform = 0
	}
	if e.gpu != nil {
		e.gpu.release()
		e.gpu = nil
	}
	e.releaseD3D()
	mfShutdown()
}

func (e *mfEncoder) configure(width, height, bitrate, qualityVsSpeed int) error {
	if e.transform == 0 {
		if e.events != 0 {
			release(e.events)
			e.events = 0
		}
		if err := e.openTransform(); err != nil {
			return err
		}
	} else if e.width != 0 || e.height != 0 {
		if e.events != 0 {
			release(e.events)
			e.events = 0
		}
		release(e.transform)
		e.transform = 0
		if err := e.openTransform(); err != nil {
			return err
		}
	}
	outType, err := mfCreateMediaType()
	if err != nil {
		return err
	}
	defer release(outType)
	setGUID(outType, guidMFMTMajorType, guidMFMediaTypeVideo)
	setGUID(outType, guidMFMTSubtype, guidMFVideoFormatH264)
	setUINT32(outType, guidMFMTAvgBitrate, uint32(bitrate))
	setUINT32(outType, guidMFMTInterlaceMode, 2)
	setUINT32(outType, guidMFMTMpeg2Profile, 77) // eAVEncH264VProfile_Main
	setUINT32(outType, guidMFMTMpeg2Level, H264LevelForFrame(width, height))
	fps := uint32(e.frameRate())
	setSize(outType, guidMFMTFrameSize, uint32(width), uint32(height))
	setRatio(outType, guidMFMTFrameRate, fps, 1)
	setRatio(outType, guidMFMTPixelAspect, 1, 1)
	if e.async {
		if err := unlockAsyncTransform(e.transform); err != nil {
			diag.Errorf("async MFT unlock before media types failed: %v", err)
			return err
		}
	}
	if e.hardware && transformD3D11Aware(e.transform) && !e.allowOtherHW {
		if err := e.attachD3DManager(e.transform); err != nil {
			diag.Errorf("SET_D3D_MANAGER before SetOutputType failed: %v", err)
			return err
		}
	}
	if hr := comCall(e.transform, 16, 0, outType, 0); hr != 0 {
		diag.Errorf("%s", diag.HRESULT("SetOutputType", hr))
		return fmt.Errorf("SetOutputType 0x%x", hr)
	}

	inType, err := mfCreateMediaType()
	if err != nil {
		return err
	}
	defer release(inType)
	setGUID(inType, guidMFMTMajorType, guidMFMediaTypeVideo)
	setGUID(inType, guidMFMTSubtype, guidMFVideoFormatNV12)
	setUINT32(inType, guidMFMTInterlaceMode, 2)
	setSize(inType, guidMFMTFrameSize, uint32(width), uint32(height))
	setRatio(inType, guidMFMTFrameRate, fps, 1)
	setRatio(inType, guidMFMTPixelAspect, 1, 1)
	if hr := comCall(e.transform, 15, 0, inType, 0); hr != 0 {
		diag.Errorf("%s", diag.HRESULT("SetInputType", hr))
		return fmt.Errorf("SetInputType 0x%x", hr)
	}
	_ = codecSetBool(e.transform, guidAVEncCommonLowLatency, true)
	e.bitrateReadback = applyRateControl(e.transform, bitrate, MaxQPForQuality(e.qualitySlider))
	applyLowLatencyCodecAPI(e.transform, qualityVsSpeed)
	if e.async && e.qsvMatched() {
		// QSV only: subscribe before START_OF_STREAM. NVENC keeps the previous order.
		_ = e.eventGenerator()
	}
	if hr := comCall(e.transform, 23, mftMessageNotifyBeginStreaming, 0); hr != 0 {
		diag.Errorf("%s", diag.HRESULT("NOTIFY_BEGIN_STREAMING", hr))
	}
	if hr := comCall(e.transform, 23, mftMessageNotifyStartOfStream, 0); hr != 0 {
		diag.Errorf("%s", diag.HRESULT("NOTIFY_START_OF_STREAM", hr))
	}
	if e.async {
		e.needInputCount = 0
		e.haveOutputCount = 0
		wait := 3 * time.Second
		if e.qsvMatched() {
			wait = QSVConfigureNeedInputTimeout
		} else {
			_ = e.eventGenerator()
		}
		if err := e.collectAsyncEvents(wait, func() bool { return e.needInputCount > 0 }); err != nil {
			diag.Errorf("async MFT did not emit METransformNeedInput after START_OF_STREAM: %v d3d=%v input=NV12 %dx%d", err, e.d3dAttached, width, height)
			if e.qsvMatched() {
				e.noteQSVTimeout("configure missed METransformNeedInput")
				return fmt.Errorf("timed out waiting for MFT event %d", meTransformNeedInput)
			}
		} else if e.qsvMatched() {
			diag.Printf("encoder path captureLUID=%#x selected=QSV result=needinput d3d=%v input=NV12 %dx%d", e.captureLUID, e.d3dAttached, width, height)
		}
	}
	e.fps = int(fps)
	e.configuredFPS = int(fps)
	if e.lastFormatW != 0 && (e.lastFormatW != width || e.lastFormatH != height) {
		e.sps, e.pps = nil, nil
		e.loggedSPS = false
	}
	e.lastFormatW, e.lastFormatH = width, height
	e.width, e.height, e.bitrate, e.qualityVsSpeed, e.frames, e.sampleTime = width, height, bitrate, qualityVsSpeed, 0, 0
	e.needInputTimeouts = 0
	e.forceKey = true
	e.cacheSequenceHeader()
	return nil
}

func (e *mfEncoder) cacheSequenceHeader() {
	if e.transform == 0 {
		return
	}
	var mediaType uintptr
	if hr := comCall(e.transform, 18, 0, uintptr(unsafe.Pointer(&mediaType))); hr != 0 || mediaType == 0 {
		return
	}
	defer release(mediaType)
	key := guidMFMTMPEGSequenceHeader
	var size uint32
	if hr := comCall(mediaType, 14, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&size))); hr != 0 || size == 0 || size > 1<<20 {
		return
	}
	buf := make([]byte, size)
	var got uint32
	if hr := comCall(mediaType, 15, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&buf[0])), uintptr(size), uintptr(unsafe.Pointer(&got))); hr != 0 || got == 0 {
		return
	}
	sps, pps := SequenceHeaderParameterSets(buf[:got])
	if len(sps) == 0 || len(pps) == 0 {
		return
	}
	e.sps, e.pps = sps, pps
	diag.Printf("H.264 sequence header SPS/PPS sps=%d pps=%d", len(sps), len(pps))
}

func (e *mfEncoder) ParameterSets() ([]byte, []byte) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]byte(nil), e.sps...), append([]byte(nil), e.pps...)
}

func (e *mfEncoder) finishAnnex(annex []byte, key bool, width, height int) Encoded {
	if sps, pps := AnnexBParameterSets(annex); len(sps) > 0 && len(pps) > 0 {
		e.sps, e.pps = sps, pps
		if !e.loggedSPS {
			if codec := CodecFromSPS(sps); codec != "" {
				diag.Printf("H.264 SPS codec %s", codec)
				e.loggedSPS = true
			}
		}
	} else if len(e.sps) == 0 || len(e.pps) == 0 {
		e.cacheSequenceHeader()
	}
	if key || AnnexBIsKeyframe(annex) {
		annex = PrependAnnexBParameterSets(annex, e.sps, e.pps)
		if !AnnexBHasIDRWithParameterSets(annex) {
			e.forceKey = true
		}
	}
	e.frames++
	fps := e.frameRate()
	ts := uint64(e.frames) * uint64(1000/fps)
	complete := AnnexBHasIDRWithParameterSets(annex)
	if key && !complete {
		e.forceKey = true
	}
	return Encoded{
		Codec:  "h264",
		Bytes:  FrameH264(complete, ts, annex),
		Width:  width,
		Height: height,
	}
}

func isNeedInputTimeout(err error) bool {
	return err != nil && (err.Error() == "timed out waiting for MFT event 601" || err.Error() == "h264 encode failed: timed out waiting for MFT event 601")
}

func (e *mfEncoder) qsvMatched() bool {
	return e.hardware && !e.allowOtherHW && EncoderVendor(e.hwName) == encoderVendorQSV
}

func (e *mfEncoder) needInputWait() time.Duration {
	return NeedInputWaitFor(e.qsvMatched())
}

func (e *mfEncoder) noteQSVTimeout(reason string) {
	if !e.qsvMatched() {
		return
	}
	RememberQSVTimeout(e.captureLUID, reason)
	diag.Printf("encoder path captureLUID=%#x selected=QSV result=timeout reason=%s d3d=%v fallback=other-adapter NVENC CPU copy", e.captureLUID, reason, e.d3dAttached)
}

func (e *mfEncoder) switchToSoftware(width, height, bitrate, qualityVsSpeed int) error {
	diag.Errorf("encoder=sw-h264 falling back from hardware H.264 to software H.264")
	e.hwFailed = true
	if e.events != 0 {
		release(e.events)
		e.events = 0
	}
	if e.transform != 0 {
		release(e.transform)
		e.transform = 0
	}
	transform, err := activateSoftwareH264()
	if err != nil {
		return err
	}
	e.transform = transform
	e.async = transformIsAsync(transform)
	e.hardware = false
	e.needInputTimeouts = 0
	e.needInputCount = 0
	e.haveOutputCount = 0
	e.releaseD3D()
	e.width, e.height, e.bitrate = 0, 0, 0
	return e.configure(width, height, bitrate, qualityVsSpeed)
}

func (e *mfEncoder) encodeNV12(nv12 []byte, key bool) ([]byte, error) {
	_ = key
	duration := FrameDurationHNS(e.frameRate())
	sample, err := sampleFromBytes(nv12, e.sampleTime, duration)
	e.sampleTime += duration
	if err != nil {
		return nil, err
	}
	defer release(sample)
	if e.async {
		if err := e.waitAsyncEvent(meTransformNeedInput, e.needInputWait()); err != nil {
			e.noteQSVTimeout(err.Error())
			return nil, err
		}
	}
	if hr := comCall(e.transform, 24, 0, sample, 0); hr != 0 {
		diag.Errorf("%s", diag.HRESULT("ProcessInput", hr))
		return nil, fmt.Errorf("ProcessInput 0x%x", hr)
	}
	if e.async {
		if err := e.waitAsyncEvent(meTransformHaveOutput, e.needInputWait()); err != nil {
			if err == errNeedMoreInput {
				return nil, errNeedMoreInput
			}
			return nil, err
		}
	}
	var info mftOutputStreamInfo
	comCall(e.transform, 7, 0, uintptr(unsafe.Pointer(&info)))
	e.annexBuf = e.annexBuf[:0]
	maxDrain := 4
	if e.async {
		// Async MFTs require METransformHaveOutput before every ProcessOutput.
		// A second ProcessOutput without another HaveOutput returns E_UNEXPECTED.
		maxDrain = 1
	}
	for i := 0; i < maxDrain; i++ {
		var outSample uintptr
		provides := info.Flags&mftOutputStreamProvidesSamples != 0
		if !provides {
			size := info.Size
			if size == 0 {
				size = uint32(len(nv12))
			}
			var err error
			outSample, err = emptySample(size)
			if err != nil {
				return e.annexBuf, err
			}
		}
		buf := mftOutputDataBuffer{Sample: outSample}
		var status uint32
		hr := comCall(e.transform, 25, 0, 1, uintptr(unsafe.Pointer(&buf)), uintptr(unsafe.Pointer(&status)))
		if buf.Events != 0 {
			release(buf.Events)
			buf.Events = 0
		}
		if buf.Sample != 0 {
			payload := e.sampleBytesInto(buf.Sample)
			e.annexBuf = append(e.annexBuf, payload...)
			release(buf.Sample)
		} else if outSample != 0 {
			release(outSample)
		}
		if hr == mfETransformNeedMoreInput {
			break
		}
		if hr == mfETransformStreamChange {
			continue
		}
		if hr != 0 {
			if len(e.annexBuf) > 0 {
				break
			}
			diag.Errorf("%s", diag.HRESULT("ProcessOutput", hr))
			return nil, fmt.Errorf("ProcessOutput 0x%x", hr)
		}
		if len(e.annexBuf) > 0 && hr == 0 {
			// Keep draining while the MFT still has output.
			continue
		}
	}
	if e.async {
		e.drainAsyncEvents()
	}
	if len(e.annexBuf) == 0 {
		return nil, errNeedMoreInput
	}
	return e.annexBuf, nil
}

func (e *mfEncoder) activateHardwareH264() (uintptr, error) {
	heldActs, cands, err := enumerateHardwareH264()
	if err != nil {
		return 0, err
	}
	releaseHeld := func() {
		for _, item := range heldActs {
			release(item.act)
		}
	}
	wantLUID := e.captureLUID
	wantVendor := e.captureVendor
	if e.allowOtherHW {
		other, found := OtherHardwareEncoderOnCapture(cands, e.captureLUID, e.captureVendor, HWEncoderCandidate{})
		if !found {
			releaseHeld()
			return 0, fmt.Errorf("no hardware H.264 MFT on a different adapter")
		}
		wantLUID = other.AdapterLUID
		wantVendor = other.VendorID
		if wantVendor == 0 {
			switch EncoderVendor(other.Name) {
			case encoderVendorNVENC:
				wantVendor = 0x10DE
			case encoderVendorAMF:
				wantVendor = 0x1002
			case encoderVendorQSV:
				wantVendor = 0x8086
			}
		}
		diag.Printf("other-adapter select name=%q captureLUID=%#x mftLUID=%#x vendor=%#x", other.Name, e.captureLUID, other.AdapterLUID, wantVendor)
		if CrossAdapterBlacklisted(e.captureLUID, other.AdapterLUID, other.CLSID, other.Driver) {
			releaseHeld()
			return 0, fmt.Errorf("other-adapter hardware H.264 activate failed")
		}
	}
	chosen, reason, ok := SelectHardwareEncoder(cands, wantLUID, wantVendor)
	if e.allowOtherHW && ok && chosen.AdapterLUID != 0 && chosen.AdapterLUID == e.captureLUID {
		ok = false
		reason = "refusing capture adapter for other-adapter hardware"
	}
	if e.allowOtherHW && ok && EncoderVendor(chosen.Name) == vendorFromAdapter(e.captureVendor) && e.captureVendor != 0 {
		ok = false
		reason = "refusing capture vendor for other-adapter hardware"
	}
	if e.captureLUID != 0 && !e.allowOtherHW {
		if reason, skipped := QSVSessionSkipped(e.captureLUID); skipped {
			releaseHeld()
			diag.Printf("encoder path captureLUID=%#x selected=QSV result=session-skip reason=%s fallback=other-adapter", e.captureLUID, reason)
			return 0, fmt.Errorf("%s", QSVSkipError())
		}
		chosen, reason, ok = SelectHardwareEncoder(cands, e.captureLUID, e.captureVendor)
	}
	if e.captureLUID == 0 && e.captureVendor == 0 && !e.allowOtherHW {
		releaseHeld()
		return 0, fmt.Errorf("capture adapter not bound")
	}
	tryActivate := func(act uintptr, name string, luid uint64) (uintptr, bool) {
		var transform uintptr
		hr := comCall(act, 33, uintptr(unsafe.Pointer(&iidIMFTransform)), uintptr(unsafe.Pointer(&transform)))
		if hr != 0 || transform == 0 {
			return 0, false
		}
		if transformIsAsync(transform) {
			if err := unlockAsyncTransform(transform); err != nil {
				release(transform)
				return 0, false
			}
		}
		if transformD3D11Aware(transform) && !e.allowOtherHW {
			if err := e.attachD3DManager(transform); err != nil {
				diag.Errorf("hardware H.264 MFT %q rejected D3D11 manager: %v", name, err)
				release(transform)
				return 0, false
			}
		}
		e.hwName = name
		e.encoderLUID = luid
		if e.encoderLUID == 0 {
			e.encoderLUID = transformAdapterLUID(transform)
		}
		e.mftCLSID = activateCLSID(act)
		e.driverVersion = adapterDriverVersion(e.encoderLUID)
		deviceLUID := uint64(0)
		if e.d3dDevice != 0 {
			deviceLUID = deviceAdapterLUID(e.d3dDevice)
		}
		diag.Printf("encoder select name=%q captureLUID=%#x mftLUID=%#x deviceLUID=%#x vendor=%#x reason=%s", name, e.captureLUID, e.encoderLUID, deviceLUID, wantVendor, reason)
		return transform, true
	}
	if ok {
		for _, item := range heldActs {
			if item.cand.Name == chosen.Name && (chosen.AdapterLUID == 0 || item.cand.AdapterLUID == chosen.AdapterLUID) {
				if transform, activated := tryActivate(item.act, item.cand.Name, item.cand.AdapterLUID); activated {
					releaseHeld()
					return transform, nil
				}
			}
		}
		releaseHeld()
		return 0, fmt.Errorf("matched hardware H.264 activate failed")
	}
	if e.allowOtherHW {
		releaseHeld()
		return 0, fmt.Errorf("other-adapter hardware H.264 activate failed")
	}
	if e.captureLUID != 0 || e.captureVendor != 0 {
		releaseHeld()
		diag.Printf("encoder refuse unmatched hardware MFT captureLUID=%#x vendor=%#x reason=%s", e.captureLUID, e.captureVendor, reason)
		return 0, fmt.Errorf("no adapter-matched hardware H.264 MFT")
	}
	for _, item := range heldActs {
		if Blacklisted(item.cand.AdapterLUID, item.cand.CLSID, item.cand.Driver) {
			continue
		}
		if transform, activated := tryActivate(item.act, item.cand.Name, item.cand.AdapterLUID); activated {
			releaseHeld()
			return transform, nil
		}
	}
	releaseHeld()
	return 0, fmt.Errorf("hardware H.264 activate failed")
}

type heldHardwareMFT struct {
	act  uintptr
	cand HWEncoderCandidate
}

func enumerateHardwareH264() ([]heldHardwareMFT, []HWEncoderCandidate, error) {
	heldActs := make([]heldHardwareMFT, 0, 4)
	cands := make([]HWEncoderCandidate, 0, 4)
	seen := map[string]bool{}
	add := func(act uintptr, enumLUID uint64, vendor uint32) {
		if act == 0 {
			return
		}
		name := activateFriendlyName(act)
		attr := activateAdapterLUID(act)
		luid := AssignMFTAdapterLUID(attr, enumLUID)
		if attr == 0 && enumLUID != 0 && vendor != 0 {
			want := vendorFromAdapter(vendor)
			got := EncoderVendor(name)
			if want != encoderVendorOther && got != encoderVendorOther && got != want {
				// MFTEnum2 ignored the adapter filter. Do not stamp this MFT
				// with an adapter it does not belong to.
				release(act)
				return
			}
		}
		key := name + "|" + activateCLSID(act) + "|" + formatLUID(luid)
		if seen[key] {
			release(act)
			return
		}
		seen[key] = true
		if vendor == 0 {
			switch EncoderVendor(name) {
			case encoderVendorNVENC:
				vendor = 0x10DE
			case encoderVendorAMF:
				vendor = 0x1002
			case encoderVendorQSV:
				vendor = 0x8086
			}
		}
		cand := HWEncoderCandidate{Name: name, AdapterLUID: luid, VendorID: vendor, CLSID: activateCLSID(act), Driver: adapterDriverVersion(luid)}
		heldActs = append(heldActs, heldHardwareMFT{act: act, cand: cand})
		if Blacklisted(cand.AdapterLUID, cand.CLSID, cand.Driver) {
			diag.Printf("encoder skip blacklisted MFT name=%q luid=%#x clsid=%s mode=matched", cand.Name, cand.AdapterLUID, cand.CLSID)
			return
		}
		cands = append(cands, cand)
	}

	adapters := listDXGIAdapters()
	enumerated := false
	for _, adapter := range adapters {
		if adapter.LUID == 0 || adapter.Software || adapter.Virtual {
			continue
		}
		acts, err := enumHardwareH264OnAdapter(adapter.LUID)
		if err != nil {
			continue
		}
		enumerated = true
		for _, act := range acts {
			add(act, adapter.LUID, adapter.Vendor)
		}
	}
	if !enumerated || len(heldActs) == 0 {
		acts, err := enumHardwareH264OnAdapter(0)
		if err != nil && len(heldActs) == 0 {
			return nil, nil, err
		}
		for _, act := range acts {
			add(act, 0, 0)
		}
	}
	if len(heldActs) == 0 {
		return nil, nil, fmt.Errorf("no hardware H.264 MFT")
	}
	fillMissingMFTLUIDs(heldActs, cands, adapters)
	return heldActs, cands, nil
}

func fillMissingMFTLUIDs(held []heldHardwareMFT, cands []HWEncoderCandidate, adapters []PhysicalAdapter) {
	unique := map[uint32]uint64{}
	count := map[uint32]int{}
	for _, adapter := range adapters {
		if adapter.LUID == 0 || adapter.Software || adapter.Virtual || adapter.Vendor == 0 {
			continue
		}
		count[adapter.Vendor]++
		unique[adapter.Vendor] = adapter.LUID
	}
	assign := func(cand *HWEncoderCandidate) {
		if cand.AdapterLUID != 0 {
			return
		}
		vendor := cand.VendorID
		if vendor == 0 {
			switch EncoderVendor(cand.Name) {
			case encoderVendorNVENC:
				vendor = 0x10DE
			case encoderVendorQSV:
				vendor = 0x8086
			case encoderVendorAMF:
				vendor = 0x1002
			}
		}
		if count[vendor] == 1 {
			cand.AdapterLUID = unique[vendor]
			cand.VendorID = vendor
			cand.Driver = adapterDriverVersion(cand.AdapterLUID)
		}
	}
	for i := range held {
		assign(&held[i].cand)
	}
	for i := range cands {
		assign(&cands[i])
	}
}

func formatLUID(luid uint64) string {
	return fmt.Sprintf("%x", luid)
}

func enumHardwareH264OnAdapter(adapterLUID uint64) ([]uintptr, error) {
	mfplat := windows.NewLazySystemDLL("mfplat.dll")
	category := guidMFTCategoryVideoEncoder
	outInfo := mftRegisterTypeInfo{Major: guidMFMediaTypeVideo, Sub: guidMFVideoFormatH264}
	var attrs uintptr
	if adapterLUID != 0 {
		if err := mfCreateAttributes(&attrs); err != nil {
			return nil, err
		}
		defer release(attrs)
		setUINT64(attrs, guidMFTEnumAdapterLUID, adapterLUID)
	}
	var activates uintptr
	var count uint32
	var hr uintptr
	if enum2 := mfplat.NewProc("MFTEnum2"); enum2.Find() == nil {
		hr, _, _ = enum2.Call(
			uintptr(unsafe.Pointer(&category)),
			mftEnumFlagHardware|mftEnumFlagSortAndFilter,
			0,
			uintptr(unsafe.Pointer(&outInfo)),
			attrs,
			uintptr(unsafe.Pointer(&activates)),
			uintptr(unsafe.Pointer(&count)),
		)
	} else {
		enum := mfplat.NewProc("MFTEnumEx")
		if err := enum.Find(); err != nil {
			return nil, err
		}
		hr, _, _ = enum.Call(
			uintptr(unsafe.Pointer(&category)),
			mftEnumFlagHardware|mftEnumFlagSortAndFilter,
			0,
			uintptr(unsafe.Pointer(&outInfo)),
			uintptr(unsafe.Pointer(&activates)),
			uintptr(unsafe.Pointer(&count)),
		)
	}
	if hr != 0 || count == 0 || activates == 0 {
		return nil, fmt.Errorf("no hardware H.264 MFT")
	}
	defer coTaskMemFree(activates)
	ptrs := unsafe.Slice((*uintptr)(winptr.FromUintptr(activates)), count)
	out := make([]uintptr, 0, count)
	for i := uint32(0); i < count; i++ {
		if ptrs[i] != 0 {
			out = append(out, ptrs[i])
		}
	}
	return out, nil
}

func mfCreateAttributes(out *uintptr) error {
	proc := windows.NewLazySystemDLL("mfplat.dll").NewProc("MFCreateAttributes")
	if err := proc.Find(); err != nil {
		return err
	}
	hr, _, _ := proc.Call(uintptr(unsafe.Pointer(out)), 1)
	if hr != 0 || out == nil || *out == 0 {
		return fmt.Errorf("MFCreateAttributes 0x%x", hr)
	}
	return nil
}

func activateAdapterLUID(act uintptr) uint64 {
	if act == 0 {
		return 0
	}
	key := guidMFTEnumAdapterLUID
	var packed uint64
	if hr := comCall(act, 8, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&packed))); hr == 0 && packed != 0 {
		return packed
	}
	var blob [8]byte
	var size uint32
	if hr := comCall(act, 15, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&blob[0])), 8, uintptr(unsafe.Pointer(&size))); hr == 0 && size >= 8 {
		return uint64(blob[0]) | uint64(blob[1])<<8 | uint64(blob[2])<<16 | uint64(blob[3])<<24 | uint64(blob[4])<<32 | uint64(blob[5])<<40 | uint64(blob[6])<<48 | uint64(blob[7])<<56
	}
	return 0
}

func transformAdapterLUID(transform uintptr) uint64 {
	var attrs uintptr
	if hr := comCall(transform, 8, uintptr(unsafe.Pointer(&attrs))); hr != 0 || attrs == 0 {
		return 0
	}
	defer release(attrs)
	key := guidMFTEnumAdapterLUID
	var packed uint64
	if hr := comCall(attrs, 8, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&packed))); hr == 0 && packed != 0 {
		return packed
	}
	return 0
}

type mftRegisterTypeInfo struct {
	Major windows.GUID
	Sub   windows.GUID
}

const (
	meTransformNeedInput  = 601
	meTransformHaveOutput = 602
	mfEventFlagNoWait     = 0x00000001
)

func unlockAsyncTransform(transform uintptr) error {
	var attrs uintptr
	if hr := comCall(transform, 8, uintptr(unsafe.Pointer(&attrs))); hr != 0 || attrs == 0 {
		return fmt.Errorf("GetAttributes 0x%x", hr)
	}
	defer release(attrs)
	key := guid(0xe5666d6b, 0x3422, 0x4eb6, 0xa4, 0x21, 0xda, 0x7d, 0xb1, 0xf8, 0xe2, 0x07)
	if hr := comCall(attrs, 21, uintptr(unsafe.Pointer(&key)), 1); hr != 0 {
		return fmt.Errorf("MF_TRANSFORM_ASYNC_UNLOCK 0x%x", hr)
	}
	return nil
}

func (e *mfEncoder) eventGenerator() uintptr {
	if e.events != 0 {
		return e.events
	}
	gen, err := queryInterface(e.transform, &iidIMFMediaEventGenerator)
	if err != nil {
		return 0
	}
	e.events = gen
	return gen
}

func (e *mfEncoder) noteAsyncEvent(kind uint32) {
	switch kind {
	case meTransformNeedInput:
		e.needInputCount++
	case meTransformHaveOutput:
		e.haveOutputCount++
	}
}

func (e *mfEncoder) takeAsyncEvent(want uint32) bool {
	if want == meTransformNeedInput && e.needInputCount > 0 {
		e.needInputCount--
		return true
	}
	if want == meTransformHaveOutput && e.haveOutputCount > 0 {
		e.haveOutputCount--
		return true
	}
	return false
}

func (e *mfEncoder) pumpAsyncEvent() bool {
	gen := e.eventGenerator()
	if gen == 0 {
		return false
	}
	var event uintptr
	rawHR := comCall(gen, imfMediaEventGeneratorGetEvent, mfEventFlagNoWait, uintptr(unsafe.Pointer(&event)))
	hr := uint32(rawHR)
	if MfNoEventsAvailable(rawHR) || (hr == 0 && event == 0) {
		return false
	}
	if hr != 0 || event == 0 {
		if !MfNoEventsAvailable(rawHR) {
			diag.Errorf("%s", diag.HRESULT("IMFMediaEventGenerator.GetEvent", uintptr(hr)))
		}
		return false
	}
	var kind uint32
	typeHR := uint32(comCall(event, imfMediaEventGetType, uintptr(unsafe.Pointer(&kind))))
	release(event)
	if typeHR != 0 {
		diag.Errorf("%s", diag.HRESULT("IMFMediaEvent.GetType", uintptr(typeHR)))
		return false
	}
	e.noteAsyncEvent(kind)
	return true
}

func (e *mfEncoder) collectAsyncEvents(timeout time.Duration, ready func() bool) error {
	if e.eventGenerator() == 0 {
		return fmt.Errorf("async MFT has no event generator")
	}
	if timeout <= 0 {
		timeout = 40 * time.Millisecond
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if e.pumpAsyncEvent() {
			if ready() {
				return nil
			}
			continue
		}
		if ready() {
			return nil
		}
		time.Sleep(time.Millisecond)
	}
	if ready() {
		return nil
	}
	return fmt.Errorf("timed out waiting for MFT events")
}

func (e *mfEncoder) drainAsyncEvents() {
	for e.pumpAsyncEvent() {
	}
}

func (e *mfEncoder) waitAsyncEvent(want uint32, timeout time.Duration) error {
	// Drain every queued event. HaveOutput and NeedInput can arrive in either
	// order, and blocking on a single type drops the other.
	e.drainAsyncEvents()
	if e.takeAsyncEvent(want) {
		return nil
	}
	if err := e.collectAsyncEvents(timeout, func() bool {
		e.drainAsyncEvents()
		if want == meTransformNeedInput {
			return e.needInputCount > 0
		}
		if want == meTransformHaveOutput {
			return e.haveOutputCount > 0
		}
		return false
	}); err != nil {
		e.drainAsyncEvents()
		if e.takeAsyncEvent(want) {
			return nil
		}
		if want == meTransformHaveOutput {
			return errNeedMoreInput
		}
		e.needInputCount = 0
		e.haveOutputCount = 0
		return fmt.Errorf("timed out waiting for MFT event %d", want)
	}
	if e.takeAsyncEvent(want) {
		return nil
	}
	if want == meTransformHaveOutput {
		return errNeedMoreInput
	}
	return fmt.Errorf("timed out waiting for MFT event %d", want)
}

func transformIsAsync(transform uintptr) bool {
	var attrs uintptr
	if hr := comCall(transform, 8, uintptr(unsafe.Pointer(&attrs))); hr != 0 || attrs == 0 {
		return false
	}
	defer release(attrs)
	key := guid(0xf81a699a, 0x649a, 0x497d, 0x8c, 0x73, 0x29, 0xf8, 0xfe, 0xd6, 0xad, 0x7a)
	var async uint32
	if hr := comCall(attrs, 7, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&async))); hr != 0 {
		return false
	}
	return async != 0
}

func activateSoftwareH264() (uintptr, error) {
	var transform uintptr
	hr := coCreate(&clsidCMSH264EncoderMFT, &iidIMFTransform, &transform)
	if hr != 0 || transform == 0 {
		return 0, fmt.Errorf("CMSH264EncoderMFT 0x%x", hr)
	}
	return transform, nil
}

func sampleFromBytes(data []byte, sampleTime, duration int64) (uintptr, error) {
	buf, err := mfCreateMemoryBuffer(uint32(len(data)))
	if err != nil {
		return 0, err
	}
	var ptr uintptr
	if hr := comCall(buf, 3, uintptr(unsafe.Pointer(&ptr)), 0, 0); hr != 0 || ptr == 0 {
		release(buf)
		return 0, fmt.Errorf("Lock 0x%x", hr)
	}
	copy(unsafe.Slice((*byte)(winptr.FromUintptr(ptr)), len(data)), data)
	comCall(buf, 4)
	comCall(buf, 6, uintptr(len(data)))
	sample, err := mfCreateSample()
	if err != nil {
		release(buf)
		return 0, err
	}
	comCall(sample, 42, buf)
	release(buf)
	comCall(sample, 36, uintptr(sampleTime)) // SetSampleTime, 100ns units
	if duration <= 0 {
		duration = FrameDurationHNS(60)
	}
	comCall(sample, 38, uintptr(duration))
	return sample, nil
}

func emptySample(size uint32) (uintptr, error) {
	buf, err := mfCreateMemoryBuffer(size)
	if err != nil {
		return 0, err
	}
	sample, err := mfCreateSample()
	if err != nil {
		release(buf)
		return 0, err
	}
	comCall(sample, 42, buf)
	release(buf)
	return sample, nil
}

func sampleBytes(sample uintptr) []byte {
	var buf uintptr
	if hr := comCall(sample, 41, uintptr(unsafe.Pointer(&buf))); hr != 0 || buf == 0 {
		return nil
	}
	defer release(buf)
	var ptr uintptr
	var length uint32
	if hr := comCall(buf, 3, uintptr(unsafe.Pointer(&ptr)), 0, uintptr(unsafe.Pointer(&length))); hr != 0 || ptr == 0 {
		return nil
	}
	defer comCall(buf, 4)
	if length == 0 {
		comCall(buf, 5, uintptr(unsafe.Pointer(&length)))
	}
	out := make([]byte, length)
	copy(out, unsafe.Slice((*byte)(winptr.FromUintptr(ptr)), length))
	return out
}

func (e *mfEncoder) sampleBytesInto(sample uintptr) []byte {
	payload := sampleBytes(sample)
	if len(payload) == 0 {
		return payload
	}
	need := len(payload)
	if cap(e.outBuf) < need {
		e.outBuf = make([]byte, need)
	}
	e.outBuf = e.outBuf[:need]
	copy(e.outBuf, payload)
	return e.outBuf
}

func codecAPI(transform uintptr) uintptr {
	api, err := queryInterface(transform, &iidICodecAPI)
	if err != nil {
		return 0
	}
	return api
}

func codecSetBool(transform uintptr, key windows.GUID, value bool) error {
	api := codecAPI(transform)
	if api == 0 {
		return fmt.Errorf("ICodecAPI unavailable")
	}
	defer release(api)
	var v variant
	v.VT = 11
	if value {
		v.Val = 0xffff
	}
	return hrErr(comCall(api, 9, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&v))), "SetValue")
}

func codecSetUint(transform uintptr, key windows.GUID, value uint32) error {
	api := codecAPI(transform)
	if api == 0 {
		return fmt.Errorf("ICodecAPI unavailable")
	}
	defer release(api)
	var v variant
	v.VT = 19
	v.Val = uint64(value)
	return hrErr(comCall(api, 9, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&v))), "SetValue")
}

func codecGetUint(transform uintptr, key windows.GUID) (uint32, error) {
	api := codecAPI(transform)
	if api == 0 {
		return 0, fmt.Errorf("ICodecAPI unavailable")
	}
	defer release(api)
	var v variant
	hr := comCall(api, 8, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&v)))
	if err := hrErr(hr, "GetValue"); err != nil {
		return 0, err
	}
	return uint32(v.Val), nil
}

func applyRateControl(transform uintptr, bitrate int, maxQP int) int {
	peak := MaxBitRateForTarget(bitrate)
	mode := "PeakConstrainedVBR"
	if err := codecSetUint(transform, guidAVEncCommonRateControlMode, 1); err != nil { // PeakConstrainedVBR
		peakVBROnce.Do(func() {
			diag.Printf("ICodecAPI PeakConstrainedVBR unavailable: %v", err)
		})
		// NVENC often rejects PeakConstrainedVBR (0x80070057 / 0x80004001) and then
		// ignores a bare mean-bitrate set. CBR is the fallback that actually spends the target.
		if err := codecSetUint(transform, guidAVEncCommonRateControlMode, 0); err != nil {
			cbrOnce.Do(func() {
				diag.Printf("ICodecAPI CBR unavailable: %v", err)
			})
			mode = "mean"
		} else {
			mode = "CBR"
		}
	}
	_ = codecSetUint(transform, guidAVEncCommonMeanBitRate, uint32(bitrate))
	if mode == "PeakConstrainedVBR" {
		if err := codecSetUint(transform, guidAVEncCommonMaxBitRate, uint32(peak)); err != nil {
			diag.Printf("ICodecAPI AVEncCommonMaxBitRate unavailable: %v", err)
		}
	}
	if maxQP > 0 {
		if err := codecSetUint(transform, guidAVEncVideoMaxQP, uint32(maxQP)); err != nil {
			maxQPOnce.Do(func() {
				diag.Printf("ICodecAPI AVEncVideoMaxQP unavailable: %v", err)
			})
		}
	}
	readback, err := codecGetUint(transform, guidAVEncCommonMeanBitRate)
	if err != nil {
		diag.Printf("ICodecAPI rate control %s mean=%d max=%d qp=%d readback=unavailable err=%v", mode, bitrate, peak, maxQP, err)
		return bitrate
	}
	diag.Printf("ICodecAPI rate control %s mean=%d max=%d qp=%d readback=%d", mode, bitrate, peak, maxQP, readback)
	if readback == 0 || int(readback) < bitrate/2 {
		return bitrate
	}
	return int(readback)
}

func applyLowLatencyCodecAPI(transform uintptr, qualityVsSpeed int) {
	applied := make([]string, 0, 3)
	if err := codecSetBool(transform, guidAVLowLatencyMode, true); err == nil {
		applied = append(applied, "AVLowLatencyMode")
	}
	if err := codecSetUint(transform, guidAVEncMPVDefaultBPictureCount, 0); err == nil {
		applied = append(applied, "AVEncMPVDefaultBPictureCount=0")
	}
	if err := codecSetUint(transform, guidAVEncCommonQualityVsSpeed, uint32(qualityVsSpeed)); err == nil {
		applied = append(applied, fmt.Sprintf("AVEncCommonQualityVsSpeed=%d", qualityVsSpeed))
	}
	if len(applied) == 0 {
		diag.Printf("ICodecAPI low-latency properties unavailable")
		return
	}
	diag.Printf("ICodecAPI applied %s", joinComma(applied))
}

func joinComma(parts []string) string {
	if len(parts) == 0 {
		return ""
	}
	out := parts[0]
	for _, part := range parts[1:] {
		out += ", " + part
	}
	return out
}

type variant struct {
	VT  uint16
	_   [6]byte
	Val uint64
	_   [8]byte
}

func setGUID(attrs uintptr, key, value windows.GUID) {
	comCall(attrs, 24, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&value)))
}
func setUINT32(attrs uintptr, key windows.GUID, value uint32) {
	comCall(attrs, 21, uintptr(unsafe.Pointer(&key)), uintptr(value))
}
func setUINT64(attrs uintptr, key windows.GUID, value uint64) {
	comCall(attrs, 22, uintptr(unsafe.Pointer(&key)), uintptr(value))
}
func setSize(attrs uintptr, key windows.GUID, width, height uint32) {
	setUINT64(attrs, key, uint64(width)<<32|uint64(height))
}
func setRatio(attrs uintptr, key windows.GUID, num, den uint32) {
	setUINT64(attrs, key, uint64(num)<<32|uint64(den))
}

func mfStartup() error {
	proc := windows.NewLazySystemDLL("mfplat.dll").NewProc("MFStartup")
	if err := proc.Find(); err != nil {
		return err
	}
	r1, _, err := proc.Call(mfVersion, 0)
	if r1 != 0 {
		return fmt.Errorf("MFStartup: %v", err)
	}
	return nil
}
func mfShutdown() {
	proc := windows.NewLazySystemDLL("mfplat.dll").NewProc("MFShutdown")
	if proc.Find() == nil {
		proc.Call()
	}
}
func mfCreateMediaType() (uintptr, error) {
	proc := windows.NewLazySystemDLL("mfplat.dll").NewProc("MFCreateMediaType")
	var out uintptr
	r1, _, err := proc.Call(uintptr(unsafe.Pointer(&out)))
	if r1 != 0 || out == 0 {
		return 0, fmt.Errorf("MFCreateMediaType: %v", err)
	}
	return out, nil
}
func mfCreateSample() (uintptr, error) {
	proc := windows.NewLazySystemDLL("mfplat.dll").NewProc("MFCreateSample")
	var out uintptr
	r1, _, err := proc.Call(uintptr(unsafe.Pointer(&out)))
	if r1 != 0 || out == 0 {
		return 0, fmt.Errorf("MFCreateSample: %v", err)
	}
	return out, nil
}
func mfCreateMemoryBuffer(size uint32) (uintptr, error) {
	proc := windows.NewLazySystemDLL("mfplat.dll").NewProc("MFCreateMemoryBuffer")
	var out uintptr
	r1, _, err := proc.Call(uintptr(size), uintptr(unsafe.Pointer(&out)))
	if r1 != 0 || out == 0 {
		return 0, fmt.Errorf("MFCreateMemoryBuffer: %v", err)
	}
	return out, nil
}
func coCreate(clsid, iid *windows.GUID, out *uintptr) uintptr {
	proc := windows.NewLazySystemDLL("ole32.dll").NewProc("CoCreateInstance")
	r1, _, _ := proc.Call(uintptr(unsafe.Pointer(clsid)), 0, clsctxInprocServer, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(out)))
	return r1
}
func coTaskMemFree(p uintptr) {
	proc := windows.NewLazySystemDLL("ole32.dll").NewProc("CoTaskMemFree")
	if proc.Find() == nil {
		proc.Call(p)
	}
}

func queryInterface(unk uintptr, iid *windows.GUID) (uintptr, error) {
	var out uintptr
	if hr := comCall(unk, 0, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&out))); QueryInterfaceFailed(hr, out) {
		return 0, fmt.Errorf("QueryInterface 0x%x", hr)
	}
	return out, nil
}
func release(unk uintptr) {
	if unk != 0 {
		comCall(unk, 2)
	}
}
func comCall(this uintptr, index int, args ...uintptr) uintptr {
	if this == 0 {
		return 0x80004003
	}
	vtbl := *(*uintptr)(winptr.FromUintptr(this))
	method := *(*uintptr)(unsafe.Add(winptr.FromUintptr(vtbl), uintptr(index)*unsafe.Sizeof(uintptr(0))))
	all := append([]uintptr{this}, args...)
	hr, _, _ := syscall.SyscallN(method, all...)
	return hr
}
func hrErr(hr uintptr, what string) error {
	if hr != 0 {
		return fmt.Errorf("%s 0x%x", what, hr)
	}
	return nil
}

func guid(d1 uint32, d2, d3 uint16, b ...byte) windows.GUID {
	var g windows.GUID
	g.Data1, g.Data2, g.Data3 = d1, d2, d3
	copy(g.Data4[:], b)
	return g
}

var (
	iidTexture2D                     = guid(0x6f15aaf2, 0xd208, 0x4e89, 0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c)
	iidIMFTransform                  = guid(0xbf94c121, 0x5b05, 0x4e6f, 0x80, 0x00, 0xba, 0x59, 0x89, 0x61, 0x41, 0x4d)
	iidIMFMediaEventGenerator        = guid(0x2cd0bd52, 0xbcd5, 0x4b89, 0xb6, 0x2c, 0xea, 0xdc, 0x0c, 0x03, 0x1e, 0x7d)
	iidICodecAPI                     = guid(0x901db4c7, 0x31ce, 0x41a2, 0x85, 0xdc, 0x8f, 0xa0, 0xbf, 0x41, 0xb8, 0xda)
	clsidCMSH264EncoderMFT           = guid(0x6ca50344, 0x051a, 0x4ded, 0x97, 0x79, 0xa4, 0x33, 0x05, 0x16, 0x5e, 0x35)
	guidMFTCategoryVideoEncoder      = guid(0xf79eac7d, 0xe545, 0x4387, 0xbd, 0xee, 0xd6, 0x47, 0xd7, 0xbd, 0xe4, 0x2a)
	guidMFMediaTypeVideo             = guid(0x73646976, 0x0000, 0x0010, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71)
	guidMFVideoFormatNV12            = guid(0x3231564e, 0x0000, 0x0010, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71)
	guidMFVideoFormatH264            = guid(0x34363248, 0x0000, 0x0010, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71)
	guidMFMTMajorType                = guid(0x48eba18e, 0xf8c9, 0x4687, 0xbf, 0x11, 0x0a, 0x74, 0xc9, 0xf9, 0x6a, 0x8f)
	guidMFMTSubtype                  = guid(0xf7e34c9a, 0x42e8, 0x4714, 0xb7, 0x4b, 0xcb, 0x29, 0xd7, 0x2c, 0x35, 0xe5)
	guidMFMTAvgBitrate               = guid(0x20332624, 0xfb0d, 0x4d9e, 0xbd, 0x0d, 0xcb, 0xf6, 0x78, 0x6c, 0x10, 0x2e)
	guidMFMTFrameSize                = guid(0x1652c33d, 0xd6b2, 0x4012, 0xb8, 0x34, 0x72, 0x03, 0x08, 0x49, 0xa3, 0x7d)
	guidMFMTFrameRate                = guid(0xc459a2e8, 0x3d2c, 0x4e44, 0xb1, 0x32, 0xfe, 0xe5, 0x15, 0x6c, 0x7b, 0xb0)
	guidMFMTPixelAspect              = guid(0xc6376a1e, 0x8d0a, 0x4027, 0xbe, 0x45, 0x6d, 0x9a, 0x0a, 0xd3, 0x9b, 0xb6)
	guidMFMTInterlaceMode            = guid(0xe2724bb8, 0xe676, 0x4806, 0xb4, 0xb2, 0xa8, 0xd6, 0xef, 0xb4, 0x4c, 0xcd)
	guidMFMTMpeg2Profile             = guid(0xad76a80b, 0x2d5c, 0x4e0b, 0xb3, 0x75, 0x64, 0xe5, 0x20, 0x13, 0x70, 0x36)
	guidMFMTMpeg2Level               = guid(0x96f66574, 0x11c5, 0x4015, 0x86, 0x66, 0xbf, 0xf5, 0x16, 0x43, 0x6d, 0xa7)
	guidAVEncCommonLowLatency        = guid(0x9d3ecd55, 0x89e8, 0x490a, 0x97, 0x0a, 0x0c, 0x95, 0x48, 0xd5, 0xa5, 0x6e)
	guidAVEncCommonMeanBitRate       = guid(0xf7222374, 0x2144, 0x4815, 0xb5, 0x50, 0xa3, 0x7f, 0x8e, 0x12, 0xee, 0x52)
	guidAVEncVideoForceKeyFrame      = guid(0x398c1b98, 0x8353, 0x475a, 0x9e, 0xf2, 0x8f, 0x26, 0x5d, 0x26, 0x03, 0x45)
	guidAVLowLatencyMode             = guid(0x9c27891a, 0xed7a, 0x40e1, 0x88, 0xe8, 0xb2, 0x27, 0x27, 0xa0, 0x24, 0xee)
	guidAVEncMPVDefaultBPictureCount = guid(0x8d390aac, 0xdc5c, 0x4200, 0xb5, 0x7f, 0x81, 0x4d, 0x04, 0xba, 0xba, 0xb2)
	guidAVEncCommonQualityVsSpeed    = guid(0x98332df8, 0x03cd, 0x476b, 0x89, 0xfa, 0x3f, 0x9e, 0x44, 0x2d, 0xec, 0x9f)
	guidAVEncCommonRateControlMode   = guid(0x1c0608e9, 0x370c, 0x4710, 0x8a, 0x58, 0xcb, 0x61, 0x81, 0xc4, 0xd4, 0x23)
	guidAVEncCommonMaxBitRate        = guid(0x9651eae4, 0x39b9, 0x4ebf, 0x85, 0xef, 0xd7, 0xf4, 0x44, 0xec, 0x74, 0x65)
	guidAVEncVideoMaxQP              = guid(0x3daf6f66, 0xa6a7, 0x45e0, 0xa8, 0xe5, 0xf2, 0x74, 0x3f, 0x46, 0xa3, 0xa2)
	guidMFSaD3D11Aware               = guid(0x206b4fc8, 0xfcf9, 0x4c51, 0xaf, 0xe3, 0x97, 0x64, 0x36, 0x9e, 0x33, 0xa0)
	guidMFTFriendlyName              = guid(0x314ffbae, 0x5b41, 0x4c95, 0x9c, 0x19, 0x4e, 0x7d, 0x58, 0x6f, 0xac, 0xe3)
	guidMFTEnumAdapterLUID           = guid(0x1d39518c, 0xe220, 0x4da8, 0xa0, 0x7c, 0x39, 0xc1, 0x3c, 0x1c, 0x5d, 0x0e)
	guidMFTTransformCLSID            = guid(0x6821c42b, 0x65a4, 0x4e82, 0x99, 0xbc, 0x9a, 0x88, 0x20, 0x5e, 0xcd, 0x0c)
	guidMFMTMPEGSequenceHeader       = guid(0x3c036de7, 0x3ad0, 0x4c9e, 0x92, 0x16, 0xee, 0x6d, 0x6a, 0xc2, 0x1c, 0xb3)
)
