//go:build windows

package capture

import (
	"fmt"
	"runtime"
	"sync"
	"syscall"
	"unsafe"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/protocol"
	"darkhelpdesk/streamer/internal/winptr"
	"github.com/go-ole/go-ole"
	"golang.org/x/sys/windows"
)

const (
	dxgiErrorNotFound    = 0x887A0002
	dxgiErrorAccessLost  = 0x887A0026
	dxgiErrorWaitTimeout = 0x887A0027
)

// DXGI Desktop Duplication is attempted first. If COM/DXGI is unavailable
// (RDP session, missing GPU duplication, locked desktop), GDI BitBlt is used.
type dxgiCapturer struct {
	mu       sync.Mutex
	fallback *gdiCapturer
	ready    bool
	tried    bool
	logged   string
	device   uintptr
	context  uintptr
	outputs  []dxgiOutput
	canvas   []byte
	snaps    [2][]byte
	snapI    int
	locked   bool
	fps      int
}

func (c *dxgiCapturer) SetFPS(fps int) {
	c.mu.Lock()
	c.fps = fps
	c.mu.Unlock()
}

type dxgiOutput struct {
	output1 uintptr
	dup     uintptr
	staging uintptr
	width   int
	height  int
	x       int
	y       int
	cache   []byte
	filled  bool
}

func openPlatform() (Capturer, error) {
	gdi, err := openGDI()
	if err != nil {
		return nil, err
	}
	return &dxgiCapturer{fallback: gdi}, nil
}

func (c *dxgiCapturer) Monitors() []protocol.Monitor { return c.fallback.Monitors() }

