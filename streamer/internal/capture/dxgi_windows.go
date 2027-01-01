//go:build windows

package capture

import (
	"fmt"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/encode"
	"darkhelpdesk/streamer/internal/flags"
	"darkhelpdesk/streamer/internal/protocol"
	"darkhelpdesk/streamer/internal/winptr"
	"github.com/go-ole/go-ole"
	"golang.org/x/sys/windows"
)

const (
	dxgiErrorNotFound     = 0x887A0002
	dxgiErrorAccessLost   = 0x887A0026
	dxgiErrorWaitTimeout  = 0x887A0027
	dxgiAdapterSoftware   = 2
	d3dDriverTypeUnknown  = 0
	d3dDriverTypeHardware = 1
)

// DXGI Desktop Duplication is attempted first. Hybrid GPU laptops enumerate every
// adapter so each attached output is duplicated on the GPU that owns it.
type dxgiCapturer struct {
	mu              sync.Mutex
	fallback        *gdiCapturer
	ready           bool
	logged          string
	devices         []dxgiDevice
	outputs         []dxgiOutput
	canvas          []byte
	snaps           [2][]byte
	snapI           int
	locked          bool
	fps             int
	lastInit        time.Time
	lastMonitors    int
	partial         bool
	zeroCopy        bool
	independent     bool
	monitorReadback map[int]bool
	scopeMonitor    string
}

type dxgiDevice struct {
	adapter uintptr
	device  uintptr
	context uintptr
	luid    uint64
	vendor  uint32
}

// SetCaptureScope limits Desktop Duplication to one monitor, or "all".
// Unused outputs release their duplication until Dual asks for them again.
func (c *dxgiCapturer) SetCaptureScope(monitorID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if monitorID == "" {
		monitorID = "all"
	}
	if c.scopeMonitor == monitorID && len(c.outputs) > 0 {
		return
	}
	c.scopeMonitor = monitorID
	c.applyCaptureScopeLocked()
}

func (c *dxgiCapturer) scopeMatchesIndexLocked(index int) bool {
	mons := c.fallback.Monitors()
	for i, mon := range mons {
		if mon.ID == c.scopeMonitor {
			return i == index
		}
	}
	return false
}

func (c *dxgiCapturer) outputIDLocked(index int) string {
	mons := c.fallback.Monitors()
	if index < 0 || index >= len(c.outputs) {
		return ""
	}
	item := c.outputs[index]
	id := monitorIDForRect(mons, item.x, item.y, item.width, item.height)
	if id == "" && index < len(mons) {
		id = mons[index].ID
	}
	return id
}

func (c *dxgiCapturer) applyCaptureScopeLocked() {
	if len(c.outputs) == 0 {
		return
	}
	wantAll := c.scopeMonitor == "" || c.scopeMonitor == "all"
	active := 0
	for i := range c.outputs {
		id := c.outputIDLocked(i)
		want := wantAll || id == c.scopeMonitor || c.scopeMatchesIndexLocked(i)
		out := &c.outputs[i]
		out.mu.Lock()
		if !want {
			if out.dup != 0 {
				release(out.dup)
				out.dup = 0
			}
			out.paused = true
			out.filled = false
		} else {
			out.paused = false
			if !out.gdi && out.dup == 0 && out.output1 != 0 && out.device != 0 {
				if err := c.recreateDuplication(out); err != nil {
					diag.Errorf("resume capture mon=%s: %v", id, err)
				}
			}
			active++
		}
		out.mu.Unlock()
	}
	mode := "dxgi-multi"
	if !wantAll {
		mode = "dxgi-single"
	}
	if c.partial && wantAll {
		mode = "dxgi-partial"
	}
	if c.logged != mode {
		c.logged = mode
		diag.Printf("capture=%s outputs=%d adapters=%d scope=%s", mode, active, len(c.devices), c.scopeMonitor)
	}
}

func (c *dxgiCapturer) SetFPS(fps int) {
	c.mu.Lock()
	c.fps = fps
	c.mu.Unlock()
}

func (c *dxgiCapturer) SetZeroCopy(enabled bool) {
	c.mu.Lock()
	c.zeroCopy = enabled
	c.mu.Unlock()
}

func (c *dxgiCapturer) SetMonitorZeroCopy(index int, enabled bool) {
	c.mu.Lock()
	if c.monitorReadback == nil {
		c.monitorReadback = map[int]bool{}
	}
	c.monitorReadback[index] = !enabled
	c.mu.Unlock()
}

func (c *dxgiCapturer) monitorZeroCopyLocked(index int) bool {
	if !c.zeroCopy || !flags.Current().ZeroCopy {
		return false
	}
	return !c.monitorReadback[index]
}

type dxgiOutput struct {
	output1       uintptr
	dup           uintptr
	staging       uintptr
	device        uintptr
	context       uintptr
	width         int
	height        int
	x             int
	y             int
	cache         []byte
	filled        bool
	gdi           bool
	fresh         bool
	lastWaitNs    int64
	adapterLUID   uint64
	adapterVendor uint32
	monitorHandle uintptr
	paused        bool
	dirtyBuf      []byte
	moveBuf       []byte
	mu            sync.Mutex
	gpuBGRA       uintptr
	ownDevice     uintptr
	ownContext    uintptr
	ownAdapter    uintptr
}

