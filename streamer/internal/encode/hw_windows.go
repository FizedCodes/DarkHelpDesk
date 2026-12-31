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
	adapterLUID       uint64
	adapterVendor     uint32
	gpu               *gpuConverter
	gpuConvert        bool
	gpuLogged         bool
	convertChosen     bool
	recovery          HWRecovery
	selection         EncoderSelection
	selectLogged      bool
	encoderLUID       uint64
	captureLUID       uint64
	srcTex            uintptr
	srcDevice         uintptr
	captureDevice     uintptr
	captureContext    uintptr
	ownsDevice        bool
	ladder            EncoderLadder
	forceCPUConvert   bool
	lastNeedInputAt   time.Time
	lastResyncAt      time.Time
}

func (e *mfEncoder) SetLowData(lowData bool) {
	e.mu.Lock()
	e.lowData = lowData
	e.mu.Unlock()
}

func (e *mfEncoder) SetFPS(fps int) {
	e.mu.Lock()
	fps = ClampFPS(fps)
	if e.fps == fps {
		e.mu.Unlock()
		return
	}
	e.fps = fps
	e.mu.Unlock()
}

func (e *mfEncoder) SetBitrateScale(scale float64) {
	if scale <= 0 {
		scale = 1
	}
	e.mu.Lock()
	if e.bitrateScale == scale {
		e.mu.Unlock()
		return
	}
	e.bitrateScale = scale
	e.mu.Unlock()
}

func (e *mfEncoder) frameRate() int {
	if e.fps <= 0 {
		return DefaultFPS()
	}
	return ClampFPS(e.fps)
}

func (e *mfEncoder) ConfiguredFPS() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.configuredFPS > 0 {
		return e.configuredFPS
	}
	return e.frameRate()
}

func (e *mfEncoder) TargetBitrate() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.bitrate
}

func (e *mfEncoder) logEncoderPath() {
	if e.hardware {
		name := e.hwName
		if name == "" {
			name = "hardware H.264 MFT"
		}
		diag.Printf("encoder=hw-h264 name=%q async=%v d3d11=%v path=%s", name, e.async, e.d3dAttached, e.Path())
		return
	}
	diag.Printf("encoder=sw-h264 name=%q async=%v path=%s", "CMSH264EncoderMFT", e.async, e.Path())
}

func (e *mfEncoder) Path() string {
	if e.transform == 0 {
		return PendingPath
	}
	return EncoderPathLabel(e.hwName, e.hardware, e.gpuConvert)
}

func (e *mfEncoder) BindAdapter(luid uint64, vendorID uint32) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if luid == 0 {
		diag.Printf("encoder bind skipped captureLUID=0x0 vendor=0x%x; keeping previous luid=%#x", vendorID, e.adapterLUID)
		if vendorID != 0 && e.adapterVendor == 0 {
			e.adapterVendor = vendorID
		}
		return
	}
	e.captureLUID = luid
	if e.adapterLUID == luid {
		if vendorID != 0 {
			e.adapterVendor = vendorID
		}
		return
	}
	if e.adapterLUID != 0 && e.transform != 0 {
		diag.Printf("encoder adapter change luid %#x -> %#x; rebuild once", e.adapterLUID, luid)
	}
	e.adapterLUID = luid
	if vendorID != 0 {
		e.adapterVendor = vendorID
	}
	e.selection = EncoderSelection{}
	e.selectLogged = false
	e.convertChosen = false
	e.captureDevice = 0
	e.captureContext = 0
	e.releaseD3D()
	if e.transform != 0 {
		if e.events != 0 {
			release(e.events)
			e.events = 0
		}
		release(e.transform)
		e.transform = 0
		e.width, e.height, e.bitrate = 0, 0, 0
	}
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

