//go:build windows

package encode

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"

	"darkhelpdesk/streamer/internal/diag"
)

const (
	dxgiFormatNV12            = 103
	dxgiFormatBGRA            = 87
	d3d11UsageDefault         = 0
	d3d11BindRenderTarget     = 0x20
	d3d11BindShaderResource   = 0x8
	d3d11VPIVDimensionTexture = 1
	d3d11VPOVDimensionTexture = 1
	mfBottomUpWhenLinear      = 0
)

type gpuConverter struct {
	device     uintptr
	context    uintptr
	videoDev   uintptr
	videoCtx   uintptr
	enumerator uintptr
	processor  uintptr
	bgra       uintptr
	nv12       uintptr
	inView     uintptr
	outView    uintptr
	width      int
	height     int
	logged     bool
}

type videoProcessorContentDesc struct {
	InputFrameFormat   uint32
	InputFrameRateNum  uint32
	InputFrameRateDen  uint32
	InputWidth         uint32
	InputHeight        uint32
	OutputFrameRateNum uint32
	OutputFrameRateDen uint32
	OutputWidth        uint32
	OutputHeight       uint32
	Usage              uint32
}

type videoProcessorInputViewDesc struct {
	FourCC        uint32
	ViewDimension uint32
	MipSlice      uint32
	ArraySlice    uint32
}

type videoProcessorOutputViewDesc struct {
	ViewDimension uint32
	MipSlice      uint32
	_             uint32
}

type videoProcessorStream struct {
	Enable              int32
	OutputIndex         uint32
	InputFrameOrField   uint32
	PastFrames          uint32
	FutureFrames        uint32
	_                   uint32
	PastSurfaces        uintptr
	InputSurface        uintptr
	FutureSurfaces      uintptr
	PastSurfacesRight   uintptr
	InputSurfaceRight   uintptr
	FutureSurfacesRight uintptr
}

func (e *mfEncoder) ensureGPUConverter(width, height int) error {
	if e.d3dDevice == 0 || e.d3dContext == 0 {
		if err := e.ensureD3DManager(); err != nil {
			return err
		}
	}
	if e.gpu != nil && e.gpu.width == width && e.gpu.height == height && e.gpu.processor != 0 {
		return nil
	}
	if e.gpu != nil {
		e.gpu.release()
	}
	conv := &gpuConverter{device: e.d3dDevice, context: e.d3dContext, width: width, height: height}
	if err := conv.init(); err != nil {
		conv.release()
		return err
	}
	e.gpu = conv
	if !conv.logged {
		diag.Printf("convert=GPU-convert d3d11 video processor %dx%d", width, height)
		conv.logged = true
	}
	return nil
}

func (c *gpuConverter) init() error {
	iidVideoDev := guid(0x10ec4d5b, 0x975a, 0x4689, 0xb9, 0xe4, 0xd0, 0xaa, 0xc3, 0x0f, 0xe3, 0x33)
	iidVideoCtx := guid(0x61f21c45, 0x3c0e, 0x4a74, 0x9c, 0xea, 0x67, 0x10, 0x0d, 0x9a, 0xd5, 0xe4)
	var err error
	c.videoDev, err = queryInterface(c.device, &iidVideoDev)
	if err != nil {
		return fmt.Errorf("ID3D11VideoDevice: %v", err)
	}
	c.videoCtx, err = queryInterface(c.context, &iidVideoCtx)
	if err != nil {
		return fmt.Errorf("ID3D11VideoContext: %v", err)
	}
	desc := videoProcessorContentDesc{
		InputFrameRateNum:  60,
		InputFrameRateDen:  1,
		InputWidth:         uint32(c.width),
		InputHeight:        uint32(c.height),
		OutputFrameRateNum: 60,
		OutputFrameRateDen: 1,
		OutputWidth:        uint32(c.width),
		OutputHeight:       uint32(c.height),
		Usage:              0, // PLAYBACK_NORMAL
	}
	if hr := comCall(c.videoDev, 10, uintptr(unsafe.Pointer(&desc)), uintptr(unsafe.Pointer(&c.enumerator))); hr != 0 || c.enumerator == 0 {
		return fmt.Errorf("CreateVideoProcessorEnumerator 0x%x", hr)
	}
	if hr := comCall(c.videoDev, 4, c.enumerator, 0, uintptr(unsafe.Pointer(&c.processor))); hr != 0 || c.processor == 0 {
		return fmt.Errorf("CreateVideoProcessor 0x%x", hr)
	}
	bgra, err := createGPUTexture(c.device, c.width, c.height, dxgiFormatBGRA, d3d11BindRenderTarget|d3d11BindShaderResource)
	if err != nil {
		return err
	}
	c.bgra = bgra
	nv12, err := createGPUTexture(c.device, c.width, c.height, dxgiFormatNV12, d3d11BindRenderTarget)
	if err != nil {
		return err
	}
	c.nv12 = nv12
	inDesc := videoProcessorInputViewDesc{ViewDimension: d3d11VPIVDimensionTexture}
	if hr := comCall(c.videoDev, 8, c.bgra, c.enumerator, uintptr(unsafe.Pointer(&inDesc)), uintptr(unsafe.Pointer(&c.inView))); hr != 0 || c.inView == 0 {
		return fmt.Errorf("CreateVideoProcessorInputView 0x%x", hr)
	}
	outDesc := videoProcessorOutputViewDesc{ViewDimension: d3d11VPOVDimensionTexture}
	if hr := comCall(c.videoDev, 9, c.nv12, c.enumerator, uintptr(unsafe.Pointer(&outDesc)), uintptr(unsafe.Pointer(&c.outView))); hr != 0 || c.outView == 0 {
		return fmt.Errorf("CreateVideoProcessorOutputView 0x%x", hr)
	}
	return nil
}