func (c *dxgiCapturer) CursorMonitorIndex() (int, bool) {
	c.mu.Lock()
	handles := make([]uintptr, len(c.outputs))
	mons := c.fallback.Monitors()
	indexes := make([]int, len(c.outputs))
	for i := range c.outputs {
		handles[i] = c.outputs[i].monitorHandle
		id := monitorIDForRect(mons, c.outputs[i].x, c.outputs[i].y, c.outputs[i].width, c.outputs[i].height)
		if id == "" && i < len(mons) {
			id = mons[i].ID
		}
		indexes[i] = monitorIndexByID(mons, id)
	}
	c.mu.Unlock()
	var pt cursorPoint
	r, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	if r == 0 {
		return 0, false
	}
	hmon := monitorFromPoint(pt.X, pt.Y)
	cursorIndex := -1
	cursorOK := false
	if outIndex, ok := MonitorIndexForHandles(handles, hmon); ok {
		if outIndex >= 0 && outIndex < len(indexes) {
			cursorIndex, cursorOK = indexes[outIndex], true
		}
	}
	if !cursorOK {
		cursorIndex, cursorOK = CursorMonitorIndexOnOutputs(mons, handles)
	}
	if flags.Current().ActiveMonitor {
		fg, fgOK := ForegroundMonitorIndexOnOutputs(mons, handles)
		if fgOK {
			if outIndex, ok := MonitorIndexForHandles(handles, monitorFromForeground()); ok && outIndex >= 0 && outIndex < len(indexes) {
				fg = indexes[outIndex]
			}
		}
		return ResolveActiveMonitor(cursorIndex, cursorOK, fg, fgOK, CursorLockedOrHiddenNow(), 0)
	}
	return cursorIndex, cursorOK
}

func monitorFromForeground() uintptr {
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return 0
	}
	hmon, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
	return hmon
}

func (c *dxgiCapturer) Path() string {
	c.mu.Lock()
	scope := c.scopeMonitor
	logged := c.logged
	c.mu.Unlock()
	if scope != "" && scope != "all" {
		return "capture=dxgi-single"
	}
	if logged != "" {
		return "capture=" + logged
	}
	return ""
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
	mons := c.fallback.Monitors()
	now := time.Now()
	needInit := c.lastInit.IsZero() || ((!c.ready || c.partial) && DXGIRetryDue(c.lastInit, now, len(mons), c.lastMonitors))
	if needInit {
		c.lastInit = now
		c.lastMonitors = len(mons)
		if err := c.initLocked(); err != nil {
			c.ready = c.dxgiOutputCount() > 0
			c.partial = true
			c.logMode("gdi-fallback", err)
		} else {
			c.ready = true
			c.partial = c.hasGDIOutputs()
			if c.scopeMonitor != "" && c.scopeMonitor != "all" {
				c.logMode("dxgi-single", nil)
			} else if c.partial {
				c.logMode("dxgi-partial", nil)
			} else {
				c.logMode("dxgi-multi", nil)
			}
		}
	}
	if c.ready {
		frame, err := c.captureDXGI(monitorID)
		if err == nil {
			return frame, nil
		}
		c.partial = true
		c.lastInit = time.Now()
	}
	return c.fallback.Capture(monitorID)
}

func (c *dxgiCapturer) CaptureMonitors(monitorID string) ([]MonitorFrame, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.locked {
		runtime.LockOSThread()
		c.locked = true
	}
	mons := c.fallback.Monitors()
	now := time.Now()
	needInit := c.lastInit.IsZero() || ((!c.ready || c.partial) && DXGIRetryDue(c.lastInit, now, len(mons), c.lastMonitors))
	if needInit {
		c.lastInit = now
		c.lastMonitors = len(mons)
		if err := c.initLocked(); err != nil {
			c.ready = c.dxgiOutputCount() > 0
			c.partial = true
			c.logMode("gdi-fallback", err)
		} else {
			c.ready = true
			c.partial = c.hasGDIOutputs()
			if c.scopeMonitor != "" && c.scopeMonitor != "all" {
				c.logMode("dxgi-single", nil)
			} else if c.partial {
				c.logMode("dxgi-partial", nil)
			} else {
				c.logMode("dxgi-multi", nil)
			}
		}
	}
	if c.ready {
		frames, err := c.captureDXGIMonitors(monitorID)
		if err == nil {
			return frames, nil
		}
		c.partial = true
		c.lastInit = time.Now()
	}
	return c.fallback.CaptureMonitors(monitorID)
}

func (c *dxgiCapturer) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.releaseIndependentDevicesLocked()
	c.releaseDXGI()
	c.fallback.Close()
}

func (c *dxgiCapturer) dxgiOutputCount() int {
	n := 0
	for _, out := range c.outputs {
		if !out.gdi && out.dup != 0 {
			n++
		}
	}
	return n
}

func (c *dxgiCapturer) hasGDIOutputs() bool {
	for _, out := range c.outputs {
		if out.gdi {
			return true
		}
	}
	return false
}

func (c *dxgiCapturer) logMode(mode string, err error) {
	if c.logged == mode {
		return
	}
	c.logged = mode
	switch mode {
	case "dxgi-single":
		diag.Printf("capture=dxgi-single outputs=1 adapters=%d scope=%s", len(c.devices), c.scopeMonitor)
	case "dxgi-multi":
		diag.Printf("capture=dxgi-multi outputs=%d adapters=%d", len(c.outputs), len(c.devices))
	case "dxgi-partial":
		diag.Printf("capture=dxgi-partial dxgi=%d gdi=%d adapters=%d", c.dxgiOutputCount(), len(c.outputs)-c.dxgiOutputCount(), len(c.devices))
	default:
		diag.Printf("capture=gdi-fallback reason=%v", err)
	}
}

func (c *dxgiCapturer) initLocked() error {
	if err := ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED); err != nil {
		if oleErr, ok := err.(*ole.OleError); !ok || oleErr.Code() != 0x80010106 {
			// GDI remains available even if COM init reports a different mode.
		}
	}
	c.releaseDXGI()
	outputs, devices, err := duplicateOutputsOnAllAdapters()
	if err != nil {
		c.releaseDXGI()
		return err
	}
	c.outputs = outputs
	c.devices = devices
	c.applyCaptureScopeLocked()
	if c.dxgiOutputCount() == 0 && (c.scopeMonitor == "" || c.scopeMonitor == "all") {
		c.releaseDXGI()
		return fmt.Errorf("dxgi duplicated 0 of %d monitors", len(c.fallback.Monitors()))
	}
	return nil
}

