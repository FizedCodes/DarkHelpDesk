//go:build windows

package encode

import (
	"fmt"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"darkhelpdesk/streamer/internal/diag"
)

const (
	d3d11MiscShared           = 0x2
	d3d11MiscSharedKeyedMutex = 0x100
	d3d11MiscSharedNThandle   = 0x800
	dxgiSharedRead            = 0x80000000
	dxgiSharedWrite           = 0x1
	d3d12HeapFlagShared       = 0x1
	d3d12HeapFlagCrossAdapter = 0x20
	d3d12ResourceFlagCross    = 0x40000
	d3d12ResourceFlagSimul    = 0x8
	d3d12LayoutRowMajor       = 1
	d3d12HeapTypeDefault      = 1
	d3d12FenceFlagShared      = 0x1
	d3d12FenceFlagCross       = 0x2
	d3d12StateCommon          = 0
	genericAll                = 0x10000000
)

type windowsShareBackend struct{}

func platformShareBackend() ShareBackend { return windowsShareBackend{} }

func (windowsShareBackend) Probe(pair SharePair) (string, error) {
	captureDev, captureCtx, err := createD3D11DeviceOnAdapter(pair.CaptureLUID)
	if err != nil {
		return "", fmt.Errorf("probe capture device: %v", err)
	}
	defer release(captureCtx)
	defer release(captureDev)
	encoderDev, encoderCtx, err := createD3D11DeviceOnAdapter(pair.EncoderLUID)
	if err != nil {
		return "", fmt.Errorf("probe encoder device: %v", err)
	}
	defer release(encoderCtx)
	defer release(encoderDev)
	session := &shareSession{}
	defer session.close()
	tex, err := createGPUTexture(captureDev, 64, 64, dxgiFormatBGRA, d3d11BindRenderTarget|d3d11BindShaderResource, d3d11UsageDefault, 0)
	if err != nil {
		return "", fmt.Errorf("probe source texture: %v", err)
	}
	defer release(tex)
	opened, method, err := session.copy(tex, captureDev, captureCtx, encoderDev, encoderCtx, 64, 64)
	if opened != 0 {
		release(opened)
	}
	return method, err
}

type shareSession struct {
	mu            sync.Mutex
	method        string
	width         int
	height        int
	captureDev    uintptr
	encoderDev    uintptr
	srcShared     uintptr
	dstOpened     uintptr
	srcMutex      uintptr
	dstMutex      uintptr
	srcHandle     windows.Handle
	nthandle      bool
	d12           *d3d12Share
	logged        bool
}

func (s *shareSession) close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.releaseLocked()
}

func (s *shareSession) releaseLocked() {
	if s.d12 != nil {
		s.d12.close()
		s.d12 = nil
	}
	release(s.srcMutex)
	release(s.dstMutex)
	release(s.srcShared)
	release(s.dstOpened)
	s.srcMutex, s.dstMutex, s.srcShared, s.dstOpened = 0, 0, 0, 0
	if s.srcHandle != 0 {
		_ = windows.CloseHandle(s.srcHandle)
		s.srcHandle = 0
	}
	s.method = ""
	s.width, s.height = 0, 0
}

func (e *mfEncoder) shareFrame(src, captureDev uintptr, width, height int) (uintptr, string, error) {
	if e.d3dDevice == 0 {
		if err := e.ensureEncoderDevice(); err != nil {
			return 0, "", err
		}
	}
	if e.share == nil {
		e.share = &shareSession{}
	}
	var captureCtx uintptr
	comCall(captureDev, 40, uintptr(unsafe.Pointer(&captureCtx)))
	if captureCtx == 0 {
		return 0, "", fmt.Errorf("capture GetImmediateContext failed")
	}
	defer release(captureCtx)
	return e.share.copy(src, captureDev, captureCtx, e.d3dDevice, e.d3dContext, width, height)
}