func createGPUTexture(device uintptr, width, height int, format, bind uint32) (uintptr, error) {
	desc := struct {
		Width          uint32
		Height         uint32
		MipLevels      uint32
		ArraySize      uint32
		Format         uint32
		SampleCount    uint32
		SampleQuality  uint32
		Usage          uint32
		BindFlags      uint32
		CPUAccessFlags uint32
		MiscFlags      uint32
	}{
		Width:       uint32(width),
		Height:      uint32(height),
		MipLevels:   1,
		ArraySize:   1,
		Format:      format,
		SampleCount: 1,
		Usage:       d3d11UsageDefault,
		BindFlags:   bind,
	}
	var tex uintptr
	if hr := comCall(device, 5, uintptr(unsafe.Pointer(&desc)), 0, uintptr(unsafe.Pointer(&tex))); hr != 0 || tex == 0 {
		return 0, fmt.Errorf("CreateTexture2D 0x%x", hr)
	}
	return tex, nil
}

func (e *mfEncoder) convertBGRAToNV12GPU(width, height int, bgra []byte, srcTex uintptr) (uintptr, error) {
	if err := e.ensureGPUConverter(width, height); err != nil {
		return 0, err
	}
	conv := e.gpu
	if srcTex != 0 && e.srcDevice != 0 && e.srcDevice == conv.device {
		comCall(conv.context, 47, conv.bgra, srcTex) // CopyResource on the shared device
	} else {
		if len(bgra) < width*height*4 {
			return 0, fmt.Errorf("bgra too small for GPU convert")
		}
		if srcTex != 0 {
			diag.Printf("convert=GPU-convert uploading BGRA; capture device differs from encoder device")
		}
		comCall(conv.context, 48, conv.bgra, 0, 0, uintptr(unsafe.Pointer(&bgra[0])), uintptr(width*4), 0) // UpdateSubresource
	}
	stream := videoProcessorStream{Enable: 1, InputSurface: conv.inView}
	if hr := comCall(conv.videoCtx, 53, conv.processor, conv.outView, 0, 1, uintptr(unsafe.Pointer(&stream))); hr != 0 {
		return 0, fmt.Errorf("VideoProcessorBlt 0x%x", hr)
	}
	return conv.nv12, nil
}

func sampleFromDXGITexture(tex uintptr, sampleTime, duration int64) (uintptr, error) {
	proc := windows.NewLazySystemDLL("mfplat.dll").NewProc("MFCreateDXGISurfaceBuffer")
	if err := proc.Find(); err != nil {
		return 0, err
	}
	iid := iidTexture2DEncode
	var buf uintptr
	hr, _, _ := proc.Call(uintptr(unsafe.Pointer(&iid)), tex, 0, mfBottomUpWhenLinear, uintptr(unsafe.Pointer(&buf)))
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
		duration = FrameDurationHNS(30)
	}
	comCall(sample, 38, uintptr(duration))
	return sample, nil
}

func (c *gpuConverter) release() {
	if c == nil {
		return
	}
	for _, ptr := range []uintptr{c.inView, c.outView, c.processor, c.enumerator, c.bgra, c.nv12, c.videoCtx, c.videoDev} {
		if ptr != 0 {
			release(ptr)
		}
	}
	c.inView, c.outView, c.processor, c.enumerator = 0, 0, 0, 0
	c.bgra, c.nv12, c.videoCtx, c.videoDev = 0, 0, 0, 0
}

var iidTexture2DEncode = guid(0x6f15aaf2, 0xd208, 0x4e89, 0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c)

func gpuConvertAvailable() bool { return true }