func (c *dxgiCapturer) captureDXGI(monitorID string) (Frame, error) {
	if len(c.outputs) == 0 {
		return Frame{}, fmt.Errorf("dxgi not ready")
	}
	mons := c.fallback.Monitors()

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
		if !c.outputs[i].gdi && !c.outputs[i].filled {
			firstFrame = true
			break
		}
	}
	timeout := uintptr(AcquireTimeoutMS(c.fps, firstFrame))

	frames := make([]OutputFrame, 0, len(c.outputs))
	matched := false
	for i := range c.outputs {
		out := &c.outputs[i]
		if out.gdi {
			id := monitorIDForRect(mons, out.x, out.y, out.width, out.height)
			frame, err := c.fallback.Capture(id)
			if err != nil {
				return Frame{}, err
			}
			item := OutputFrame{X: out.x, Y: out.y, Width: frame.Width, Height: frame.Height, BGRA: frame.BGRA}
			if wantAll {
				frames = append(frames, item)
				continue
			}
			if selected != nil && out.x == selected.X && out.y == selected.Y {
				return Frame{Width: frame.Width, Height: frame.Height, BGRA: c.takeSnap(frame.BGRA), X: out.x, Y: out.y, Dirty: true, AdapterLUID: out.adapterLUID, AdapterVendor: out.adapterVendor}, nil
			}
			continue
		}
		if err := c.refreshOutput(out, timeout); err != nil {
			id := monitorIDForRect(mons, out.x, out.y, out.width, out.height)
			frame, gdiErr := c.fallback.Capture(id)
			if gdiErr != nil {
				return Frame{}, err
			}
			out.gdi = true
			c.partial = true
			item := OutputFrame{X: out.x, Y: out.y, Width: frame.Width, Height: frame.Height, BGRA: frame.BGRA}
			if wantAll {
				frames = append(frames, item)
				continue
			}
			if selected != nil && out.x == selected.X && out.y == selected.Y {
				return Frame{Width: frame.Width, Height: frame.Height, BGRA: c.takeSnap(frame.BGRA), X: out.x, Y: out.y, Dirty: true, AdapterLUID: out.adapterLUID, AdapterVendor: out.adapterVendor}, nil
			}
			continue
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
			return Frame{Width: out.width, Height: out.height, BGRA: c.takeSnap(out.cache), X: out.x, Y: out.y, Dirty: out.fresh, AdapterLUID: out.adapterLUID, AdapterVendor: out.adapterVendor}, nil
		}
	}
	if !wantAll && !matched {
		if selected != nil {
			return c.fallback.Capture(monitorID)
		}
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
	dirty := false
	for i := range c.outputs {
		if c.outputs[i].fresh {
			dirty = true
			break
		}
	}
	var luid uint64
	var vendor uint32
	if len(c.outputs) > 0 {
		luid = c.outputs[0].adapterLUID
		vendor = c.outputs[0].adapterVendor
	}
	return Frame{Width: width, Height: height, BGRA: c.takeSnap(c.canvas), X: minX, Y: minY, Dirty: dirty, AdapterLUID: luid, AdapterVendor: vendor}, nil
}

func (c *dxgiCapturer) captureDXGIMonitors(monitorID string) ([]MonitorFrame, error) {
	if len(c.outputs) == 0 {
		return nil, fmt.Errorf("dxgi not ready")
	}
	mons := c.fallback.Monitors()
	wantAll := monitorID == "" || monitorID == "all"
	firstFrame := false
	for i := range c.outputs {
		if !c.outputs[i].gdi && !c.outputs[i].filled {
			firstFrame = true
			break
		}
	}
	timeout := uintptr(AcquireTimeoutMS(c.fps, firstFrame))
	out := make([]MonitorFrame, 0, len(c.outputs))
	for i := range c.outputs {
		item := &c.outputs[i]
		id := monitorIDForRect(mons, item.x, item.y, item.width, item.height)
		if id == "" && i < len(mons) {
			id = mons[i].ID
		}
		index := monitorIndexByID(mons, id)
		if !wantAll && id != monitorID && !(i < len(mons) && mons[i].ID == monitorID) {
			continue
		}
		if item.paused {
			continue
		}
		if item.gdi {
			frame, err := c.fallback.Capture(id)
			if err != nil {
				return nil, err
			}
			out = append(out, MonitorFrame{ID: id, Index: index, Frame: Frame{Width: frame.Width, Height: frame.Height, BGRA: c.takeSnap(frame.BGRA), X: item.x, Y: item.y, Dirty: true, AdapterLUID: item.adapterLUID, AdapterVendor: item.adapterVendor}})
			continue
		}
		if err := c.refreshOutput(item, timeout); err != nil {
			frame, gdiErr := c.fallback.Capture(id)
			if gdiErr != nil {
				return nil, err
			}
			item.gdi = true
			c.partial = true
			out = append(out, MonitorFrame{ID: id, Index: index, Frame: Frame{Width: frame.Width, Height: frame.Height, BGRA: c.takeSnap(frame.BGRA), X: item.x, Y: item.y, Dirty: true, AdapterLUID: item.adapterLUID, AdapterVendor: item.adapterVendor}})
			continue
		}
		if !item.filled || len(item.cache) < item.width*item.height*4 {
			return nil, fmt.Errorf("dxgi output cache empty")
		}
		frame := Frame{Width: item.width, Height: item.height, BGRA: c.takeSnap(item.cache), X: item.x, Y: item.y, Dirty: item.fresh, AdapterLUID: item.adapterLUID, AdapterVendor: item.adapterVendor, WaitNs: item.lastWaitNs}
		if item.gpuBGRA != 0 && c.monitorZeroCopyLocked(index) {
			frame.GPU = GPUSurface{Texture: item.gpuBGRA, Device: item.device, Context: item.context, Width: item.width, Height: item.height}
		}
		out = append(out, MonitorFrame{
			ID:    id,
			Index: index,
			Frame: frame,
		})
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("dxgi monitor %s not duplicated", monitorID)
	}
	return out, nil
}