func (e *mfEncoder) ensureEncoderDevice() error {
	if e.d3dDevice != 0 && e.dxgiManager != 0 && e.d3dOwned {
		luid := deviceAdapterLUID(e.d3dDevice)
		if e.encoderLUID == 0 || luid == 0 || luid == e.encoderLUID {
			return nil
		}
		e.releaseD3D()
	}
	luid := e.encoderLUID
	if luid == 0 {
		luid = e.captureLUID
	}
	device, context, err := createD3D11DeviceOnAdapter(luid)
	if err != nil {
		return err
	}
	var resetToken uint32
	var manager uintptr
	proc := windows.NewLazySystemDLL("mfplat.dll").NewProc("MFCreateDXGIDeviceManager")
	if err := proc.Find(); err != nil {
		release(context)
		release(device)
		return err
	}
	hr, _, _ := proc.Call(uintptr(unsafe.Pointer(&resetToken)), uintptr(unsafe.Pointer(&manager)))
	if hr != 0 || manager == 0 {
		release(context)
		release(device)
		return fmt.Errorf("MFCreateDXGIDeviceManager 0x%x", hr)
	}
	if hr := comCall(manager, 7, device, uintptr(resetToken)); hr != 0 {
		release(manager)
		release(context)
		release(device)
		return fmt.Errorf("IMFDXGIDeviceManager.ResetDevice 0x%x", hr)
	}
	e.releaseD3D()
	e.d3dDevice = device
	e.d3dContext = context
	e.dxgiManager = manager
	e.d3dResetToken = resetToken
	e.d3dOwned = true
	if e.transform != 0 {
		if err := e.attachD3DManager(e.transform); err != nil {
			return err
		}
	}
	return nil
}

func (s *shareSession) copy(src, captureDev, captureCtx, encoderDev, encoderCtx uintptr, width, height int) (uintptr, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.method == "" || s.width != width || s.height != height || s.captureDev != captureDev || s.encoderDev != encoderDev {
		s.releaseLocked()
		s.captureDev = captureDev
		s.encoderDev = encoderDev
		s.width, s.height = width, height
		if err := s.openD3D11Locked(captureDev, encoderDev, width, height); err != nil {
			diag.Printf("cross-adapter share D3D11 failed: %v", err)
			s.releaseLocked()
			s.captureDev = captureDev
			s.encoderDev = encoderDev
			s.width, s.height = width, height
			if d12err := s.openD3D12Locked(captureDev, encoderDev, width, height); d12err != nil {
				return 0, "", fmt.Errorf("D3D11 %v; D3D12 %v", err, d12err)
			}
			s.method = "d3d12"
		} else {
			s.method = "d3d11"
		}
		if !s.logged {
			diag.Printf("cross-adapter share method=%s %dx%d", s.method, width, height)
			s.logged = true
		}
	}
	if s.method == "d3d12" {
		opened, err := s.d12.copy(src, captureCtx, encoderCtx)
		return opened, s.method, err
	}
	if hr := keyedAcquire(s.srcMutex, 0, 200); hr != 0 {
		return 0, s.method, fmt.Errorf("capture keyed mutex acquire 0x%x", hr)
	}
	comCall(captureCtx, 47, s.srcShared, src)
	if hr := keyedRelease(s.srcMutex, 1); hr != 0 {
		return 0, s.method, fmt.Errorf("capture keyed mutex release 0x%x", hr)
	}
	if hr := keyedAcquire(s.dstMutex, 1, 200); hr != 0 {
		return 0, s.method, fmt.Errorf("encoder keyed mutex acquire 0x%x", hr)
	}
	local, err := createGPUTexture(encoderDev, width, height, dxgiFormatBGRA, d3d11BindRenderTarget|d3d11BindShaderResource, d3d11UsageDefault, 0)
	if err != nil {
		_ = keyedRelease(s.dstMutex, 0)
		return 0, s.method, err
	}
	comCall(encoderCtx, 47, local, s.dstOpened)
	if hr := keyedRelease(s.dstMutex, 0); hr != 0 {
		release(local)
		return 0, s.method, fmt.Errorf("encoder keyed mutex release 0x%x", hr)
	}
	return local, s.method, nil
}