func openSoftwareH264Encoder() (Encoder, error) {
	return startEncoderThread(func() (Encoder, error) {
		if err := mfStartup(); err != nil {
			return nil, err
		}
		enc := &mfEncoder{}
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
	// Transform activation waits until BindAdapter supplies the capture LUID.
	return &mfEncoder{}, nil
}

func (e *mfEncoder) openTransform() error {
	var transform uintptr
	var err error
	hardware := false
	if UseSoftwareH264(e.hwFailed) {
		transform, err = activateSoftwareH264()
	} else {
		transform, err = e.activateHardwareH264()
		hardware = err == nil
		if err != nil {
			diag.Printf("hardware H.264 MFT unavailable: %v", err)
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
	if e.hardware && transformD3D11Aware(transform) && !e.d3dAttached {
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
	scale := e.bitrateScale
	if scale <= 0 {
		scale = 1
	}
	bitrate := BitrateForQualityScaled(slider, e.lowData, width, scale)
	qualityVsSpeed := QualityVsSpeed(slider)
	if EncoderReconfigureNeeded(e.transform != 0, e.width != width, e.height != height, e.qualityVsSpeed != qualityVsSpeed, e.configuredFPS != e.frameRate()) {
		if err := e.configure(width, height, bitrate, qualityVsSpeed); err != nil {
			return Encoded{}, err
		}
	} else if e.bitrate != bitrate && !BitrateChangeNeedsReconfigure() {
		applyRateControl(e.transform, bitrate)
		e.bitrate = bitrate
	}
	if e.forceCPUConvert {
		e.gpuConvert = false
		e.convertChosen = true
	}
	if !e.convertChosen {
		e.chooseConvertPath(width, height)
	}
	if MustUseCPUConvert(e.captureLUID, e.encoderLUID, e.gpuConvert) {
		if e.gpuConvert {
			diag.Printf("convert=CPU-convert cross-adapter captureLUID=%#x encoderLUID=%#x", e.captureLUID, e.encoderLUID)
		}
		e.gpuConvert = false
		e.ladder.NoteGPUReject()
	}
	var nv12Tex uintptr
	if e.gpuConvert {
		src := e.srcTex
		if e.srcDevice != 0 && e.d3dDevice != 0 && e.srcDevice != e.d3dDevice {
			src = 0
		}
		tex, convErr := e.convertBGRAToNV12GPU(width, height, bgra, src)
		if convErr == nil {
			nv12Tex = tex
		} else {
			diag.Printf("convert=CPU-convert GPU convert failed once: %v", convErr)
			e.gpuConvert = false
			e.convertChosen = true
			e.ladder.NoteGPUReject()
		}
	}
	e.nv12Buf = nil
	if nv12Tex == 0 {
		e.nv12Buf = BGRAToNV12Into(e.nv12Buf, width, height, bgra)
		if len(e.nv12Buf) == 0 {
			return Encoded{}, fmt.Errorf("nv12 conversion failed")
		}
	}
	nv12 := e.nv12Buf
	keyEvery := e.frameRate() * 2
	if keyEvery < 30 {
		keyEvery = 30
	}
	key := e.forceKey || e.frames%keyEvery == 0
	e.forceKey = false
	if key {
		_ = codecSetBool(e.transform, guidAVEncVideoForceKeyFrame, true)
	}
	annex, err := e.encodeNV12Input(nv12, nv12Tex, key)
	if err != nil && nv12Tex != 0 && err != errNeedMoreInput && GPUConvertShouldDowngrade(err) {
		diag.Printf("convert=CPU-convert DXGI sample rejected: %v", err)
		e.gpuConvert = false
		e.convertChosen = true
		e.ladder.NoteGPUReject()
		e.nv12Buf = BGRAToNV12Into(e.nv12Buf, width, height, bgra)
		nv12 = e.nv12Buf
		nv12Tex = 0
		annex, err = e.encodeNV12Input(nv12, 0, key)
	}
	if err == errNeedMoreInput {
		// Normal async encoder back-pressure; do not rebuild the MFT.
	} else if isNeedInputTimeout(err) || MFTNeedInputTimeout(err) {
		NoteMFTNeedInputTimeout()
		e.forceKey = true
		return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
	} else if err != nil && e.hardware && TransientHardwareError(err) {
		recreate, fallback, backoff := e.recovery.NoteFailure(time.Now())
		diag.Errorf("hardware encoder transient failure consecutive=%d recreate=%v fallback=%v: %v", e.recovery.Consecutive, recreate, fallback, err)
		if e.recovery.RateLimited && !recreate && !fallback {
			diag.Errorf("hardware encoder recreate rate limit reached: at most %d rebuilds per %s", RecreateRateLimit(), RecreateRateWindow())
			e.forceKey = true
			return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
		}
		if recreate {
			if resetErr := e.recreateHardware(width, height, bitrate, qualityVsSpeed); resetErr != nil {
				diag.Errorf("hardware encoder recreate failed: %v", resetErr)
			} else if backoff > 0 {
				time.Sleep(backoff)
			}
			e.forceKey = true
			return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
		}
		if fallback {
			if switchErr := e.switchToSoftware(width, height, bitrate, qualityVsSpeed); switchErr != nil {
				return Encoded{}, err
			}
			e.forceKey = true
			key = true
			_ = codecSetBool(e.transform, guidAVEncVideoForceKeyFrame, true)
			annex, err = e.encodeNV12Input(nv12, 0, true)
		}
	} else if err == nil {
		e.needInputTimeouts = 0
		e.recovery.OnSuccess()
		e.ladder.NoteGPUConvertSuccess()
	}
	if e.recovery.ShouldRetryHardware(time.Now()) && !e.hardware {
		diag.Printf("encoder=hw-h264 retrying hardware after software fallback")
		e.recovery.BeginHardwareRetry()
		e.hwFailed = false
		if resetErr := e.recreateHardware(width, height, bitrate, qualityVsSpeed); resetErr != nil {
			diag.Errorf("hardware retry failed: %v", resetErr)
			_ = e.switchToSoftware(width, height, bitrate, qualityVsSpeed)
		}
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
	if sps, pps := AnnexBParameterSets(annex); len(sps) > 0 && len(pps) > 0 {
		e.sps, e.pps = sps, pps
		if !e.loggedSPS {
			if codec := CodecFromSPS(sps); codec != "" {
				diag.Printf("H.264 SPS codec %s", codec)
				e.loggedSPS = true
			}
		}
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
	return Encoded{
		Codec:  "h264",
		Bytes:  FrameH264(AnnexBHasIDRWithParameterSets(annex) || (key && AnnexBIsKeyframe(annex)), ts, annex),
		Width:  width,
		Height: height,
		JPEG:   false,
	}, nil
}

func (e *mfEncoder) Codec() string { return "h264" }

func (e *mfEncoder) RequestKeyframe() {
	e.mu.Lock()
	e.forceKey = true
	e.mu.Unlock()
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
	if e.transform != 0 && e.async {
		for e.pumpAsyncEvent() {
		}
		if e.needInputCount == 0 {
			_ = e.waitAsyncEvent(meTransformNeedInput, 50*time.Millisecond)
		}
		if e.needInputCount > 0 {
			// Never rebuild the transform while METransformNeedInput is outstanding.
			e.resyncAsyncLockedForce()
		}
	}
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
	if e.hardware && transformD3D11Aware(e.transform) {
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
	applyRateControl(e.transform, bitrate)
	applyLowLatencyCodecAPI(e.transform, qualityVsSpeed)
	if hr := comCall(e.transform, 23, mftMessageNotifyBeginStreaming, 0); hr != 0 {
		diag.Errorf("%s", diag.HRESULT("NOTIFY_BEGIN_STREAMING", hr))
	}
	if hr := comCall(e.transform, 23, mftMessageNotifyStartOfStream, 0); hr != 0 {
		diag.Errorf("%s", diag.HRESULT("NOTIFY_START_OF_STREAM", hr))
	}
	if e.async {
		e.needInputCount = 0
		e.haveOutputCount = 0
		_ = e.eventGenerator()
		if err := e.collectAsyncEvents(3*time.Second, func() bool { return e.needInputCount > 0 }); err != nil {
			diag.Errorf("async MFT did not emit METransformNeedInput after START_OF_STREAM: %v", err)
		}
	}
	e.fps = int(fps)
	e.configuredFPS = int(fps)
	e.width, e.height, e.bitrate, e.qualityVsSpeed, e.frames, e.sampleTime = width, height, bitrate, qualityVsSpeed, 0, 0
	diag.Printf("encoder configured fps=%d bitrate=%d frameRate=%d/%d size=%dx%d", e.configuredFPS, bitrate, fps, 1, width, height)
	e.needInputTimeouts = 0
	e.forceKey = true
	e.sps, e.pps = nil, nil
	e.loggedSPS = false
	return nil
}

func isNeedInputTimeout(err error) bool {
	return err != nil && (err.Error() == "timed out waiting for MFT event 601" || err.Error() == "h264 encode failed: timed out waiting for MFT event 601")
}

func (e *mfEncoder) recreateHardware(width, height, bitrate, qualityVsSpeed int) error {
	diag.Printf("encoder=hw-h264 reset and recreate after transient failure")
	if e.events != 0 {
		release(e.events)
		e.events = 0
	}
	if e.transform != 0 {
		release(e.transform)
		e.transform = 0
	}
	e.width, e.height, e.bitrate = 0, 0, 0
	e.needInputCount = 0
	e.haveOutputCount = 0
	e.convertChosen = false
	if e.ladder.AllowGPUConvert() {
		e.gpuConvert = true
	}
	if err := e.openTransform(); err != nil {
		return err
	}
	return e.configure(width, height, bitrate, qualityVsSpeed)
}

func (e *mfEncoder) switchToSoftware(width, height, bitrate, qualityVsSpeed int) error {
	diag.Errorf("encoder=sw-h264 falling back from hardware H.264 to software H.264")
	e.hwFailed = true
	e.recovery.UsingSoftware = true
	e.recovery.SoftwareSince = time.Now()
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
	return e.encodeNV12Input(nv12, 0, key)
}

func (e *mfEncoder) encodeNV12Input(nv12 []byte, nv12Tex uintptr, key bool) ([]byte, error) {
	_ = key
	duration := FrameDurationHNS(e.frameRate())
	var sample uintptr
	var err error
	if nv12Tex != 0 {
		sample, err = sampleFromDXGITexture(nv12Tex, e.sampleTime, duration)
	} else {
		sample, err = sampleFromBytes(nv12, e.sampleTime, duration)
	}
	e.sampleTime += duration
	if err != nil {
		return nil, err
	}
	defer release(sample)
	if e.async {
		if err := e.waitAsyncEvent(meTransformNeedInput, 250*time.Millisecond); err != nil {
			// A missed NeedInput must be recovered here. Dropping the sample
			// without ProcessInput leaves the MFT waiting forever.
			e.resyncAsyncLocked()
			if err = e.waitAsyncEvent(meTransformNeedInput, 250*time.Millisecond); err != nil {
				return nil, err
			}
		}
	}
	if hr := comCall(e.transform, 24, 0, sample, 0); hr != 0 {
		diag.Errorf("%s", diag.HRESULT("ProcessInput", hr))
		return nil, fmt.Errorf("ProcessInput 0x%x", hr)
	}
	if e.async {
		if err := e.waitAsyncEvent(meTransformHaveOutput, 250*time.Millisecond); err != nil {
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
		maxDrain = 2
	}
	for i := 0; i < maxDrain; i++ {
		var outSample uintptr
		provides := info.Flags&mftOutputStreamProvidesSamples != 0
		if !provides {
			size := info.Size
			if size == 0 {
				size = uint32(e.width * e.height * 3 / 2)
				if size == 0 {
					size = uint32(len(nv12))
				}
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
	if len(e.annexBuf) == 0 {
		return nil, errNeedMoreInput
	}
	return e.annexBuf, nil
}

func activateAdapterLUID(act uintptr) uint64 {
	if luid := attributesAdapterLUID(act); luid != 0 {
		return luid
	}
	return 0
}

func transformAdapterLUID(transform uintptr) uint64 {
	var attrs uintptr
	if hr := comCall(transform, 8, uintptr(unsafe.Pointer(&attrs))); hr != 0 || attrs == 0 {
		return 0
	}
	defer release(attrs)
	return attributesAdapterLUID(attrs)
}

func attributesAdapterLUID(attrs uintptr) uint64 {
	if attrs == 0 {
		return 0
	}
	key := guidMFTEnumAdapterLUID
	var packed uint64
	if hr := comCall(attrs, 8, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&packed))); hr == 0 && packed != 0 {
		return packed
	}
	var blob [8]byte
	var size uint32
	if hr := comCall(attrs, 15, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&blob[0])), 8, uintptr(unsafe.Pointer(&size))); hr == 0 && size >= 8 {
		return uint64(blob[0]) | uint64(blob[1])<<8 | uint64(blob[2])<<16 | uint64(blob[3])<<24 | uint64(blob[4])<<32 | uint64(blob[5])<<40 | uint64(blob[6])<<48 | uint64(blob[7])<<56
	}
	return 0
}

func (e *mfEncoder) SetForceCPUConvert(force bool) {
	e.mu.Lock()
	e.forceCPUConvert = force
	if force {
		e.gpuConvert = false
		e.convertChosen = true
	}
	e.mu.Unlock()
}

func (e *mfEncoder) Resync() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.resyncAsyncLocked()
}

func (e *mfEncoder) Rebuild() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.width < 2 || e.height < 2 {
		return
	}
	bitrate := e.bitrate
	if bitrate <= 0 {
		bitrate = BitrateForQualityScaled(6, e.lowData, e.width, 1)
	}
	_ = e.recreateHardware(e.width, e.height, bitrate, e.qualityVsSpeed)
}

func (e *mfEncoder) resyncAsyncLocked() {
	e.resyncAsyncLockedHold(false)
}

func (e *mfEncoder) resyncAsyncLockedForce() {
	e.resyncAsyncLockedHold(true)
}

func (e *mfEncoder) resyncAsyncLockedHold(force bool) {
	if e.transform == 0 {
		return
	}
	now := time.Now()
	if !force && !e.lastResyncAt.IsZero() && now.Sub(e.lastResyncAt) < 500*time.Millisecond {
		return
	}
	e.lastResyncAt = now
	for e.pumpAsyncEvent() {
	}
	if hr := comCall(e.transform, 23, mftMessageCommandFlush, 0); hr != 0 {
		diag.Errorf("%s", diag.HRESULT("MFT flush", hr))
	}
	e.needInputCount = 0
	e.haveOutputCount = 0
	deadline := time.Now().Add(40 * time.Millisecond)
	for time.Now().Before(deadline) {
		if e.pumpAsyncEvent() {
			if e.needInputCount > 0 {
				break
			}
			continue
		}
		time.Sleep(time.Millisecond)
	}
	e.forceKey = true
	diag.Printf("encoder resync after missed NeedInput pending=%d", e.needInputCount)
}

func (e *mfEncoder) chooseConvertPath(width, height int) {
	e.convertChosen = true
	e.gpuConvert = false
	if e.forceCPUConvert {
		diag.Printf("convert=CPU-convert chosen for single-adapter PR #19 hot path")
		return
	}
	if !e.hardware || !e.d3dAttached {
		diag.Printf("convert=CPU-convert chosen at encoder init")
		return
	}
	if MustUseCPUConvert(e.captureLUID, e.encoderLUID, true) {
		diag.Printf("convert=CPU-convert chosen at encoder init: captureLUID=%#x encoderLUID=%#x", e.captureLUID, e.encoderLUID)
		return
	}
	if err := e.ensureGPUConverter(width, height); err != nil {
		diag.Printf("convert=CPU-convert chosen at encoder init: %v", err)
		return
	}
	e.gpuConvert = true
	diag.Printf("convert=GPU-convert chosen at encoder init")
}

func (e *mfEncoder) activateHardwareH264() (uintptr, error) {
	mfplat := windows.NewLazySystemDLL("mfplat.dll")
	enum := mfplat.NewProc("MFTEnumEx")
	if err := enum.Find(); err != nil {
		return 0, err
	}
	category := guidMFTCategoryVideoEncoder
	outInfo := mftRegisterTypeInfo{Major: guidMFMediaTypeVideo, Sub: guidMFVideoFormatH264}
	var activates uintptr
	var count uint32
	hr, _, _ := enum.Call(
		uintptr(unsafe.Pointer(&category)),
		mftEnumFlagHardware|mftEnumFlagSortAndFilter,
		0,
		uintptr(unsafe.Pointer(&outInfo)),
		uintptr(unsafe.Pointer(&activates)),
		uintptr(unsafe.Pointer(&count)),
	)
	if hr != 0 || count == 0 || activates == 0 {
		return 0, fmt.Errorf("no hardware H.264 MFT")
	}
	defer coTaskMemFree(activates)
	ptrs := unsafe.Slice((*uintptr)(winptr.FromUintptr(activates)), count)
	type opened struct {
		act       uintptr
		transform uintptr
		cand      HWEncoderCandidate
	}
	found := make([]opened, 0, count)
	cands := make([]HWEncoderCandidate, 0, count)
	for i := uint32(0); i < count; i++ {
		act := ptrs[i]
		if act == 0 {
			continue
		}
		name := activateFriendlyName(act)
		luid := activateAdapterLUID(act)
		var transform uintptr
		actHR := comCall(act, 33, uintptr(unsafe.Pointer(&iidIMFTransform)), uintptr(unsafe.Pointer(&transform)))
		if actHR != 0 || transform == 0 {
			release(act)
			continue
		}
		if luid == 0 {
			luid = transformAdapterLUID(transform)
		}
		cand := HWEncoderCandidate{Name: name, AdapterLUID: luid}
		found = append(found, opened{act: act, transform: transform, cand: cand})
		cands = append(cands, cand)
	}
	if e.adapterLUID == 0 {
		for _, item := range found {
			release(item.transform)
			release(item.act)
		}
		return 0, fmt.Errorf("hardware H.264 MFT refused: capture LUID is 0x0")
	}
	chosen, reason, ok := SelectHardwareEncoderOnce(&e.selection, cands, e.adapterLUID, e.adapterVendor)
	if !ok {
		for _, item := range found {
			release(item.transform)
			release(item.act)
		}
		return 0, fmt.Errorf("no adapter-matched hardware H.264 MFT")
	}
	if RejectCrossAdapterNVENC(chosen.Name, e.adapterVendor, e.adapterLUID, chosen.AdapterLUID) {
		for _, item := range found {
			release(item.transform)
			release(item.act)
		}
		return 0, fmt.Errorf("refusing NVENC for captureLUID=%#x encoderLUID=%#x", e.adapterLUID, chosen.AdapterLUID)
	}
	if !e.selectLogged {
		diag.Printf("encoder select name=%q captureLUID=%#x mftLUID=%#x reason=%s", chosen.Name, e.adapterLUID, chosen.AdapterLUID, reason)
		e.selectLogged = true
	}
	e.encoderLUID = chosen.AdapterLUID
	var transform uintptr
	for _, item := range found {
		if transform == 0 && item.cand.Name == chosen.Name && item.cand.AdapterLUID == chosen.AdapterLUID {
			if transformIsAsync(item.transform) {
				if err := unlockAsyncTransform(item.transform); err != nil {
					release(item.transform)
					release(item.act)
					continue
				}
			}
			if transformD3D11Aware(item.transform) {
				if err := e.attachD3DManager(item.transform); err != nil {
					diag.Errorf("hardware H.264 MFT %q rejected D3D11 manager: %v", item.cand.Name, err)
					release(item.transform)
					release(item.act)
					continue
				}
			}
			e.hwName = item.cand.Name
			transform = item.transform
			release(item.act)
			continue
		}
		release(item.transform)
		release(item.act)
	}
	if transform == 0 {
		return 0, fmt.Errorf("hardware H.264 activate failed")
	}
	return transform, nil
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

func (e *mfEncoder) waitAsyncEvent(want uint32, timeout time.Duration) error {
	if e.takeAsyncEvent(want) {
		return nil
	}
	if err := e.collectAsyncEvents(timeout, func() bool {
		if want == meTransformNeedInput {
			return e.needInputCount > 0
		}
		if want == meTransformHaveOutput {
			return e.haveOutputCount > 0
		}
		return false
	}); err != nil {
		if want == meTransformHaveOutput {
			return errNeedMoreInput
		}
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
		duration = FrameDurationHNS(30)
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

func applyRateControl(transform uintptr, bitrate int) {
	peak := MaxBitRateForTarget(bitrate)
	if err := codecSetUint(transform, guidAVEncCommonRateControlMode, 1); err != nil { // PeakConstrainedVBR
		diag.Printf("ICodecAPI PeakConstrainedVBR unavailable: %v", err)
		_ = codecSetUint(transform, guidAVEncCommonMeanBitRate, uint32(bitrate))
		return
	}
	_ = codecSetUint(transform, guidAVEncCommonMeanBitRate, uint32(bitrate))
	if err := codecSetUint(transform, guidAVEncCommonMaxBitRate, uint32(peak)); err != nil {
		diag.Printf("ICodecAPI AVEncCommonMaxBitRate unavailable: %v", err)
	}
	diag.Printf("ICodecAPI rate control PeakConstrainedVBR mean=%d max=%d", bitrate, peak)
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
	if hr := comCall(unk, 0, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&out))); hr != 0 || out == 0 {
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
	guidMFSaD3D11Aware               = guid(0x206b4fc8, 0xfcf9, 0x4c51, 0xaf, 0xe3, 0x97, 0x64, 0x36, 0x9e, 0x33, 0xa0)
	guidMFTFriendlyName              = guid(0x314ffbae, 0x5b41, 0x4c95, 0x9c, 0x19, 0x4e, 0x7d, 0x58, 0x6f, 0xac, 0xe3)
	guidMFTEnumAdapterLUID           = guid(0x1d39518c, 0xe220, 0x4da8, 0xa0, 0x7c, 0x39, 0xc1, 0x3c, 0x1c, 0x5d, 0x0e)
)

func (e *mfEncoder) EncodeGPU(frame GPUFrame, bgra []byte, quality int) (Encoded, error) {
	if frame.AdapterLUID != 0 {
		e.BindAdapter(frame.AdapterLUID, e.adapterVendor)
	}
	e.mu.Lock()
	e.srcTex = 0
	e.srcDevice = 0
	if GPUConvertAllowed(frame.AdapterLUID, e.encoderLUID) && frame.Texture != 0 && frame.Device != 0 {
		e.srcTex = frame.Texture
		e.srcDevice = frame.Device
	} else if frame.Texture != 0 {
		diag.Printf("convert=CPU-convert refusing GPU texture captureLUID=%#x encoderLUID=%#x", frame.AdapterLUID, e.encoderLUID)
		e.gpuConvert = false
		e.convertChosen = true
		e.ladder.NoteGPUReject()
	}
	e.mu.Unlock()
	width, height := frame.Width, frame.Height
	if width <= 0 || height <= 0 {
		width, height = e.width, e.height
	}
	out, err := e.Encode(width, height, bgra, quality)
	e.mu.Lock()
	e.srcTex = 0
	e.srcDevice = 0
	e.mu.Unlock()
	return out, err
}

func (e *mfEncoder) BindCaptureDevice(device, context uintptr) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if device == 0 || (e.captureDevice == device && e.captureContext == context) {
		return
	}
	e.captureDevice = device
	e.captureContext = context
	e.releaseD3D()
	e.convertChosen = false
}