func monitorIDForRect(mons []protocol.Monitor, x, y, w, h int) string {
	for _, mon := range mons {
		if mon.X == x && mon.Y == y && mon.Width == w && mon.Height == h {
			return mon.ID
		}
	}
	for _, mon := range mons {
		if mon.X == x && mon.Y == y {
			return mon.ID
		}
	}
	return ""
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
	waitStarted := time.Now()
	hr := comCall(out.dup, 8, timeout, uintptr(unsafe.Pointer(&info)), uintptr(unsafe.Pointer(&resource)))
	out.lastWaitNs = time.Since(waitStarted).Nanoseconds()
	code := uint32(hr)
	if code == dxgiErrorWaitTimeout {
		out.fresh = false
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
			out.fresh = false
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

	first := !out.filled
	changed := first || c.outputDesktopChanged(out, info)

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
		staging, err := createStaging(out.device, width, height)
		if err != nil {
			return err
		}
		out.staging = staging
		out.width, out.height = width, height
		out.cache = make([]byte, width*height*4)
	}
	comCall(out.context, 47, out.staging, tex) // CopyResource

	var mapped mappedSubresource
	hr = comCall(out.context, 14, out.staging, 0, 1, 0, uintptr(unsafe.Pointer(&mapped))) // Map READ
	if hr != 0 || mapped.PData == 0 {
		return fmt.Errorf("Map failed 0x%x", hr)
	}
	defer comCall(out.context, 15, out.staging, 0)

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
	out.fresh = changed
	monitorIndex := 0
	for i := range c.outputs {
		if &c.outputs[i] == out {
			monitorIndex = i
			break
		}
	}
	if c.monitorZeroCopyLocked(monitorIndex) {
		if out.gpuBGRA == 0 || out.width != width || out.height != height {
			if out.gpuBGRA != 0 {
				release(out.gpuBGRA)
				out.gpuBGRA = 0
			}
			if gpu, gpuErr := createDefaultBGRA(out.device, width, height); gpuErr == nil {
				out.gpuBGRA = gpu
			}
		}
		if out.gpuBGRA != 0 {
			comCall(out.context, 47, out.gpuBGRA, tex)
		}
	}
	return nil
}

func (c *dxgiCapturer) outputDesktopChanged(out *dxgiOutput, info dxgiOutduplFrameInfo) bool {
	dirtyN, moveN, failed := c.readDirtyMoveCounts(out, info)
	return DXGIFrameChanged(DXGIFrameInfo{
		LastPresentTime:   info.LastPresentTime,
		AccumulatedFrames: info.AccumulatedFrames,
		DirtyRectCount:    dirtyN,
		MoveRectCount:     moveN,
		MetadataFailed:    failed,
	})
}

func (c *dxgiCapturer) readDirtyMoveCounts(out *dxgiOutput, info dxgiOutduplFrameInfo) (dirtyN, moveN int, failed bool) {
	if out.dup == 0 {
		return 0, 0, true
	}
	need := int(info.TotalMetadataBufferSize)
	if need <= 0 {
		return 0, 0, false
	}
	if cap(out.dirtyBuf) < need {
		out.dirtyBuf = make([]byte, need)
	}
	out.dirtyBuf = out.dirtyBuf[:need]
	var required uint32
	hr := comCall(out.dup, 9, uintptr(need), uintptr(unsafe.Pointer(&out.dirtyBuf[0])), uintptr(unsafe.Pointer(&required))) // GetFrameDirtyRects
	if uint32(hr) == 0x887A0003 && required > 0 {                                                                           // DXGI_ERROR_MORE_DATA
		need = int(required)
		out.dirtyBuf = make([]byte, need)
		hr = comCall(out.dup, 9, uintptr(need), uintptr(unsafe.Pointer(&out.dirtyBuf[0])), uintptr(unsafe.Pointer(&required)))
	}
	if hr != 0 {
		failed = true
	} else if required > 0 {
		dirtyN = int(required) / 16 // sizeof(RECT)
	}
	if cap(out.moveBuf) < need {
		out.moveBuf = make([]byte, need)
	}
	out.moveBuf = out.moveBuf[:need]
	required = 0
	hr = comCall(out.dup, 10, uintptr(len(out.moveBuf)), uintptr(unsafe.Pointer(&out.moveBuf[0])), uintptr(unsafe.Pointer(&required))) // GetFrameMoveRects
	if uint32(hr) == 0x887A0003 && required > 0 {
		out.moveBuf = make([]byte, required)
		hr = comCall(out.dup, 10, uintptr(len(out.moveBuf)), uintptr(unsafe.Pointer(&out.moveBuf[0])), uintptr(unsafe.Pointer(&required)))
	}
	if hr != 0 {
		failed = true
	} else if required > 0 {
		moveN = int(required) / 24 // sizeof(DXGI_OUTDUPL_MOVE_RECT)
	}
	return dirtyN, moveN, failed
}

func (c *dxgiCapturer) recreateDuplication(out *dxgiOutput) error {
	if out.dup != 0 {
		release(out.dup)
		out.dup = 0
	}
	if out.output1 == 0 || out.device == 0 {
		return fmt.Errorf("dxgi output unavailable")
	}
	var dup uintptr
	if hr := comCall(out.output1, 22, out.device, uintptr(unsafe.Pointer(&dup))); hr != 0 || dup == 0 {
		return fmt.Errorf("DuplicateOutput 0x%x", hr)
	}
	out.dup = dup
	return nil
}