func (c *dxgiCapturer) Capture(monitorID string) (Frame, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.locked {
		runtime.LockOSThread()
		c.locked = true
	}
	if !c.tried {
		c.tried = true
		if err := c.initLocked(); err != nil {
			c.ready = false
			c.logMode("gdi-fallback", err)
		} else {
			c.ready = true
			c.logMode("dxgi-multi", nil)
		}
	}
	if c.ready {
		frame, err := c.captureDXGI(monitorID)
		if err == nil {
			return frame, nil
		}
		if err := c.initLocked(); err != nil {
			c.ready = false
			c.logMode("gdi-fallback", err)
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

func (c *dxgiCapturer) logMode(mode string, err error) {
	if c.logged == mode {
		return
	}
	c.logged = mode
	if mode == "dxgi-multi" {
		diag.Printf("capture=dxgi-multi outputs=%d", len(c.outputs))
		return
	}
	diag.Printf("capture=gdi-fallback reason=%v", err)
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
	outputs, err := duplicateAllOutputs(device)
	if err != nil {
		c.releaseDXGI()
		return err
	}
	c.outputs = outputs
	mons := c.fallback.Monitors()
	if len(mons) > 0 && len(c.outputs) < len(mons) {
		c.releaseDXGI()
		return fmt.Errorf("dxgi duplicated %d of %d monitors", len(outputs), len(mons))
	}
	return nil
}

func (c *dxgiCapturer) captureDXGI(monitorID string) (Frame, error) {
	if c.device == 0 || c.context == 0 || len(c.outputs) == 0 {
		return Frame{}, fmt.Errorf("dxgi not ready")
	}
	mons := c.fallback.Monitors()
	if len(mons) > 0 && len(c.outputs) < len(mons) {
		return Frame{}, fmt.Errorf("dxgi monitor count changed")
	}

	wantAll := monitorID == "" || monitorID == "all"
	var selected *protocol.Monitor
	if !wantAll {
		for i := range mons {
			if mons[i].ID == monitorID {
				selected = &mons[i]
				break
			}
		}
		if selected == nil {
			return Frame{}, fmt.Errorf("unknown monitor %s", monitorID)
		}
	}

	firstFrame := false
	for i := range c.outputs {
		if !c.outputs[i].filled {
			firstFrame = true
			break
		}
	}
	timeout := uintptr(AcquireTimeoutMS(c.fps, firstFrame))

	frames := make([]OutputFrame, 0, len(c.outputs))
	matched := false
	for i := range c.outputs {
		out := &c.outputs[i]
		if err := c.refreshOutput(out, timeout); err != nil {
			return Frame{}, err
		}
		if !out.filled || len(out.cache) < out.width*out.height*4 {
			return Frame{}, fmt.Errorf("dxgi output cache empty")
		}
		frame := OutputFrame{X: out.x, Y: out.y, Width: out.width, Height: out.height, BGRA: out.cache}
		if wantAll {
			frames = append(frames, frame)
			continue
		}
		if selected != nil && out.x == selected.X && out.y == selected.Y && out.width == selected.Width && out.height == selected.Height {
			matched = true
			return Frame{Width: out.width, Height: out.height, BGRA: c.takeSnap(out.cache), X: out.x, Y: out.y}, nil
		}
	}
	if !wantAll && !matched {
		return Frame{}, fmt.Errorf("dxgi monitor %s not duplicated", monitorID)
	}

	minX, minY, width, height := VirtualBounds(frames)
	if width <= 0 || height <= 0 {
		return Frame{}, fmt.Errorf("invalid dxgi virtual bounds")
	}
	need := width * height * 4
	if cap(c.canvas) < need {
		c.canvas = make([]byte, need)
	}
	c.canvas = c.canvas[:need]
	CompositeBGRA(c.canvas, width, height, minX, minY, frames)
	return Frame{Width: width, Height: height, BGRA: c.takeSnap(c.canvas), X: minX, Y: minY}, nil
}

func (c *dxgiCapturer) takeSnap(src []byte) []byte {
	i := c.snapI
	c.snapI ^= 1
	if cap(c.snaps[i]) < len(src) {
		c.snaps[i] = make([]byte, len(src))
	}
	dst := c.snaps[i][:len(src)]
	copy(dst, src)
	return dst
}

func (c *dxgiCapturer) refreshOutput(out *dxgiOutput, timeout uintptr) error {
	if out.dup == 0 {
		if err := c.recreateDuplication(out); err != nil {
			return err
		}
	}
	var info dxgiOutduplFrameInfo
	var resource uintptr
	hr := comCall(out.dup, 8, timeout, uintptr(unsafe.Pointer(&info)), uintptr(unsafe.Pointer(&resource)))
	code := uint32(hr)
	if code == dxgiErrorWaitTimeout {
		if !out.filled {
			return fmt.Errorf("dxgi timeout with empty cache")
		}
		return nil
	}
	if code == dxgiErrorAccessLost {
		if err := c.recreateDuplication(out); err != nil {
			return err
		}
		hr = comCall(out.dup, 8, timeout, uintptr(unsafe.Pointer(&info)), uintptr(unsafe.Pointer(&resource)))
		code = uint32(hr)
		if code == dxgiErrorWaitTimeout {
			if !out.filled {
				return fmt.Errorf("dxgi timeout after access lost")
			}
			return nil
		}
	}
	if code != 0 || resource == 0 {
		return fmt.Errorf("AcquireNextFrame 0x%x", code)
	}
	defer comCall(out.dup, 14)
	defer release(resource)

	tex, err := queryInterface(resource, &iidTexture2D)
	if err != nil {
		return err
	}
	defer release(tex)

	var desc texture2DDesc
	comCall(tex, 10, uintptr(unsafe.Pointer(&desc)))
	width, height := int(desc.Width), int(desc.Height)
	if width <= 0 || height <= 0 {
		width, height = out.width, out.height
	}
	if out.staging == 0 || out.width != width || out.height != height {
		if out.staging != 0 {
			release(out.staging)
			out.staging = 0
		}
		staging, err := createStaging(c.device, width, height)
		if err != nil {
			return err
		}
		out.staging = staging
		out.width, out.height = width, height
		out.cache = make([]byte, width*height*4)
	}
	comCall(c.context, 47, out.staging, tex) // CopyResource

	var mapped mappedSubresource
	hr = comCall(c.context, 14, out.staging, 0, 1, 0, uintptr(unsafe.Pointer(&mapped))) // Map READ
	if hr != 0 || mapped.PData == 0 {
		return fmt.Errorf("Map failed 0x%x", hr)
	}
	defer comCall(c.context, 15, out.staging, 0)

	need := out.width * out.height * 4
	if cap(out.cache) < need {
		out.cache = make([]byte, need)
	}
	out.cache = out.cache[:need]
	src := unsafe.Slice((*byte)(winptr.FromUintptr(mapped.PData)), int(mapped.RowPitch)*out.height)
	for y := 0; y < out.height; y++ {
		copy(out.cache[y*out.width*4:(y+1)*out.width*4], src[y*int(mapped.RowPitch):y*int(mapped.RowPitch)+out.width*4])
	}
	out.filled = true
	return nil
}

func (c *dxgiCapturer) recreateDuplication(out *dxgiOutput) error {
	if out.dup != 0 {
		release(out.dup)
		out.dup = 0
	}
	if out.output1 == 0 || c.device == 0 {
		return fmt.Errorf("dxgi output unavailable")
	}
	var dup uintptr
	if hr := comCall(out.output1, 22, c.device, uintptr(unsafe.Pointer(&dup))); hr != 0 || dup == 0 {
		return fmt.Errorf("DuplicateOutput 0x%x", hr)
	}
	out.dup = dup
	return nil
}

func (c *dxgiCapturer) releaseDXGI() {
	for i := range c.outputs {
		out := &c.outputs[i]
		if out.staging != 0 {
			release(out.staging)
			out.staging = 0
		}
		if out.dup != 0 {
			release(out.dup)
			out.dup = 0
		}
		if out.output1 != 0 {
			release(out.output1)
			out.output1 = 0
		}
		out.cache = nil
	}
	c.outputs = nil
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

func duplicateAllOutputs(device uintptr) ([]dxgiOutput, error) {
	dxgiDev, err := queryInterface(device, &iidDXGIDevice)
	if err != nil {
		return nil, err
	}
	defer release(dxgiDev)
	var adapter uintptr
	if hr := comCall(dxgiDev, 7, uintptr(unsafe.Pointer(&adapter))); hr != 0 || adapter == 0 {
		return nil, fmt.Errorf("GetAdapter 0x%x", hr)
	}
	defer release(adapter)

	var outputs []dxgiOutput
	for index := 0; ; index++ {
		var output uintptr
		hr := comCall(adapter, 7, uintptr(index), uintptr(unsafe.Pointer(&output)))
		if uint32(hr) == dxgiErrorNotFound || output == 0 {
			break
		}
		if hr != 0 {
			release(output)
			break
		}
		var desc dxgiOutputDesc
		comCall(output, 7, uintptr(unsafe.Pointer(&desc)))
		if desc.AttachedToDesktop == 0 {
			release(output)
			continue
		}
		if desc.Rotation > 1 {
			release(output)
			releaseOutputs(outputs)
			return nil, fmt.Errorf("rotated dxgi output")
		}
		output1, err := queryInterface(output, &iidDXGIOutput1)
		release(output)
		if err != nil {
			releaseOutputs(outputs)
			return nil, err
		}
		width := int(desc.Desktop.Right - desc.Desktop.Left)
		height := int(desc.Desktop.Bottom - desc.Desktop.Top)
		if width <= 0 || height <= 0 {
			release(output1)
			releaseOutputs(outputs)
			return nil, fmt.Errorf("invalid dxgi output size")
		}
		item := dxgiOutput{
			output1: output1,
			width:   width,
			height:  height,
			x:       int(desc.Desktop.Left),
			y:       int(desc.Desktop.Top),
		}
		if err := duplicateOutput(device, &item); err != nil {
			release(output1)
			releaseOutputs(outputs)
			return nil, err
		}
		staging, err := createStaging(device, width, height)
		if err != nil {
			release(item.dup)
			release(output1)
			releaseOutputs(outputs)
			return nil, err
		}
		item.staging = staging
		item.cache = make([]byte, width*height*4)
		outputs = append(outputs, item)
	}
	if len(outputs) == 0 {
		return nil, fmt.Errorf("no dxgi outputs")
	}
	return outputs, nil
}

func duplicateOutput(device uintptr, out *dxgiOutput) error {
	var dup uintptr
	if hr := comCall(out.output1, 22, device, uintptr(unsafe.Pointer(&dup))); hr != 0 || dup == 0 {
		return fmt.Errorf("DuplicateOutput 0x%x", hr)
	}
	out.dup = dup
	return nil
}

func releaseOutputs(outputs []dxgiOutput) {
	for i := range outputs {
		if outputs[i].staging != 0 {
			release(outputs[i].staging)
		}
		if outputs[i].dup != 0 {
			release(outputs[i].dup)
		}
		if outputs[i].output1 != 0 {
			release(outputs[i].output1)
		}
	}
}

type dxgiOutputDesc struct {
	DeviceName        [32]uint16
	Desktop           rect
	AttachedToDesktop int32
	Rotation          uint32
	Monitor           uintptr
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
