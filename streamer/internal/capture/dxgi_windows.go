//go:build windows

package capture

import (
	"fmt"
	"sync"
	"syscall"
	"unsafe"

	"darkhelpdesk/streamer/internal/protocol"
	"darkhelpdesk/streamer/internal/winptr"
	"github.com/go-ole/go-ole"
	"golang.org/x/sys/windows"
)

// DXGI Desktop Duplication is attempted first. If COM/DXGI is unavailable
// (RDP session, missing GPU duplication, locked desktop), GDI BitBlt is used.
type dxgiCapturer struct {
	mu       sync.Mutex
	fallback *gdiCapturer
	ready    bool
	device   uintptr
	context  uintptr
	dup      uintptr
	staging  uintptr
	width    int
	height   int
	originX  int
	originY  int
}

func openPlatform() (Capturer, error) {
	gdi, err := openGDI()
	if err != nil {
		return nil, err
	}
	dxgi := &dxgiCapturer{fallback: gdi}
	if err := dxgi.init(); err == nil {
		dxgi.ready = true
	}
	return dxgi, nil
}

func (c *dxgiCapturer) Monitors() []protocol.Monitor { return c.fallback.Monitors() }

func (c *dxgiCapturer) Capture(monitorID string) (Frame, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ready {
		frame, err := c.captureDXGI(monitorID)
		if err == nil {
			return frame, nil
		}
		c.resetDuplication()
		if err := c.initLocked(); err != nil {
			c.ready = false
		}
	}
	return c.fallback.Capture(monitorID)
}

func (c *dxgiCapturer) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.releaseDXGI()
	c.fallback.Close()
}

func (c *dxgiCapturer) init() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.initLocked()
}

func (c *dxgiCapturer) initLocked() error {
	if err := ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED); err != nil {
		if oleErr, ok := err.(*ole.OleError); !ok || oleErr.Code() != 0x80010106 {
			// GDI remains available even if COM init reports a different mode.
		}
	}
	c.releaseDXGI()
	device, context, err := createD3DDevice()
	if err != nil {
		return err
	}
	c.device, c.context = device, context
	dup, width, height, x, y, err := duplicatePrimary(device)
	if err != nil {
		c.releaseDXGI()
		return err
	}
	c.dup, c.width, c.height, c.originX, c.originY = dup, width, height, x, y
	staging, err := createStaging(device, width, height)
	if err != nil {
		c.releaseDXGI()
		return err
	}
	c.staging = staging
	return nil
}

func (c *dxgiCapturer) captureDXGI(monitorID string) (Frame, error) {
	if c.dup == 0 || c.staging == 0 || c.context == 0 {
		return Frame{}, fmt.Errorf("dxgi not ready")
	}
	mons := c.fallback.Monitors()
	// Desktop Duplication is per output. Multi-monitor "all" and non-primary
	// single displays stay on the GDI virtual-desktop path so every screen is included.
	if monitorID == "" || monitorID == "all" {
		if len(mons) != 1 {
			return Frame{}, fmt.Errorf("dxgi all-monitors uses gdi stitch")
		}
	} else {
		primary := true
		for _, mon := range mons {
			if mon.ID == monitorID {
				primary = mon.Primary
				break
			}
		}
		if !primary {
			return Frame{}, fmt.Errorf("dxgi secondary monitor uses gdi")
		}
	}

	var info dxgiOutduplFrameInfo
	var resource uintptr
	hr := comCall(c.dup, 8, 16, uintptr(unsafe.Pointer(&info)), uintptr(unsafe.Pointer(&resource)))
	if hr == 0x887A0027 { // DXGI_ERROR_WAIT_TIMEOUT
		return Frame{}, fmt.Errorf("dxgi timeout")
	}
	if hr != 0 || resource == 0 {
		return Frame{}, fmt.Errorf("AcquireNextFrame 0x%x", hr)
	}
	defer comCall(c.dup, 14)
	defer release(resource)

	tex, err := queryInterface(resource, &iidTexture2D)
	if err != nil {
		return Frame{}, err
	}
	defer release(tex)
	comCall(c.context, 47, c.staging, tex) // CopyResource

	var mapped mappedSubresource
	hr = comCall(c.context, 14, c.staging, 0, 1, 0, uintptr(unsafe.Pointer(&mapped))) // Map READ
	if hr != 0 || mapped.PData == 0 {
		return Frame{}, fmt.Errorf("Map failed 0x%x", hr)
	}
	defer comCall(c.context, 15, c.staging, 0)

	bgra := make([]byte, c.width*c.height*4)
	src := unsafe.Slice((*byte)(winptr.FromUintptr(mapped.PData)), int(mapped.RowPitch)*c.height)
	for y := 0; y < c.height; y++ {
		copy(bgra[y*c.width*4:(y+1)*c.width*4], src[y*int(mapped.RowPitch):y*int(mapped.RowPitch)+c.width*4])
	}
	return Frame{Width: c.width, Height: c.height, BGRA: bgra, X: c.originX, Y: c.originY}, nil
}