func (c *dxgiCapturer) releaseDXGI() {
	c.releaseIndependentDevicesLocked()
	releaseOutputs(c.outputs)
	c.outputs = nil
	for i := range c.devices {
		if c.devices[i].context != 0 {
			release(c.devices[i].context)
		}
		if c.devices[i].device != 0 {
			release(c.devices[i].device)
		}
		if c.devices[i].adapter != 0 {
			release(c.devices[i].adapter)
		}
	}
	c.devices = nil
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
	iidDXGIDevice   = guid(0x54ec77fa, 0x1377, 0x44e6, 0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c)
	iidDXGIOutput1  = guid(0x00cddea8, 0x939b, 0x4b83, 0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc)
	iidDXGIOutput6  = guid(0x068346e8, 0xaaec, 0x4b84, 0xad, 0xd7, 0x13, 0x7f, 0x51, 0x3f, 0x77, 0xa1)
	iidDXGIFactory1 = guid(0x770aae78, 0xf26f, 0x4dba, 0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87)
	iidTexture2D    = guid(0x6f15aaf2, 0xd208, 0x4e89, 0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c)
)

func guid(d1 uint32, d2, d3 uint16, b ...byte) windows.GUID {
	var g windows.GUID
	g.Data1, g.Data2, g.Data3 = d1, d2, d3
	copy(g.Data4[:], b)
	return g
}

func createD3DDeviceOnAdapter(adapter uintptr) (uintptr, uintptr, error) {
	d3d := windows.NewLazySystemDLL("d3d11.dll")
	create := d3d.NewProc("D3D11CreateDevice")
	if err := create.Find(); err != nil {
		return 0, 0, err
	}
	driver := uintptr(d3dDriverTypeHardware)
	if adapter != 0 {
		driver = d3dDriverTypeUnknown
	}
	var device, context uintptr
	var level uint32
	createOn := func(flags uintptr) uintptr {
		device, context = 0, 0
		hr, _, _ := create.Call(
			adapter,
			driver,
			0,
			flags,
			0,
			0,
			7,
			uintptr(unsafe.Pointer(&device)),
			uintptr(unsafe.Pointer(&level)),
			uintptr(unsafe.Pointer(&context)),
		)
		return hr
	}
	// NVENC zero-copy binds this device to the MFT. The video processor and
	// async NeedInput path need D3D11_CREATE_DEVICE_VIDEO_SUPPORT.
	hr := createOn(0x20 | 0x800)
	if hr != 0 || device == 0 {
		hr = createOn(0x20)
	}
	if hr != 0 || device == 0 {
		return 0, 0, fmt.Errorf("D3D11CreateDevice 0x%x", hr)
	}
	return device, context, nil
}

func createDXGIFactory1() (uintptr, error) {
	dxgi := windows.NewLazySystemDLL("dxgi.dll")
	create := dxgi.NewProc("CreateDXGIFactory1")
	if err := create.Find(); err != nil {
		return 0, err
	}
	var factory uintptr
	hr, _, _ := create.Call(uintptr(unsafe.Pointer(&iidDXGIFactory1)), uintptr(unsafe.Pointer(&factory)))
	if hr != 0 || factory == 0 {
		return 0, fmt.Errorf("CreateDXGIFactory1 0x%x", hr)
	}
	return factory, nil
}

type dxgiAdapterDesc1 struct {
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
	Flags                 uint32
}

type dxgiAdapterRef struct {
	adapter uintptr
	desc    dxgiAdapterDesc1
	luid    uint64
	index   int
	name    string
}

func enumerateCaptureAdapters() (uintptr, []dxgiAdapterRef, error) {
	factory, err := createDXGIFactory1()
	if err != nil {
		return 0, nil, err
	}
	var adapters []dxgiAdapterRef
	for index := 0; ; index++ {
		var adapter uintptr
		hr := comCall(factory, 12, uintptr(index), uintptr(unsafe.Pointer(&adapter))) // EnumAdapters1
		if uint32(hr) == dxgiErrorNotFound || adapter == 0 {
			break
		}
		if hr != 0 {
			if adapter != 0 {
				release(adapter)
			}
			break
		}
		var desc dxgiAdapterDesc1
		comCall(adapter, 10, uintptr(unsafe.Pointer(&desc))) // GetDesc1
		name := windows.UTF16ToString(desc.Description[:])
		if encode.SkipCaptureAdapter(name, desc.Flags&dxgiAdapterSoftware != 0) {
			release(adapter)
			continue
		}
		adapters = append(adapters, dxgiAdapterRef{adapter: adapter, desc: desc, luid: AdapterLUID(desc.AdapterLuidLow, desc.AdapterLuidHigh), index: index, name: name})
	}
	return factory, adapters, nil
}

func releaseAdapterRefs(factory uintptr, adapters []dxgiAdapterRef) {
	for _, item := range adapters {
		release(item.adapter)
	}
	release(factory)
}

type dxgiOutputDesc1 struct {
	DeviceName            [32]uint16
	Desktop               rect
	AttachedToDesktop     int32
	Rotation              uint32
	Monitor               uintptr
	BitsPerColor          uint32
	ColorSpace            uint32
	RedPrimary            [2]float32
	GreenPrimary          [2]float32
	BluePrimary           [2]float32
	WhitePoint            [2]float32
	MinLuminance          float32
	MaxLuminance          float32
	MaxFullFrameLuminance float32
}

func readOutputDesc(output uintptr) dxgiOutputDesc {
	if output6, err := queryInterface(output, &iidDXGIOutput6); err == nil && output6 != 0 {
		var desc1 dxgiOutputDesc1
		hr := comCall(output6, 27, uintptr(unsafe.Pointer(&desc1))) // IDXGIOutput6::GetDesc1
		release(output6)
		if hr == 0 {
			return dxgiOutputDesc{
				DeviceName:        desc1.DeviceName,
				Desktop:           desc1.Desktop,
				AttachedToDesktop: desc1.AttachedToDesktop,
				Rotation:          desc1.Rotation,
				Monitor:           desc1.Monitor,
			}
		}
	}
	var desc dxgiOutputDesc
	comCall(output, 7, uintptr(unsafe.Pointer(&desc)))
	return desc
}