func (s *shareSession) openD3D11Locked(captureDev, encoderDev uintptr, width, height int) error {
	tex, handle, nthandle, err := createSharedBGRA(captureDev, width, height, true)
	if err != nil {
		tex, handle, nthandle, err = createSharedBGRA(captureDev, width, height, false)
		if err != nil {
			return err
		}
	}
	opened, err := openSharedTexture(encoderDev, handle, nthandle)
	if err != nil {
		release(tex)
		if nthandle && handle != 0 {
			_ = windows.CloseHandle(handle)
		}
		return err
	}
	s.srcShared = tex
	s.dstOpened = opened
	s.srcHandle = handle
	s.nthandle = nthandle
	s.srcMutex, _ = queryKeyedMutex(tex)
	s.dstMutex, _ = queryKeyedMutex(opened)
	return nil
}

func createSharedBGRA(device uintptr, width, height int, nthandle bool) (uintptr, windows.Handle, bool, error) {
	misc := uint32(d3d11MiscShared)
	if nthandle {
		misc = d3d11MiscSharedNThandle | d3d11MiscSharedKeyedMutex
	}
	desc := struct {
		Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality, Usage, BindFlags, CPUAccessFlags, MiscFlags uint32
	}{
		Width: uint32(width), Height: uint32(height), MipLevels: 1, ArraySize: 1,
		Format: dxgiFormatBGRA, SampleCount: 1, BindFlags: d3d11BindRenderTarget | d3d11BindShaderResource, MiscFlags: misc,
	}
	var tex uintptr
	if hr := comCall(device, 5, uintptr(unsafe.Pointer(&desc)), 0, uintptr(unsafe.Pointer(&tex))); hr != 0 || tex == 0 {
		return 0, 0, false, fmt.Errorf("CreateTexture2D shared 0x%x", hr)
	}
	if nthandle {
		iid := guid(0x30961379, 0x4609, 0x4a41, 0x99, 0x8e, 0x54, 0xfe, 0x56, 0x7e, 0xe0, 0xc1)
		res, err := queryInterface(tex, &iid)
		if err != nil {
			release(tex)
			return 0, 0, false, fmt.Errorf("IDXGIResource1: %v", err)
		}
		var handle windows.Handle
		hr := comCall(res, 12, 0, dxgiSharedRead|dxgiSharedWrite, 0, uintptr(unsafe.Pointer(&handle)))
		release(res)
		if hr != 0 || handle == 0 {
			release(tex)
			return 0, 0, false, fmt.Errorf("CreateSharedHandle 0x%x", hr)
		}
		return tex, handle, true, nil
	}
	iid := guid(0x035f3ab4, 0x482e, 0x4e50, 0xb4, 0x1f, 0x8a, 0x7f, 0x8b, 0xd8, 0x96, 0x0b)
	res, err := queryInterface(tex, &iid)
	if err != nil {
		release(tex)
		return 0, 0, false, fmt.Errorf("IDXGIResource: %v", err)
	}
	var handle windows.Handle
	hr := comCall(res, 8, uintptr(unsafe.Pointer(&handle)))
	release(res)
	if hr != 0 || handle == 0 {
		release(tex)
		return 0, 0, false, fmt.Errorf("GetSharedHandle 0x%x", hr)
	}
	return tex, handle, false, nil
}

func openSharedTexture(device uintptr, handle windows.Handle, nthandle bool) (uintptr, error) {
	if nthandle {
		iidDev1 := guid(0xa04bfb29, 0x08ef, 0x43d6, 0xa4, 0x9c, 0xa9, 0xbd, 0xbd, 0xcb, 0xe6, 0x86)
		dev1, err := queryInterface(device, &iidDev1)
		if err != nil {
			return 0, fmt.Errorf("ID3D11Device1: %v", err)
		}
		defer release(dev1)
		var opened uintptr
		iid := iidTexture2D
		hr := comCall(dev1, 48, uintptr(handle), uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&opened)))
		if hr != 0 || opened == 0 {
			return 0, fmt.Errorf("OpenSharedResource1 0x%x", hr)
		}
		return opened, nil
	}
	var opened uintptr
	iid := iidTexture2D
	hr := comCall(device, 28, uintptr(handle), uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&opened)))
	if hr != 0 || opened == 0 {
		return 0, fmt.Errorf("OpenSharedResource 0x%x", hr)
	}
	return opened, nil
}

