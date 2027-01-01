//go:build windows

package encode

import (
	"fmt"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"darkhelpdesk/streamer/internal/diag"
)

func (e *mfEncoder) EncodeCaptured(width, height int, bgra []byte, texture, device uintptr, quality int, needScale bool) (Encoded, error) {
	if e.allowOtherHW && e.shareEnabled && !e.shareFailed && texture != 0 && device != 0 && !needScale {
		out, err := e.encodeShared(width, height, texture, device, quality)
		if err == nil {
			return out, nil
		}
		e.shareFailed = true
		e.shareActive = false
		diag.Printf("cross-adapter share failed, falling back to readback: %v", err)
		if len(bgra) == 0 {
			return Encoded{}, err
		}
		return e.Encode(width, height, bgra, quality)
	}
	aware := e.transform != 0 && transformD3D11Aware(e.transform)
	want := SelectZeroCopy(ZeroCopyInput{
		FlagOn:         e.zeroCopyEnabled && !e.softwareOnly,
		Hardware:       e.hardware && !e.softwareOnly,
		D3D11Aware:     aware || e.transform == 0,
		HaveGPUTexture: texture != 0 && device != 0,
		NeedScale:      needScale,
	})
	if want {
		out, err := e.encodeZeroCopy(width, height, texture, device, quality)
		if err == nil {
			return out, nil
		}
		diag.Printf("convert=GPU zero-copy failed, falling back to readback: %v", err)
		e.zeroCopyActive = false
		e.zeroCopyEnabled = false
		e.ResetEncoder()
	}
	if len(bgra) == 0 {
		return Encoded{}, fmt.Errorf("zero-copy fallback needs a CPU frame")
	}
	return e.Encode(width, height, bgra, quality)
}

func (e *mfEncoder) encodeShared(width, height int, texture, device uintptr, quality int) (Encoded, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	pair := SharePair{
		CaptureLUID:   deviceAdapterLUID(device),
		EncoderLUID:   e.encoderLUID,
		CaptureDriver: adapterDriverVersion(deviceAdapterLUID(device)),
		EncoderDriver: e.driverVersion,
		CaptureVendor: e.captureVendor,
	}
	if pair.EncoderLUID == 0 {
		pair.EncoderLUID = e.captureLUID
	}
	if pair.EncoderDriver == "" {
		pair.EncoderDriver = adapterDriverVersion(pair.EncoderLUID)
	}
	if !SelectCrossAdapterShare(ShareInput{
		FlagOn:      e.shareEnabled,
		CaptureLUID: pair.CaptureLUID,
		EncoderLUID: pair.EncoderLUID,
		Blacklisted: SharePairBlacklisted(pair),
		ProbeFailed: e.shareFailed,
	}) {
		return Encoded{}, fmt.Errorf("cross-adapter share not selected capture=%#x encoder=%#x", pair.CaptureLUID, pair.EncoderLUID)
	}
	if _, err := ProbeCrossAdapterShare(pair, nil); err != nil {
		return Encoded{}, err
	}
	if err := e.ensureEncoderDevice(); err != nil {
		return Encoded{}, err
	}
	shareStart := time.Now()
	shared, method, err := e.shareFrame(texture, device, width&^1, height&^1)
	e.lastShareNs = time.Since(shareStart).Nanoseconds()
	if err != nil {
		RememberSharePair(pair)
		return Encoded{}, err
	}
	defer release(shared)
	e.shareLabel = ShareConvertLabel(e.captureVendor, vendorIDFromName(e.hwName))
	out, err := e.encodeZeroCopyOnDevice(width, height, shared, quality)
	if err != nil {
		return Encoded{}, err
	}
	e.shareActive = true
	if method != "" && e.share != nil && !e.share.logged {
		diag.Printf("cross-adapter share active method=%s label=%s", method, e.shareLabel)
	}
	return out, nil
}

func vendorIDFromName(name string) uint32 {
	switch EncoderVendor(name) {
	case encoderVendorNVENC:
		return 0x10DE
	case encoderVendorAMF:
		return 0x1002
	case encoderVendorQSV:
		return 0x8086
	default:
		return 0
	}
}