func enumerateDXGIOutputCandidates() []DXGIOutputCandidate {
	factory, adapters, err := enumerateCaptureAdapters()
	if err != nil {
		return nil
	}
	defer releaseAdapterRefs(factory, adapters)
	var cands []DXGIOutputCandidate
	for _, item := range adapters {
		for index := 0; ; index++ {
			var output uintptr
			hr := comCall(item.adapter, 7, uintptr(index), uintptr(unsafe.Pointer(&output)))
			if uint32(hr) == dxgiErrorNotFound || output == 0 {
				break
			}
			if hr != 0 {
				release(output)
				break
			}
			desc := readOutputDesc(output)
			release(output)
			cands = append(cands, DXGIOutputCandidate{
				AdapterLUID:   item.luid,
				AdapterName:   item.name,
				Vendor:        item.desc.VendorID,
				DeviceName:    windows.UTF16ToString(desc.DeviceName[:]),
				MonitorHandle: uint64(desc.Monitor),
				Desktop: DesktopRect{
					Left:   int(desc.Desktop.Left),
					Top:    int(desc.Desktop.Top),
					Right:  int(desc.Desktop.Right),
					Bottom: int(desc.Desktop.Bottom),
				},
				Attached: desc.AttachedToDesktop != 0,
			})
		}
	}
	return cands
}

func adapterByLUID(adapters []dxgiAdapterRef, luid uint64) (dxgiAdapterRef, bool) {
	for _, item := range adapters {
		if item.luid == luid {
			return item, true
		}
	}
	return dxgiAdapterRef{}, false
}

func outputMatchesChoice(desc dxgiOutputDesc, choice MonitorCaptureChoice) bool {
	if choice.MonitorHandle != 0 && uint64(desc.Monitor) == choice.MonitorHandle {
		return true
	}
	name := windows.UTF16ToString(desc.DeviceName[:])
	if choice.GDIName != "" && name == choice.GDIName {
		return true
	}
	return int(desc.Desktop.Left) == choice.Desktop.Left &&
		int(desc.Desktop.Top) == choice.Desktop.Top &&
		int(desc.Desktop.Right) == choice.Desktop.Right &&
		int(desc.Desktop.Bottom) == choice.Desktop.Bottom
}

func findOutputOnAdapter(adapter uintptr, choice MonitorCaptureChoice) (uintptr, dxgiOutputDesc, bool) {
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
		desc := readOutputDesc(output)
		if desc.AttachedToDesktop != 0 && outputMatchesChoice(desc, choice) {
			return output, desc, true
		}
		release(output)
	}
	return 0, dxgiOutputDesc{}, false
}

func duplicateOutputsOnAllAdapters() ([]dxgiOutput, []dxgiDevice, error) {
	factory, adapters, err := enumerateCaptureAdapters()
	if err != nil {
		return duplicateOutputsDefaultAdapter()
	}
	defer releaseAdapterRefs(factory, adapters)

	cands := make([]DXGIOutputCandidate, 0)
	for _, item := range adapters {
		for index := 0; ; index++ {
			var output uintptr
			hr := comCall(item.adapter, 7, uintptr(index), uintptr(unsafe.Pointer(&output)))
			if uint32(hr) == dxgiErrorNotFound || output == 0 {
				break
			}
			if hr != 0 {
				release(output)
				break
			}
			desc := readOutputDesc(output)
			release(output)
			cands = append(cands, DXGIOutputCandidate{
				AdapterLUID:   item.luid,
				AdapterName:   item.name,
				Vendor:        item.desc.VendorID,
				DeviceName:    windows.UTF16ToString(desc.DeviceName[:]),
				MonitorHandle: uint64(desc.Monitor),
				Desktop: DesktopRect{
					Left:   int(desc.Desktop.Left),
					Top:    int(desc.Desktop.Top),
					Right:  int(desc.Desktop.Right),
					Bottom: int(desc.Desktop.Bottom),
				},
				Attached: desc.AttachedToDesktop != 0,
			})
		}
	}
	choices := AssignMonitorAdapters(cands, outputOwners())
	devicesByLUID := map[uint64]dxgiDevice{}
	var devices []dxgiDevice
	var outputs []dxgiOutput
	for _, choice := range choices {
		encoder := PlannedCaptureEncoder(choice.CaptureVendor)
		diag.Printf("%s", FormatMonitorAdapterDiag(choice, encoder, choice.Reason))
		item, out, ok := duplicateChoice(adapters, devicesByLUID, choice)
		if !ok {
			diag.Printf("dxgi owner capture failed gdi=%s captureLUID=%#x; trying listed adapter %#x", choice.GDIName, choice.CaptureLUID, choice.EnumeratedLUID)
			if choice.EnumeratedLUID != 0 && choice.EnumeratedLUID != choice.CaptureLUID {
				fallback := choice
				fallback.CaptureLUID = choice.EnumeratedLUID
				fallback.CaptureVendor = choice.DXGIVendor
				item, out, ok = duplicateChoice(adapters, devicesByLUID, fallback)
			}
		}
		if !ok {
			outputs = append(outputs, dxgiOutput{
				width:         choice.Desktop.Right - choice.Desktop.Left,
				height:        choice.Desktop.Bottom - choice.Desktop.Top,
				x:             choice.Desktop.Left,
				y:             choice.Desktop.Top,
				adapterLUID:   choice.CaptureLUID,
				adapterVendor: choice.CaptureVendor,
				monitorHandle: uintptr(choice.MonitorHandle),
				gdi:           true,
			})
			continue
		}
		already := false
		for _, existing := range devices {
			if existing.luid == item.luid && existing.device == item.device {
				already = true
				break
			}
		}
		if !already {
			stored := item
			stored.adapter = 0
			devices = append(devices, stored)
		}
		outputs = append(outputs, out)
	}
	if len(outputs) == 0 {
		releaseDevices(devices)
		return duplicateOutputsDefaultAdapter()
	}
	return outputs, devices, nil
}