func queryKeyedMutex(tex uintptr) (uintptr, error) {
	iid := guid(0x9d8e1289, 0xd7b3, 0x465f, 0x81, 0x26, 0x25, 0x0e, 0x34, 0x9a, 0xf8, 0x5d)
	return queryInterface(tex, &iid)
}

func keyedAcquire(mutex uintptr, key uint64, timeoutMs uint32) uintptr {
	if mutex == 0 {
		return 0
	}
	return comCall(mutex, 8, uintptr(key), uintptr(timeoutMs))
}

func keyedRelease(mutex uintptr, key uint64) uintptr {
	if mutex == 0 {
		return 0
	}
	return comCall(mutex, 9, uintptr(key))
}

func deviceAdapterLUID(device uintptr) uint64 {
	if device == 0 {
		return 0
	}
	iid := guid(0x54ec77fa, 0x1377, 0x44e6, 0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c)
	dxgiDev, err := queryInterface(device, &iid)
	if err != nil {
		return 0
	}
	defer release(dxgiDev)
	var adapter uintptr
	if hr := comCall(dxgiDev, 7, uintptr(unsafe.Pointer(&adapter))); hr != 0 || adapter == 0 {
		return 0
	}
	defer release(adapter)
	var desc struct {
		Description           [128]uint16
		VendorID              uint32
		DeviceID              uint32
		SubSysID              uint32
		Revision              uint32
		DedicatedVideoMemory  uintptr
		DedicatedSystemMemory uintptr
		SharedSystemMemory    uintptr
		AdapterLuidLow        uint32
		AdapterLuidHigh       int32
	}
	comCall(adapter, 8, uintptr(unsafe.Pointer(&desc)))
	return AdapterLUID(desc.AdapterLuidLow, desc.AdapterLuidHigh)
}

type d3d12Share struct {
	capture12, encoder12 uintptr
	captureQueue         uintptr
	encoderQueue         uintptr
	captureAlloc         uintptr
	encoderAlloc         uintptr
	captureList          uintptr
	encoderList          uintptr
	cross                uintptr
	opened               uintptr
	fenceCapture         uintptr
	fenceEncoder         uintptr
	fenceHandle          windows.Handle
	crossHandle          windows.Handle
	fenceValue           uint64
	capture11            uintptr
	capture11Ctx         uintptr
	encoder11            uintptr
	encoder11Ctx         uintptr
	on12Capture          uintptr
	on12Encoder          uintptr
	wrappedCapture       uintptr
	wrappedEncoder       uintptr
	width, height        int
	captureDev           uintptr
	encoderDev           uintptr
}

func (s *shareSession) openD3D12Locked(captureDev, encoderDev uintptr, width, height int) error {
	captureLUID := deviceAdapterLUID(captureDev)
	encoderLUID := deviceAdapterLUID(encoderDev)
	d12 := &d3d12Share{width: width, height: height, captureDev: captureDev, encoderDev: encoderDev}
	if err := d12.open(captureLUID, encoderLUID); err != nil {
		d12.close()
		return err
	}
	s.d12 = d12
	return nil
}