func (c *dxgiCapturer) resetDuplication() {
	if c.dup != 0 {
		release(c.dup)
		c.dup = 0
	}
}

func (c *dxgiCapturer) releaseDXGI() {
	if c.staging != 0 {
		release(c.staging)
		c.staging = 0
	}
	if c.dup != 0 {
		release(c.dup)
		c.dup = 0
	}
	if c.context != 0 {
		release(c.context)
		c.context = 0
	}
	if c.device != 0 {
		release(c.device)
		c.device = 0
	}
}

type dxgiOutduplFrameInfo struct {
	LastPresentTime           int64
	LastMouseUpdateTime       int64
	AccumulatedFrames         uint32
	RectsCoalesced            int32
	ProtectedContentMaskedOut int32
	PointerX                  int32
	PointerY                  int32
	PointerVisible            int32
	TotalMetadataBufferSize   uint32
	PointerShapeBufferSize    uint32
}

type mappedSubresource struct {
	PData      uintptr
	RowPitch   uint32
	DepthPitch uint32
}

type texture2DDesc struct {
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
}

var (
	iidDXGIDevice  = guid(0x54ec77fa, 0x1377, 0x44e6, 0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c)
	iidDXGIOutput1 = guid(0x00cddea8, 0x939b, 0x4b83, 0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc)
	iidTexture2D   = guid(0x6f15aaf2, 0xd208, 0x4e89, 0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c)
)

func guid(d1 uint32, d2, d3 uint16, b ...byte) windows.GUID {
	var g windows.GUID
	g.Data1, g.Data2, g.Data3 = d1, d2, d3
	copy(g.Data4[:], b)
	return g
}

func createD3DDevice() (uintptr, uintptr, error) {
	d3d := windows.NewLazySystemDLL("d3d11.dll")
	create := d3d.NewProc("D3D11CreateDevice")
	if err := create.Find(); err != nil {
		return 0, 0, err
	}
	var device, context uintptr
	var level uint32
	hr, _, _ := create.Call(
		0,
		1, // hardware
		0,
		0x20, // BGRA support
		0,
		0,
		7,
		uintptr(unsafe.Pointer(&device)),
		uintptr(unsafe.Pointer(&level)),
		uintptr(unsafe.Pointer(&context)),
	)
	if hr != 0 || device == 0 {
		return 0, 0, fmt.Errorf("D3D11CreateDevice 0x%x", hr)
	}
	return device, context, nil
}

func duplicatePrimary(device uintptr) (uintptr, int, int, int, int, error) {
	dxgiDev, err := queryInterface(device, &iidDXGIDevice)
	if err != nil {
		return 0, 0, 0, 0, 0, err
	}
	defer release(dxgiDev)
	var adapter uintptr
	if hr := comCall(dxgiDev, 7, uintptr(unsafe.Pointer(&adapter))); hr != 0 || adapter == 0 {
		return 0, 0, 0, 0, 0, fmt.Errorf("GetAdapter 0x%x", hr)
	}
	defer release(adapter)
	var output uintptr
	if hr := comCall(adapter, 7, 0, uintptr(unsafe.Pointer(&output))); hr != 0 || output == 0 {
		return 0, 0, 0, 0, 0, fmt.Errorf("EnumOutputs 0x%x", hr)
	}
	defer release(output)
	output1, err := queryInterface(output, &iidDXGIOutput1)
	if err != nil {
		return 0, 0, 0, 0, 0, err
	}
	defer release(output1)
	var dup uintptr
	if hr := comCall(output1, 22, device, uintptr(unsafe.Pointer(&dup))); hr != 0 || dup == 0 {
		return 0, 0, 0, 0, 0, fmt.Errorf("DuplicateOutput 0x%x", hr)
	}
	var desc dxgiOutputDesc
	comCall(output, 7, uintptr(unsafe.Pointer(&desc)))
	width := int(desc.Desktop.Right - desc.Desktop.Left)
	height := int(desc.Desktop.Bottom - desc.Desktop.Top)
	if width <= 0 || height <= 0 {
		release(dup)
		return 0, 0, 0, 0, 0, fmt.Errorf("invalid dxgi output size")
	}
	return dup, width, height, int(desc.Desktop.Left), int(desc.Desktop.Top), nil
}

type dxgiOutputDesc struct {
	DeviceName         [32]uint16
	Desktop            rect
	AttachedToDesktop  int32
	Rotation           uint32
	Monitor            uintptr
}

func createStaging(device uintptr, width, height int) (uintptr, error) {
	desc := texture2DDesc{
		Width:          uint32(width),
		Height:         uint32(height),
		MipLevels:      1,
		ArraySize:      1,
		Format:         87, // B8G8R8A8_UNORM
		SampleCount:    1,
		Usage:          3, // STAGING
		CPUAccessFlags: 0x20000,
	}
	var tex uintptr
	if hr := comCall(device, 5, uintptr(unsafe.Pointer(&desc)), 0, uintptr(unsafe.Pointer(&tex))); hr != 0 || tex == 0 {
		return 0, fmt.Errorf("CreateTexture2D 0x%x", hr)
	}
	return tex, nil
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