func ensureAdapterDevice(adapters []dxgiAdapterRef, devicesByLUID map[uint64]dxgiDevice, luid uint64) (dxgiDevice, dxgiAdapterRef, error) {
	if dev, ok := devicesByLUID[luid]; ok && dev.device != 0 {
		item, found := adapterByLUID(adapters, luid)
		if !found {
			return dxgiDevice{}, dxgiAdapterRef{}, fmt.Errorf("adapter LUID %#x missing", luid)
		}
		return dev, item, nil
	}
	item, found := adapterByLUID(adapters, luid)
	if !found {
		return dxgiDevice{}, dxgiAdapterRef{}, fmt.Errorf("adapter LUID %#x not enumerated", luid)
	}
	var last error
	for attempt := 0; attempt < encode.DuplicateRetryLimit(); attempt++ {
		if attempt > 0 {
			time.Sleep(encode.DuplicateBackoff(attempt - 1))
		}
		device, context, err := createD3DDeviceOnAdapter(item.adapter)
		if err != nil {
			last = err
			continue
		}
		dev := dxgiDevice{device: device, context: context, luid: item.luid, vendor: item.desc.VendorID}
		devicesByLUID[luid] = dev
		return dev, item, nil
	}
	if last == nil {
		last = fmt.Errorf("D3D11CreateDevice failed")
	}
	return dxgiDevice{}, item, last
}

func duplicateChoice(adapters []dxgiAdapterRef, devicesByLUID map[uint64]dxgiDevice, choice MonitorCaptureChoice) (dxgiDevice, dxgiOutput, bool) {
	dev, item, err := ensureAdapterDevice(adapters, devicesByLUID, choice.CaptureLUID)
	if err != nil {
		diag.Printf("dxgi device on capture LUID %#x failed: %v", choice.CaptureLUID, err)
		return dxgiDevice{}, dxgiOutput{}, false
	}
	output, desc, found := findOutputOnAdapter(item.adapter, choice)
	if !found {
		diag.Printf("dxgi output not listed on capture adapter gdi=%s luid=%#x handle=%#x desktop=%d,%d", choice.GDIName, choice.CaptureLUID, choice.MonitorHandle, choice.Desktop.Left, choice.Desktop.Top)
		return dxgiDevice{}, dxgiOutput{}, false
	}
	width := int(desc.Desktop.Right - desc.Desktop.Left)
	height := int(desc.Desktop.Bottom - desc.Desktop.Top)
	dupOut := dxgiOutput{
		device:        dev.device,
		context:       dev.context,
		width:         width,
		height:        height,
		x:             int(desc.Desktop.Left),
		y:             int(desc.Desktop.Top),
		adapterLUID:   dev.luid,
		adapterVendor: dev.vendor,
		monitorHandle: desc.Monitor,
	}
	if desc.Rotation > 1 || width <= 0 || height <= 0 {
		release(output)
		dupOut.gdi = true
		return dev, dupOut, true
	}
	output1, qiErr := queryInterface(output, &iidDXGIOutput1)
	release(output)
	if qiErr != nil {
		dupOut.gdi = true
		return dev, dupOut, true
	}
	dupOut.output1 = output1
	if err := duplicateOutput(dev.device, &dupOut); err != nil {
		release(output1)
		dupOut.output1 = 0
		diag.Printf("dxgi DuplicateOutput on owner adapter failed gdi=%s luid=%#x: %v", choice.GDIName, dev.luid, err)
		return dxgiDevice{}, dxgiOutput{}, false
	}
	staging, err := createStaging(dev.device, width, height)
	if err != nil {
		release(dupOut.dup)
		release(output1)
		dupOut.dup = 0
		dupOut.output1 = 0
		dupOut.gdi = true
		return dev, dupOut, true
	}
	dupOut.staging = staging
	dupOut.cache = make([]byte, width*height*4)
	return dev, dupOut, true
}

func duplicateOutputsDefaultAdapter() ([]dxgiOutput, []dxgiDevice, error) {
	device, context, err := createD3DDeviceOnAdapter(0)
	if err != nil {
		return nil, nil, err
	}
	owned := dxgiDevice{device: device, context: context}
	outputs, err := duplicateAdapterOutputs(owned, map[[2]int]bool{}, false)
	if err != nil || len(outputs) == 0 {
		release(context)
		release(device)
		if err != nil {
			return nil, nil, err
		}
		return nil, nil, fmt.Errorf("no dxgi outputs")
	}
	return outputs, []dxgiDevice{owned}, nil
}

func duplicateAdapterWithRetry(adapter uintptr, desc dxgiAdapterDesc1, luid uint64, seen map[[2]int]bool, requireOwner bool) (dxgiDevice, []dxgiOutput, error) {
	var last error
	var owned dxgiDevice
	for attempt := 0; attempt < encode.DuplicateRetryLimit(); attempt++ {
		if attempt > 0 {
			time.Sleep(encode.DuplicateBackoff(attempt - 1))
			if owned.context != 0 {
				release(owned.context)
			}
			if owned.device != 0 {
				release(owned.device)
			}
			owned = dxgiDevice{}
		}
		device, context, err := createD3DDeviceOnAdapter(adapter)
		if err != nil {
			last = err
			owned = dxgiDevice{}
			continue
		}
		owned = dxgiDevice{adapter: adapter, device: device, context: context, luid: luid, vendor: desc.VendorID}
		attemptSeen := cloneSeen(seen)
		outputs, dupErr := duplicateAdapterOutputs(owned, attemptSeen, requireOwner)
		if dupErr == nil && len(outputs) > 0 {
			for key := range attemptSeen {
				seen[key] = true
			}
			return owned, outputs, nil
		}
		last = dupErr
	}
	fallback := gdiOutputsFromAdapter(adapter, owned, seen, requireOwner)
	if len(fallback) > 0 {
		if owned.device == 0 {
			device, context, err := createD3DDeviceOnAdapter(adapter)
			if err == nil {
				owned = dxgiDevice{adapter: adapter, device: device, context: context, luid: luid, vendor: desc.VendorID}
				for i := range fallback {
					fallback[i].device = device
					fallback[i].context = context
				}
			}
		}
		return owned, fallback, last
	}
	return owned, nil, last
}

