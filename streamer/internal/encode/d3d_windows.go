//go:build windows

package encode

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/winptr"
)

const (
	d3dDriverTypeHardware         = 1
	d3d11CreateDeviceBgraSupport  = 0x20
	d3d11CreateDeviceVideoSupport = 0x800
	d3d11SDKVersion               = 7
	mftMessageSetD3DManager       = 0x00000002
)

func (e *mfEncoder) ensureD3DManager() error {
	if e.dxgiManager != 0 && e.d3dDevice != 0 {
		return nil
	}
	device, context, err := createD3D11Device()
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
	e.d3dDevice = device
	e.d3dContext = context
	e.dxgiManager = manager
	e.d3dResetToken = resetToken
	return nil
}

func (e *mfEncoder) attachD3DManager(transform uintptr) error {
	if transform == 0 {
		return fmt.Errorf("missing transform")
	}
	if !transformD3D11Aware(transform) {
		e.d3dAttached = false
		return nil
	}
	if err := e.ensureD3DManager(); err != nil {
		return err
	}
	if hr := comCall(transform, 23, mftMessageSetD3DManager, e.dxgiManager); hr != 0 {
		return fmt.Errorf("MFT_MESSAGE_SET_D3D_MANAGER 0x%x", hr)
	}
	e.d3dAttached = true
	return nil
}

func (e *mfEncoder) releaseD3D() {
	if e.dxgiManager != 0 {
		release(e.dxgiManager)
		e.dxgiManager = 0
	}
	if e.d3dContext != 0 {
		release(e.d3dContext)
		e.d3dContext = 0
	}
	if e.d3dDevice != 0 {
		release(e.d3dDevice)
		e.d3dDevice = 0
	}
	e.d3dAttached = false
	e.d3dResetToken = 0
}

func createD3D11Device() (uintptr, uintptr, error) {
	device, context, err := d3d11CreateDevice(d3d11CreateDeviceBgraSupport | d3d11CreateDeviceVideoSupport)
	if err == nil {
		return device, context, nil
	}
	diag.Printf("D3D11CreateDevice with video support failed: %v", err)
	return d3d11CreateDevice(d3d11CreateDeviceBgraSupport)
}

func d3d11CreateDevice(flags uint32) (uintptr, uintptr, error) {
	proc := windows.NewLazySystemDLL("d3d11.dll").NewProc("D3D11CreateDevice")
	if err := proc.Find(); err != nil {
		return 0, 0, err
	}
	var device uintptr
	var context uintptr
	hr, _, _ := proc.Call(
		0,
		d3dDriverTypeHardware,
		0,
		uintptr(flags),
		0,
		0,
		d3d11SDKVersion,
		uintptr(unsafe.Pointer(&device)),
		0,
		uintptr(unsafe.Pointer(&context)),
	)
	if hr != 0 || device == 0 {
		if context != 0 {
			release(context)
		}
		if device != 0 {
			release(device)
		}
		return 0, 0, fmt.Errorf("D3D11CreateDevice 0x%x", hr)
	}
	enableD3D11Multithread(device)
	return device, context, nil
}

func enableD3D11Multithread(device uintptr) {
	iid := guid(0x9b7e4e00, 0x342c, 0x4106, 0xa1, 0x9f, 0x4f, 0x27, 0x04, 0xf6, 0x89, 0xf0)
	mt, err := queryInterface(device, &iid)
	if err != nil || mt == 0 {
		return
	}
	defer release(mt)
	comCall(mt, 5, 1) // ID3D10Multithread::SetMultithreadProtected(TRUE)
}

func transformD3D11Aware(transform uintptr) bool {
	var attrs uintptr
	if hr := comCall(transform, 8, uintptr(unsafe.Pointer(&attrs))); hr != 0 || attrs == 0 {
		return false
	}
	defer release(attrs)
	key := guidMFSaD3D11Aware
	var aware uint32
	if hr := comCall(attrs, 7, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&aware))); hr != 0 {
		return false
	}
	return aware != 0
}

func activateFriendlyName(act uintptr) string {
	if act == 0 {
		return ""
	}
	key := guidMFTFriendlyName
	var ptr uintptr
	var length uint32
	if hr := comCall(act, 13, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&ptr)), uintptr(unsafe.Pointer(&length))); hr != 0 || ptr == 0 {
		return ""
	}
	defer coTaskMemFree(ptr)
	if length == 0 {
		return windows.UTF16PtrToString((*uint16)(winptr.FromUintptr(ptr)))
	}
	u16 := unsafe.Slice((*uint16)(winptr.FromUintptr(ptr)), length+1)
	return windows.UTF16ToString(u16)
}