func (d *d3d12Share) open(captureLUID, encoderLUID uint64) error {
	var err error
	d.capture12, err = createD3D12Device(captureLUID)
	if err != nil {
		return fmt.Errorf("capture D3D12CreateDevice: %v", err)
	}
	d.encoder12, err = createD3D12Device(encoderLUID)
	if err != nil {
		return fmt.Errorf("encoder D3D12CreateDevice: %v", err)
	}
	d.captureQueue, err = createD3D12Queue(d.capture12)
	if err != nil {
		return fmt.Errorf("capture queue: %v", err)
	}
	d.encoderQueue, err = createD3D12Queue(d.encoder12)
	if err != nil {
		return fmt.Errorf("encoder queue: %v", err)
	}
	d.cross, err = createCrossAdapterTexture(d.capture12, d.width, d.height)
	if err != nil {
		return err
	}
	d.crossHandle, err = createD3D12SharedHandle(d.capture12, d.cross)
	if err != nil {
		return fmt.Errorf("cross-adapter CreateSharedHandle 0x%x", err)
	}
	d.opened, err = openD3D12Shared(d.encoder12, d.crossHandle)
	if err != nil {
		return err
	}
	d.fenceCapture, err = createD3D12Fence(d.capture12)
	if err != nil {
		return fmt.Errorf("capture fence: %v", err)
	}
	d.fenceHandle, err = createD3D12SharedHandle(d.capture12, d.fenceCapture)
	if err != nil {
		return fmt.Errorf("fence CreateSharedHandle: %v", err)
	}
	d.fenceEncoder, err = openD3D12Shared(d.encoder12, d.fenceHandle)
	if err != nil {
		return fmt.Errorf("OpenSharedHandle fence: %v", err)
	}
	d.capture11, d.capture11Ctx, d.on12Capture, err = createD3D11On12(d.capture12, d.captureQueue)
	if err != nil {
		return fmt.Errorf("capture 11on12: %v", err)
	}
	d.encoder11, d.encoder11Ctx, d.on12Encoder, err = createD3D11On12(d.encoder12, d.encoderQueue)
	if err != nil {
		return fmt.Errorf("encoder 11on12: %v", err)
	}
	d.wrappedCapture, err = wrapD3D12Resource(d.on12Capture, d.cross)
	if err != nil {
		return fmt.Errorf("wrap capture cross-adapter: %v", err)
	}
	d.wrappedEncoder, err = wrapD3D12Resource(d.on12Encoder, d.opened)
	if err != nil {
		return fmt.Errorf("wrap encoder cross-adapter: %v", err)
	}
	return nil
}

func (d *d3d12Share) copy(src, captureCtx, encoderCtx uintptr) (uintptr, error) {
	bridge, handle, nth, err := createSharedBGRA(d.captureDev, d.width, d.height, true)
	if err != nil {
		return 0, fmt.Errorf("same-adapter bridge create: %v", err)
	}
	defer release(bridge)
	if nth && handle != 0 {
		defer windows.CloseHandle(handle)
	}
	comCall(captureCtx, 47, bridge, src)
	openedBridge, err := openSharedTexture(d.capture11, handle, true)
	if err != nil {
		return 0, fmt.Errorf("same-adapter bridge open on 11on12: %v", err)
	}
	defer release(openedBridge)
	acquireWrapped(d.on12Capture, d.wrappedCapture)
	comCall(d.capture11Ctx, 47, d.wrappedCapture, openedBridge)
	releaseWrapped(d.on12Capture, d.wrappedCapture)
	d.fenceValue++
	if hr := comCall(d.captureQueue, 14, d.fenceCapture, uintptr(d.fenceValue)); hr != 0 {
		return 0, fmt.Errorf("capture fence Signal 0x%x", hr)
	}
	if err := waitFence(d.fenceEncoder, d.fenceValue); err != nil {
		return 0, err
	}
	local11, err := createGPUTexture(d.encoder11, d.width, d.height, dxgiFormatBGRA, d3d11BindRenderTarget|d3d11BindShaderResource, d3d11UsageDefault, 0)
	if err != nil {
		return 0, err
	}
	defer release(local11)
	acquireWrapped(d.on12Encoder, d.wrappedEncoder)
	comCall(d.encoder11Ctx, 47, local11, d.wrappedEncoder)
	releaseWrapped(d.on12Encoder, d.wrappedEncoder)
	outBridge, outHandle, outNT, err := createSharedBGRA(d.encoder11, d.width, d.height, true)
	if err != nil {
		return 0, fmt.Errorf("encoder bridge create: %v", err)
	}
	defer release(outBridge)
	if outNT && outHandle != 0 {
		defer windows.CloseHandle(outHandle)
	}
	comCall(d.encoder11Ctx, 47, outBridge, local11)
	opened, err := openSharedTexture(d.encoderDev, outHandle, true)
	if err != nil {
		return 0, fmt.Errorf("encoder bridge open: %v", err)
	}
	local, err := createGPUTexture(d.encoderDev, d.width, d.height, dxgiFormatBGRA, d3d11BindRenderTarget|d3d11BindShaderResource, d3d11UsageDefault, 0)
	if err != nil {
		release(opened)
		return 0, err
	}
	comCall(encoderCtx, 47, local, opened)
	release(opened)
	return local, nil
}