func cloneSeen(seen map[[2]int]bool) map[[2]int]bool {
	out := make(map[[2]int]bool, len(seen))
	for key, value := range seen {
		out[key] = value
	}
	return out
}

func outputOwnedByOtherAdapter(deviceName string, luid uint64) bool {
	if deviceName == "" || luid == 0 {
		return false
	}
	owner, ok := outputOwnerLUIDs()[deviceName]
	return ok && owner != 0 && owner != luid
}

func gdiOutputsFromAdapter(adapter uintptr, dev dxgiDevice, seen map[[2]int]bool, requireOwner bool) []dxgiOutput {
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
		release(output)
		if desc.AttachedToDesktop == 0 {
			continue
		}
		key := [2]int{int(desc.Desktop.Left), int(desc.Desktop.Top)}
		if seen[key] {
			continue
		}
		if requireOwner && outputOwnedByOtherAdapter(windows.UTF16ToString(desc.DeviceName[:]), dev.luid) {
			continue
		}
		width := int(desc.Desktop.Right - desc.Desktop.Left)
		height := int(desc.Desktop.Bottom - desc.Desktop.Top)
		if width <= 0 || height <= 0 {
			continue
		}
		outputs = append(outputs, dxgiOutput{
			device:        dev.device,
			context:       dev.context,
			width:         width,
			height:        height,
			x:             int(desc.Desktop.Left),
			y:             int(desc.Desktop.Top),
			adapterLUID:   dev.luid,
			adapterVendor: dev.vendor,
			monitorHandle: desc.Monitor,
			gdi:           true,
		})
		seen[key] = true
	}
	return outputs
}

func (c *dxgiCapturer) RefreshDuplication() {
	c.mu.Lock()
	c.lastInit = time.Time{}
	c.partial = true
	c.mu.Unlock()
}

func duplicateAdapterOutputs(dev dxgiDevice, seen map[[2]int]bool, requireOwner bool) ([]dxgiOutput, error) {
	adapter := dev.adapter
	ownedAdapter := false
	if adapter == 0 {
		dxgiDev, err := queryInterface(dev.device, &iidDXGIDevice)
		if err != nil {
			return nil, err
		}
		defer release(dxgiDev)
		if hr := comCall(dxgiDev, 7, uintptr(unsafe.Pointer(&adapter))); encode.QueryInterfaceFailed(hr, adapter) {
			return nil, fmt.Errorf("GetAdapter 0x%x", hr)
		}
		ownedAdapter = true
	}
	if ownedAdapter {
		defer release(adapter)
	}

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
		key := [2]int{int(desc.Desktop.Left), int(desc.Desktop.Top)}
		if seen[key] {
			release(output)
			continue
		}
		if requireOwner && outputOwnedByOtherAdapter(windows.UTF16ToString(desc.DeviceName[:]), dev.luid) {
			release(output)
			continue
		}
		width := int(desc.Desktop.Right - desc.Desktop.Left)
		height := int(desc.Desktop.Bottom - desc.Desktop.Top)
		item := dxgiOutput{
			device:        dev.device,
			context:       dev.context,
			width:         width,
			height:        height,
			x:             int(desc.Desktop.Left),
			y:             int(desc.Desktop.Top),
			adapterLUID:   dev.luid,
			adapterVendor: dev.vendor,
			monitorHandle: desc.Monitor,
		}
		if desc.Rotation > 1 || width <= 0 || height <= 0 {
			release(output)
			item.gdi = true
			outputs = append(outputs, item)
			seen[key] = true
			continue
		}
		output1, err := queryInterface(output, &iidDXGIOutput1)
		release(output)
		if err != nil {
			item.gdi = true
			outputs = append(outputs, item)
			seen[key] = true
			continue
		}
		item.output1 = output1
		if err := duplicateOutput(dev.device, &item); err != nil {
			release(output1)
			item.output1 = 0
			item.gdi = true
			outputs = append(outputs, item)
			seen[key] = true
			diag.Printf("dxgi DuplicateOutput fallback monitor=%d,%d: %v", item.x, item.y, err)
			continue
		}
		staging, err := createStaging(dev.device, width, height)
		if err != nil {
			release(item.dup)
			release(output1)
			item.dup = 0
			item.output1 = 0
			item.gdi = true
			outputs = append(outputs, item)
			seen[key] = true
			continue
		}
		item.staging = staging
		item.cache = make([]byte, width*height*4)
		outputs = append(outputs, item)
		seen[key] = true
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
		if outputs[i].gpuBGRA != 0 {
			release(outputs[i].gpuBGRA)
			outputs[i].gpuBGRA = 0
		}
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

func releaseDevices(devices []dxgiDevice) {
	for i := range devices {
		if devices[i].context != 0 {
			release(devices[i].context)
		}
		if devices[i].device != 0 {
			release(devices[i].device)
		}
		if devices[i].adapter != 0 {
			release(devices[i].adapter)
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
	if hr := comCall(unk, 0, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&out))); encode.QueryInterfaceFailed(hr, out) {
		return 0, fmt.Errorf("QueryInterface 0x%x", hr)
	}
	return out, nil
}

func release(unk uintptr) {
	if unk != 0 {
		comCall(unk, 2)
	}
}

// AdapterLUID packs a Windows LUID into a uint64.
func AdapterLUID(low uint32, high int32) uint64 {
	return uint64(low) | uint64(uint32(high))<<32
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