func (e *mfEncoder) encodeZeroCopyOnDevice(width, height int, texture uintptr, quality int) (Encoded, error) {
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
	if e.transform == 0 || e.width != width || e.height != height || e.qualityVsSpeed != qualityVsSpeed || e.configuredFPS != e.frameRate() {
		if err := e.configure(width, height, bitrate, qualityVsSpeed); err != nil {
			return Encoded{}, err
		}
	} else if e.bitrate != bitrate {
		e.bitrateReadback = applyRateControl(e.transform, bitrate, MaxQPForQuality(slider))
		e.bitrate = bitrate
	}
	if !e.hardware || !transformD3D11Aware(e.transform) || !e.d3dAttached {
		return Encoded{}, fmt.Errorf("hardware MFT is not D3D11-aware")
	}
	convertStart := time.Now()
	nv12, err := e.convertTextureToNV12GPU(width, height, texture)
	e.lastConvertNs = time.Since(convertStart).Nanoseconds()
	if err != nil {
		return Encoded{}, err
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
	annex, err := e.encodeNV12Texture(nv12, width, height, key)
	if err == errNeedMoreInput || (err == nil && len(annex) == 0) {
		if key {
			e.forceKey = true
		}
		return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
	}
	if err != nil || len(annex) == 0 {
		return Encoded{}, fmt.Errorf("h264 encode failed: %v", err)
	}
	e.zeroCopyActive = true
	e.convertPath = ConvertGPU
	return e.finishAnnex(annex, key, width, height), nil
}

func (e *mfEncoder) encodeZeroCopy(width, height int, texture, device uintptr, quality int) (Encoded, error) {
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
	capLUID := deviceAdapterLUID(device)
	if e.captureLUID != 0 && capLUID != 0 && capLUID != e.captureLUID {
		return Encoded{}, fmt.Errorf("capture device LUID %#x does not match bound adapter %#x", capLUID, e.captureLUID)
	}
	if err := e.bindCaptureDevice(device); err != nil {
		return Encoded{}, err
	}
	if e.qsvMatched() {
		if reason, skipped := QSVSessionSkipped(e.captureLUID); skipped {
			diag.Printf("encoder path captureLUID=%#x selected=QSV result=session-skip reason=%s fallback=other-adapter NVENC CPU copy", e.captureLUID, reason)
			return Encoded{}, fmt.Errorf("%s", QSVSkipError())
		}
	}
	fresh := e.transform == 0 || e.width != width || e.height != height || e.qualityVsSpeed != qualityVsSpeed || e.configuredFPS != e.frameRate()
	if fresh {
		if err := e.configure(width, height, bitrate, qualityVsSpeed); err != nil {
			return Encoded{}, err
		}
		if e.async && e.qsvMatched() && e.needInputCount == 0 {
			return Encoded{}, fmt.Errorf("timed out waiting for MFT event %d", meTransformNeedInput)
		}
	} else if e.bitrate != bitrate {
		e.bitrateReadback = applyRateControl(e.transform, bitrate, MaxQPForQuality(slider))
		e.bitrate = bitrate
	}
	if !e.allowOtherHW && e.encoderLUID != 0 && capLUID != 0 && e.encoderLUID != capLUID {
		return Encoded{}, fmt.Errorf("encoder LUID %#x does not match capture device %#x", e.encoderLUID, capLUID)
	}
	if !e.hardware || !transformD3D11Aware(e.transform) || !e.d3dAttached {
		return Encoded{}, fmt.Errorf("hardware MFT is not D3D11-aware")
	}
	convertStart := time.Now()
	nv12, err := e.convertTextureToNV12GPU(width, height, texture)
	e.lastConvertNs = time.Since(convertStart).Nanoseconds()
	if err != nil {
		return Encoded{}, err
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
	annex, err := e.encodeNV12Texture(nv12, width, height, key)
	if err != nil && e.hardware && e.async && isNeedInputTimeout(err) {
		e.forceKey = key
		diag.Errorf("h264 encode failed consecutive: zero-copy MFT event 601")
		return Encoded{}, err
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
	e.zeroCopyActive = true
	e.convertPath = ConvertGPU
	if e.gpu != nil && !e.gpu.loggedZero {
		diag.Printf("convert=GPU zero-copy mon texture %dx%d", width, height)
		e.gpu.loggedZero = true
	}
	return e.finishAnnex(annex, key, width, height), nil
}

func (e *mfEncoder) bindCaptureDevice(device uintptr) error {
	if device == 0 {
		return fmt.Errorf("missing capture device")
	}
	if e.d3dDevice == device && e.dxgiManager != 0 {
		return nil
	}
	// Replacing the D3D manager on a streaming async MFT drops METransformNeedInput.
	// Tear the transform down so configure starts a new stream on the new device.
	if e.transform != 0 {
		if e.events != 0 {
			release(e.events)
			e.events = 0
		}
		release(e.transform)
		e.transform = 0
		e.width, e.height, e.bitrate = 0, 0, 0
		e.needInputCount = 0
		e.haveOutputCount = 0
	}
	e.releaseD3D()
	var resetToken uint32
	var manager uintptr
	proc := windows.NewLazySystemDLL("mfplat.dll").NewProc("MFCreateDXGIDeviceManager")
	if err := proc.Find(); err != nil {
		return err
	}
	hr, _, _ := proc.Call(uintptr(unsafe.Pointer(&resetToken)), uintptr(unsafe.Pointer(&manager)))
	if hr != 0 || manager == 0 {
		return fmt.Errorf("MFCreateDXGIDeviceManager 0x%x", hr)
	}
	if hr := comCall(manager, 7, device, uintptr(resetToken)); hr != 0 {
		release(manager)
		return fmt.Errorf("IMFDXGIDeviceManager.ResetDevice 0x%x", hr)
	}
	if e.gpu != nil && e.gpu.device != device {
		e.gpu.release()
		e.gpu = nil
	}
	e.d3dDevice = device
	e.d3dOwned = false
	e.dxgiManager = manager
	e.d3dResetToken = resetToken
	var context uintptr
	comCall(device, 40, uintptr(unsafe.Pointer(&context))) // GetImmediateContext
	e.d3dContext = context
	if e.transform != 0 {
		if err := e.attachD3DManager(e.transform); err != nil {
			return err
		}
	}
	return nil
}

func (e *mfEncoder) convertTextureToNV12GPU(width, height int, src uintptr) (uintptr, error) {
	if err := e.ensureGPUConverter(width, height); err != nil {
		return 0, err
	}
	conv := e.gpu
	if src == 0 {
		return 0, fmt.Errorf("missing GPU BGRA texture")
	}
	comCall(conv.context, 47, conv.bgra, src) // CopyResource onto encoder/capture device
	stream := videoProcessorStream{Enable: 1, InputSurface: conv.inView}
	if hr := comCall(conv.videoCtx, 53, conv.processor, conv.outView, 0, 1, uintptr(unsafe.Pointer(&stream))); hr != 0 {
		return 0, fmt.Errorf("VideoProcessorBlt 0x%x", hr)
	}
	return conv.nv12, nil
}

func (e *mfEncoder) encodeNV12Texture(nv12 uintptr, width, height int, key bool) ([]byte, error) {
	_ = key
	duration := FrameDurationHNS(e.frameRate())
	sample, err := sampleFromDXGI(nv12, e.sampleTime, duration)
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
	need := nv12Size(width, height)
	for i := 0; i < maxDrain; i++ {
		var outSample uintptr
		provides := info.Flags&mftOutputStreamProvidesSamples != 0
		if !provides {
			size := info.Size
			if size == 0 {
				size = uint32(need)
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

func sampleFromDXGI(texture uintptr, sampleTime, duration int64) (uintptr, error) {
	if texture == 0 {
		return 0, fmt.Errorf("missing DXGI texture")
	}
	proc := windows.NewLazySystemDLL("mfplat.dll").NewProc("MFCreateDXGISurfaceBuffer")
	if err := proc.Find(); err != nil {
		return 0, err
	}
	iid := iidTexture2D
	var buf uintptr
	hr, _, _ := proc.Call(uintptr(unsafe.Pointer(&iid)), texture, 0, 0, uintptr(unsafe.Pointer(&buf)))
	if hr != 0 || buf == 0 {
		return 0, fmt.Errorf("MFCreateDXGISurfaceBuffer 0x%x", hr)
	}
	sample, err := mfCreateSample()
	if err != nil {
		release(buf)
		return 0, err
	}
	comCall(sample, 42, buf)
	release(buf)
	comCall(sample, 36, uintptr(sampleTime))
	if duration <= 0 {
		duration = FrameDurationHNS(60)
	}
	comCall(sample, 38, uintptr(duration))
	return sample, nil
}