func (d *d3d12Share) close() {
	if d == nil {
		return
	}
	release(d.wrappedCapture)
	release(d.wrappedEncoder)
	release(d.on12Capture)
	release(d.on12Encoder)
	release(d.capture11Ctx)
	release(d.encoder11Ctx)
	release(d.capture11)
	release(d.encoder11)
	release(d.fenceEncoder)
	release(d.fenceCapture)
	release(d.opened)
	release(d.cross)
	release(d.encoderQueue)
	release(d.captureQueue)
	release(d.encoder12)
	release(d.capture12)
	if d.crossHandle != 0 {
		_ = windows.CloseHandle(d.crossHandle)
	}
	if d.fenceHandle != 0 {
		_ = windows.CloseHandle(d.fenceHandle)
	}
}

func createD3D12Device(luid uint64) (uintptr, error) {
	adapter, err := dxgiAdapterByLUID(luid)
	if err != nil {
		return 0, err
	}
	defer release(adapter)
	proc := windows.NewLazySystemDLL("d3d12.dll").NewProc("D3D12CreateDevice")
	if err := proc.Find(); err != nil {
		return 0, err
	}
	iid := guid(0x189819f1, 0x1db6, 0x4b57, 0xbe, 0x54, 0x18, 0x21, 0x33, 0x9b, 0x85, 0xf7)
	var device uintptr
	hr, _, _ := proc.Call(adapter, 0xb000, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&device)))
	if hr != 0 || device == 0 {
		return 0, fmt.Errorf("D3D12CreateDevice 0x%x", hr)
	}
	return device, nil
}

func createD3D12Queue(device uintptr) (uintptr, error) {
	desc := struct {
		Type     uint32
		Priority int32
		Flags    uint32
		NodeMask uint32
	}{}
	var queue uintptr
	iid := guid(0x0ec870a6, 0x5d7e, 0x4c22, 0x8c, 0xfc, 0x5b, 0xaa, 0xe0, 0x76, 0x16, 0xed)
	if hr := comCall(device, 8, uintptr(unsafe.Pointer(&desc)), uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&queue))); hr != 0 || queue == 0 {
		return 0, fmt.Errorf("CreateCommandQueue 0x%x", hr)
	}
	return queue, nil
}

func createCrossAdapterTexture(device uintptr, width, height int) (uintptr, error) {
	heap := struct {
		Type, CPUPage, MemoryPool, CreationNode, VisibleNode uint32
	}{Type: d3d12HeapTypeDefault, CreationNode: 1, VisibleNode: 1}
	desc := struct {
		Dimension        uint32
		_                uint32
		Alignment        uint64
		Width            uint64
		Height           uint32
		DepthOrArraySize uint16
		MipLevels        uint16
		Format           uint32
		SampleCount      uint32
		SampleQuality    uint32
		Layout           uint32
		Flags            uint32
	}{
		Dimension: 3, Width: uint64(width), Height: uint32(height), DepthOrArraySize: 1, MipLevels: 1,
		Format: dxgiFormatBGRA, SampleCount: 1, Layout: d3d12LayoutRowMajor,
		Flags: d3d12ResourceFlagCross | d3d12ResourceFlagSimul,
	}
	var res uintptr
	iid := iidD3D12Resource
	hr := comCall(device, 27, uintptr(unsafe.Pointer(&heap)), d3d12HeapFlagShared|d3d12HeapFlagCrossAdapter, uintptr(unsafe.Pointer(&desc)), d3d12StateCommon, 0, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&res)))
	if hr != 0 || res == 0 {
		return 0, fmt.Errorf("CreateCommittedResource cross-adapter 0x%x", hr)
	}
	return res, nil
}

var iidD3D12Resource = guid(0x696442be, 0xa72e, 0x4059, 0xbc, 0x79, 0x5b, 0x5c, 0x98, 0x04, 0x0f, 0xad)

