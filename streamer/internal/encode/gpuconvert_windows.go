//go:build windows

package encode

import (
	"fmt"
	"unsafe"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/winptr"
)

type mappedSubresource struct {
	PData      uintptr
	RowPitch   uint32
	DepthPitch uint32
}

const (
	dxgiFormatNV12            = 103
	dxgiFormatBGRA            = 87
	d3d11UsageDefault         = 0
	d3d11UsageStaging         = 3
	d3d11BindRenderTarget     = 0x20
	d3d11BindShaderResource   = 0x8
	d3d11CPUAccessRead        = 0x20000
	d3d11VPIVDimensionTexture = 1
	d3d11VPOVDimensionTexture = 1
	d3d11MapRead              = 1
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
	staging    uintptr
	inView     uintptr
	outView    uintptr
	width      int
	height     int
	logged     bool
	loggedZero bool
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

func gpuConvertAvailable() bool { return true }

func (e *mfEncoder) ensureGPUConverter(width, height int) error {
	if e.d3dDevice == 0 || e.d3dContext == 0 {
		if err := e.ensureD3DManager(); err != nil {
			return err
		}
	}
	if e.gpu != nil && e.gpu.device == e.d3dDevice && e.gpu.width == width && e.gpu.height == height && e.gpu.processor != 0 {
		return nil
	}
	if e.gpu != nil {
		e.gpu.release()
		e.gpu = nil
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
	}
	if hr := comCall(c.videoDev, 10, uintptr(unsafe.Pointer(&desc)), uintptr(unsafe.Pointer(&c.enumerator))); hr != 0 || c.enumerator == 0 {
		return fmt.Errorf("CreateVideoProcessorEnumerator 0x%x", hr)
	}
	if hr := comCall(c.videoDev, 4, c.enumerator, 0, uintptr(unsafe.Pointer(&c.processor))); hr != 0 || c.processor == 0 {
		return fmt.Errorf("CreateVideoProcessor 0x%x", hr)
	}
	bgra, err := createGPUTexture(c.device, c.width, c.height, dxgiFormatBGRA, d3d11BindRenderTarget|d3d11BindShaderResource, d3d11UsageDefault, 0)
	if err != nil {
		return err
	}
	c.bgra = bgra
	nv12, err := createGPUTexture(c.device, c.width, c.height, dxgiFormatNV12, d3d11BindRenderTarget, d3d11UsageDefault, 0)
	if err != nil {
		return err
	}
	c.nv12 = nv12
	staging, err := createGPUTexture(c.device, c.width, c.height, dxgiFormatNV12, 0, d3d11UsageStaging, d3d11CPUAccessRead)
	if err != nil {
		return err
	}
	c.staging = staging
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

func createGPUTexture(device uintptr, width, height int, format, bind, usage, cpu uint32) (uintptr, error) {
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
		Width:          uint32(width),
		Height:         uint32(height),
		MipLevels:      1,
		ArraySize:      1,
		Format:         format,
		SampleCount:    1,
		Usage:          usage,
		BindFlags:      bind,
		CPUAccessFlags: cpu,
	}
	var tex uintptr
	if hr := comCall(device, 5, uintptr(unsafe.Pointer(&desc)), 0, uintptr(unsafe.Pointer(&tex))); hr != 0 || tex == 0 {
		return 0, fmt.Errorf("CreateTexture2D 0x%x", hr)
	}
	return tex, nil
}

// convertBGRAToNV12GPU uploads CPU BGRA onto the encoder device, converts with
// the D3D11 video processor, then maps NV12 back to system memory so the MFT
// still receives the same sample type as v1.22.1. Capture devices stay separate.
func (e *mfEncoder) convertBGRAToNV12GPU(width, height int, bgra []byte) ([]byte, error) {
	if err := e.ensureGPUConverter(width, height); err != nil {
		return nil, err
	}
	if len(bgra) < width*height*4 {
		return nil, fmt.Errorf("bgra too small for GPU convert")
	}
	conv := e.gpu
	comCall(conv.context, 48, conv.bgra, 0, 0, uintptr(unsafe.Pointer(&bgra[0])), uintptr(width*4), 0) // UpdateSubresource
	stream := videoProcessorStream{Enable: 1, InputSurface: conv.inView}
	if hr := comCall(conv.videoCtx, 53, conv.processor, conv.outView, 0, 1, uintptr(unsafe.Pointer(&stream))); hr != 0 {
		return nil, fmt.Errorf("VideoProcessorBlt 0x%x", hr)
	}
	comCall(conv.context, 47, conv.staging, conv.nv12) // CopyResource
	var mapped mappedSubresource
	if hr := comCall(conv.context, 14, conv.staging, 0, d3d11MapRead, 0, uintptr(unsafe.Pointer(&mapped))); hr != 0 || mapped.PData == 0 {
		return nil, fmt.Errorf("Map NV12 0x%x", hr)
	}
	defer comCall(conv.context, 15, conv.staging, 0)
	need := nv12Size(width, height)
	if cap(e.nv12Buf) < need {
		e.nv12Buf = make([]byte, need)
	}
	e.nv12Buf = e.nv12Buf[:need]
	src := unsafe.Slice((*byte)(winptr.FromUintptr(mapped.PData)), int(mapped.RowPitch)*height*3/2)
	for y := 0; y < height; y++ {
		copy(e.nv12Buf[y*width:(y+1)*width], src[y*int(mapped.RowPitch):y*int(mapped.RowPitch)+width])
	}
	uvSrc := src[int(mapped.RowPitch)*height:]
	uvDst := e.nv12Buf[width*height:]
	for y := 0; y < height/2; y++ {
		copy(uvDst[y*width:(y+1)*width], uvSrc[y*int(mapped.RowPitch):y*int(mapped.RowPitch)+width])
	}
	return e.nv12Buf, nil
}

func (c *gpuConverter) release() {
	if c == nil {
		return
	}
	for _, ptr := range []uintptr{c.inView, c.outView, c.processor, c.enumerator, c.bgra, c.nv12, c.staging, c.videoCtx, c.videoDev} {
		if ptr != 0 {
			release(ptr)
		}
	}
	c.inView, c.outView, c.processor, c.enumerator = 0, 0, 0, 0
	c.bgra, c.nv12, c.staging, c.videoCtx, c.videoDev = 0, 0, 0, 0, 0
}