func createD3D12SharedHandle(device, object uintptr) (windows.Handle, error) {
	var handle windows.Handle
	hr := comCall(device, 31, object, 0, genericAll, 0, uintptr(unsafe.Pointer(&handle)))
	if hr != 0 || handle == 0 {
		return 0, fmt.Errorf("0x%x", hr)
	}
	return handle, nil
}

func openD3D12Shared(device uintptr, handle windows.Handle) (uintptr, error) {
	var opened uintptr
	iid := iidD3D12Resource
	hr := comCall(device, 32, uintptr(handle), uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&opened)))
	if hr != 0 || opened == 0 {
		// Fence opens use the same slot; caller checks the error text.
		iidFence := guid(0x0a753dcf, 0xc4d8, 0x4b91, 0xad, 0xf6, 0xbe, 0x5a, 0x60, 0xd9, 0x5a, 0x76)
		hr = comCall(device, 32, uintptr(handle), uintptr(unsafe.Pointer(&iidFence)), uintptr(unsafe.Pointer(&opened)))
		if hr != 0 || opened == 0 {
			return 0, fmt.Errorf("OpenSharedHandle 0x%x", hr)
		}
	}
	return opened, nil
}

func createD3D12Fence(device uintptr) (uintptr, error) {
	var fence uintptr
	iid := guid(0x0a753dcf, 0xc4d8, 0x4b91, 0xad, 0xf6, 0xbe, 0x5a, 0x60, 0xd9, 0x5a, 0x76)
	hr := comCall(device, 36, 0, d3d12FenceFlagShared|d3d12FenceFlagCross, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&fence)))
	if hr != 0 || fence == 0 {
		return 0, fmt.Errorf("CreateFence 0x%x", hr)
	}
	return fence, nil
}

func waitFence(fence uintptr, value uint64) error {
	deadline := time.Now().Add(200 * time.Millisecond)
	for time.Now().Before(deadline) {
		completed := comCall(fence, 8)
		if uint64(completed) >= value {
			return nil
		}
		time.Sleep(time.Millisecond)
	}
	return fmt.Errorf("cross-adapter fence timeout")
}

func createD3D11On12(device12, queue uintptr) (uintptr, uintptr, uintptr, error) {
	proc := windows.NewLazySystemDLL("d3d11.dll").NewProc("D3D11On12CreateDevice")
	if err := proc.Find(); err != nil {
		return 0, 0, 0, err
	}
	queues := queue
	var device11, context uintptr
	hr, _, _ := proc.Call(device12, 0, 0, 0, uintptr(unsafe.Pointer(&queues)), 1, 0, uintptr(unsafe.Pointer(&device11)), uintptr(unsafe.Pointer(&context)), 0)
	if hr != 0 || device11 == 0 {
		return 0, 0, 0, fmt.Errorf("D3D11On12CreateDevice 0x%x", hr)
	}
	iid := guid(0x85611e73, 0x70a9, 0x490e, 0x96, 0x14, 0xa9, 0xe3, 0x02, 0x77, 0x79, 0x04)
	on12, err := queryInterface(device11, &iid)
	if err != nil {
		release(context)
		release(device11)
		return 0, 0, 0, err
	}
	return device11, context, on12, nil
}

func wrapD3D12Resource(on12, resource uintptr) (uintptr, error) {
	flags := struct{ BindFlags, MiscFlags, CPUAccessFlags, StructureByteStride uint32 }{
		BindFlags: d3d11BindShaderResource,
	}
	var wrapped uintptr
	iid := iidTexture2D
	hr := comCall(on12, 3, resource, uintptr(unsafe.Pointer(&flags)), d3d12StateCommon, d3d12StateCommon, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&wrapped)))
	if hr != 0 || wrapped == 0 {
		return 0, fmt.Errorf("CreateWrappedResource 0x%x", hr)
	}
	return wrapped, nil
}

func acquireWrapped(on12, resource uintptr) {
	if on12 == 0 || resource == 0 {
		return
	}
	resources := resource
	comCall(on12, 4, uintptr(unsafe.Pointer(&resources)), 1)
}

func releaseWrapped(on12, resource uintptr) {
	if on12 == 0 || resource == 0 {
		return
	}
	resources := resource
	comCall(on12, 5, uintptr(unsafe.Pointer(&resources)), 1)
}
