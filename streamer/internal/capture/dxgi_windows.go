//go:build windows

package capture

import (
	"fmt"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/gpusync"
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
	mu           sync.Mutex
	fallback     *gdiCapturer
	ready        bool
	logged       string
	devices      []dxgiDevice
	outputs      []dxgiOutput
	canvas       []byte
	snaps        [2][]byte
	snapI        int
	locked       bool
	fps          int
	lastInit     time.Time
	lastMonitors int
	partial      bool
	idle         bool
	selected     string
	mapped       bool
	layout       []OutputRect
	needKey      bool
}

type dxgiDevice struct {
	adapter uintptr
	device  uintptr
	context uintptr
	luid    uint64
}

func (c *dxgiCapturer) SetFPS(fps int) {
	c.mu.Lock()
	c.fps = fps
	c.mu.Unlock()
}

func (c *dxgiCapturer) SetIdle(idle bool) {
	c.mu.Lock()
	c.idle = idle
	c.mu.Unlock()
}

func (c *dxgiCapturer) Path() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.logged != "" {
		return c.logged
	}
	return "dxgi"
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
	adapterLUID   uint64
	adapterVendor uint32
	gpuTex        [3]uintptr
	gpuFront      int
	gpuW          int
	gpuH          int
	recovery      CaptureRecovery
	timeouts      int
	lastHash      uint64
	recovered     bool
	rotation      int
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
	c.maybeReenumerateLocked()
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
			if c.partial {
				c.logMode("dxgi-partial", nil)
			} else {
				c.logMode("dxgi-multi", nil)
			}
		}
	}
	if c.ready {
		c.syncSelectionLocked(monitorID)
		frame, err := c.captureDXGI(monitorID)
		if err == nil {
			return frame, nil
		}
		c.partial = true
		c.lastInit = time.Now()
		diag.Errorf("capture error monitor=%s: %v", monitorID, err)
	}
	diag.Printf("capture=gdi-fallback monitor=%s", monitorID)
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
	c.maybeReenumerateLocked()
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
			if c.partial {
				c.logMode("dxgi-partial", nil)
			} else {
				c.logMode("dxgi-multi", nil)
			}
		}
	}
	if c.ready {
		c.syncSelectionLocked(monitorID)
		frames, err := c.captureDXGIMonitors(monitorID)
		if err == nil {
			return frames, nil
		}
		c.partial = true
		c.lastInit = time.Now()
		diag.Errorf("capture error monitor=%s: %v", monitorID, err)
	}
	diag.Printf("capture=gdi-fallback monitor=%s", monitorID)
	return c.fallback.CaptureMonitors(monitorID)
}

func (c *dxgiCapturer) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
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
	case "dxgi-multi":
		diag.Printf("capture=dxgi-multi outputs=%d adapters=%d", len(c.outputs), len(c.devices))
		c.logAdapterMapLocked()
	case "dxgi-partial":
		diag.Printf("capture=dxgi-partial dxgi=%d gdi=%d adapters=%d", c.dxgiOutputCount(), len(c.outputs)-c.dxgiOutputCount(), len(c.devices))
		c.logAdapterMapLocked()
	default:
		diag.Printf("capture=gdi-fallback reason=%v", err)
	}
}

func (c *dxgiCapturer) logAdapterMapLocked() {
	if c.mapped {
		return
	}
	c.mapped = true
	mons := c.fallback.Monitors()
	for i := range c.outputs {
		out := c.outputs[i]
		id := monitorIDForRect(mons, out.x, out.y, out.width, out.height)
		diag.Printf("capture map monitor=%s index=%d rect=%d,%d %dx%d luid=%#x vendor=0x%x gdi=%v", id, i, out.x, out.y, out.width, out.height, out.adapterLUID, out.adapterVendor, out.gdi)
	}
}

func (c *dxgiCapturer) currentLayoutLocked() []OutputRect {
	mons := c.fallback.Monitors()
	out := make([]OutputRect, 0, len(mons))
	for _, mon := range mons {
		out = append(out, OutputRect{X: mon.X, Y: mon.Y, Width: mon.Width, Height: mon.Height})
	}
	return out
}

func (c *dxgiCapturer) maybeReenumerateLocked() {
	layout := c.currentLayoutLocked()
	if len(c.layout) > 0 && OutputsNeedReenumerate(c.layout, layout) {
		diag.Printf("capture re-enumerate after desktop rect/resolution/rotation change outputs=%d", len(layout))
		c.ready = false
		c.partial = true
		c.lastInit = time.Time{}
		c.mapped = false
		c.needKey = true
	}
	c.layout = layout
}

func (c *dxgiCapturer) Recovered() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.needKey {
		c.needKey = false
		return true
	}
	return false
}

func (c *dxgiCapturer) initLocked() error {
	if err := ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED); err != nil {
		if oleErr, ok := err.(*ole.OleError); !ok || oleErr.Code() != 0x80010106 {
			// GDI remains available even if COM init reports a different mode.
		}
	}
	c.releaseDXGI()
	c.mapped = false
	outputs, devices, err := duplicateOutputsOnAllAdapters()
	if err != nil {
		c.releaseDXGI()
		return err
	}
	c.outputs = outputs
	c.devices = devices
	if c.dxgiOutputCount() == 0 {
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
		id := monitorIDForRect(mons, c.outputs[i].x, c.outputs[i].y, c.outputs[i].width, c.outputs[i].height)
		if !ShouldCaptureMonitor(monitorID, id) {
			continue
		}
		if !c.outputs[i].gdi && !c.outputs[i].filled {
			firstFrame = true
			break
		}
	}
	timeout := uintptr(AcquireTimeoutForPace(c.fps, firstFrame, c.idle))

	frames := make([]OutputFrame, 0, len(c.outputs))
	matched := false
	for i := range c.outputs {
		out := &c.outputs[i]
		id := monitorIDForRect(mons, out.x, out.y, out.width, out.height)
		if !wantAll && selected != nil && id != "" && id != selected.ID {
			continue
		}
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
				return Frame{Width: frame.Width, Height: frame.Height, BGRA: c.takeSnap(frame.BGRA), X: out.x, Y: out.y, Dirty: frame.Dirty}, nil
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
				return Frame{Width: frame.Width, Height: frame.Height, BGRA: c.takeSnap(frame.BGRA), X: out.x, Y: out.y, Dirty: frame.Dirty}, nil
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
			return Frame{Width: out.width, Height: out.height, BGRA: c.takeSnap(out.cache), X: out.x, Y: out.y, Dirty: out.fresh}, nil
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
	return Frame{Width: width, Height: height, BGRA: c.takeSnap(c.canvas), X: minX, Y: minY, Dirty: dirty}, nil
}

func (c *dxgiCapturer) captureDXGIMonitors(monitorID string) ([]MonitorFrame, error) {
	if len(c.outputs) == 0 {
		return nil, fmt.Errorf("dxgi not ready")
	}
	mons := c.fallback.Monitors()
	firstFrame := false
	for i := range c.outputs {
		id := monitorIDForRect(mons, c.outputs[i].x, c.outputs[i].y, c.outputs[i].width, c.outputs[i].height)
		if id == "" && i < len(mons) {
			id = mons[i].ID
		}
		if !ShouldCaptureMonitor(monitorID, id) {
			continue
		}
		if !c.outputs[i].gdi && !c.outputs[i].filled {
			firstFrame = true
			break
		}
	}
	timeout := uintptr(AcquireTimeoutForPace(c.fps, firstFrame, c.idle))
	out := make([]MonitorFrame, 0, len(c.outputs))
	for i := range c.outputs {
		item := &c.outputs[i]
		id := monitorIDForRect(mons, item.x, item.y, item.width, item.height)
		if id == "" && i < len(mons) {
			id = mons[i].ID
		}
		index := monitorIndexByID(mons, id)
		if !ShouldCaptureMonitor(monitorID, id) {
			continue
		}
		if item.gdi {
			frame, err := c.fallback.Capture(id)
			if err != nil {
				return nil, err
			}
			dirty := MonitorPixelsChanged(frame.Dirty, item.cache, frame.BGRA, frame.Width, frame.Height)
			if len(frame.BGRA) > 0 {
				item.cache = append(item.cache[:0], frame.BGRA...)
			}
			out = append(out, MonitorFrame{ID: id, Index: index, Frame: Frame{Width: frame.Width, Height: frame.Height, BGRA: c.takeSnap(frame.BGRA), X: item.x, Y: item.y, Dirty: dirty, AdapterLUID: item.adapterLUID, AdapterVendor: item.adapterVendor}})
			continue
		}
		if err := c.refreshOutput(item, timeout); err != nil {
			diag.Errorf("capture error monitor=%s index=%d: %v", id, index, err)
			if IsDeviceRemoved(item.recovery.LastHRESULT) || (err != nil && (containsDeviceRemoved(err))) {
				c.ready = false
				c.lastInit = time.Time{}
				c.needKey = true
				diag.Errorf("capture recreate D3D device after removal monitor=%s", id)
			}
			frame, gdiErr := c.fallback.Capture(id)
			if gdiErr != nil {
				return nil, err
			}
			diag.Printf("capture=gdi-fallback monitor=%s index=%d after DXGI error: %v", id, index, err)
			item.gdi = true
			c.partial = true
			c.needKey = true
			dirty := MonitorPixelsChanged(frame.Dirty, item.cache, frame.BGRA, frame.Width, frame.Height)
			out = append(out, MonitorFrame{ID: id, Index: index, Frame: Frame{Width: frame.Width, Height: frame.Height, BGRA: c.takeSnap(frame.BGRA), X: item.x, Y: item.y, Dirty: dirty, AdapterLUID: item.adapterLUID, AdapterVendor: item.adapterVendor}})
			continue
		}
		if !item.filled || len(item.cache) < item.width*item.height*4 {
			return nil, fmt.Errorf("dxgi output cache empty")
		}
		dirty := MonitorPixelsChanged(item.fresh, nil, item.cache, item.width, item.height)
		if item.lastHash != 0 {
			dirty = item.fresh || item.lastHash != FrameHash(item.cache, item.width, item.height)
		}
		item.lastHash = FrameHash(item.cache, item.width, item.height)
		if item.recovered {
			dirty = true
			item.recovered = false
			c.needKey = true
		}
		gpuTex := item.gpuTex[item.gpuFront]
		if item.gdi {
			gpuTex = 0
		}
		out = append(out, MonitorFrame{
			ID:    id,
			Index: index,
			Frame: Frame{Width: item.width, Height: item.height, BGRA: c.takeSnap(item.cache), X: item.x, Y: item.y, Dirty: dirty, GPUTexture: gpuTex, GPUDevice: item.device, AdapterLUID: item.adapterLUID, AdapterVendor: item.adapterVendor},
		})
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("dxgi monitor %s not duplicated", monitorID)
	}
	return out, nil
}

func containsDeviceRemoved(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "device removed") || strings.Contains(msg, "0x887a0005") || strings.Contains(msg, "0x887a0007")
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
	now := time.Now()
	if out.dup == 0 {
		if !out.recovery.Ready(now) {
			if out.filled {
				out.fresh = false
				return nil
			}
			return fmt.Errorf("dxgi recovery backoff monitor=%d,%d", out.x, out.y)
		}
		if err := c.recreateDuplication(out); err != nil {
			delay := out.recovery.NoteFailure(now, 0, err.Error())
			diag.Errorf("capture recover DuplicateOutput monitor=%d,%d hr wait=%s: %v", out.x, out.y, delay, err)
			return err
		}
		out.recovered = true
		diag.Printf("capture recovered DuplicateOutput monitor=%d,%d", out.x, out.y)
	}
	var info dxgiOutduplFrameInfo
	var resource uintptr
	hr := comCall(out.dup, 8, timeout, uintptr(unsafe.Pointer(&info)), uintptr(unsafe.Pointer(&resource)))
	code := uint32(hr)
	if code == dxgiErrorWaitTimeout {
		out.fresh = false
		out.timeouts++
		if !out.filled {
			return fmt.Errorf("dxgi timeout with empty cache")
		}
		return nil
	}
	out.timeouts = 0
	if code == dxgiErrorAccessLost || IsDeviceRemoved(code) {
		diag.Errorf("capture error monitor=%d,%d AcquireNextFrame hr=0x%x", out.x, out.y, code)
		if IsDeviceRemoved(code) {
			out.recovery.DeviceLost = true
			c.needKey = true
			return fmt.Errorf("device removed 0x%x", code)
		}
		if !out.recovery.Ready(now) {
			out.fresh = false
			if out.filled {
				return nil
			}
			return fmt.Errorf("AcquireNextFrame ACCESS_LOST backoff")
		}
		if err := c.recreateDuplication(out); err != nil {
			delay := out.recovery.NoteFailure(now, code, err.Error())
			diag.Errorf("capture recover ACCESS_LOST monitor=%d,%d wait=%s: %v", out.x, out.y, delay, err)
			return err
		}
		out.recovered = true
		out.recovery.OnSuccess()
		diag.Printf("capture recovered ACCESS_LOST monitor=%d,%d", out.x, out.y)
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
		diag.Errorf("capture error monitor=%d,%d AcquireNextFrame hr=0x%x", out.x, out.y, code)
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
	sizeChanged := out.width != width || out.height != height
	if out.staging == 0 || sizeChanged {
		if out.staging != 0 {
			release(out.staging)
			out.staging = 0
		}
		staging, err := createStaging(out.device, width, height)
		if err != nil {
			return err
		}
		out.staging = staging
		out.cache = make([]byte, width*height*4)
	}
	if TextureNeedsRecreate(out.gpuTex[0] != 0, out.gpuW, out.gpuH, width, height) {
		releaseGPUTextures(out)
		ok := true
		for i := 0; i < len(out.gpuTex); i++ {
			gpuTex, gpuErr := createDefaultBGRA(out.device, width, height)
			if gpuErr != nil {
				ok = false
				break
			}
			out.gpuTex[i] = gpuTex
		}
		if ok {
			out.gpuW, out.gpuH = width, height
			out.gpuFront = 0
			diag.Printf("capture recreate GPU texture monitor=%d,%d %dx%d", out.x, out.y, width, height)
		} else {
			releaseGPUTextures(out)
		}
	}
	if sizeChanged {
		diag.Printf("capture size change monitor=%d,%d %dx%d -> %dx%d", out.x, out.y, out.width, out.height, width, height)
		c.needKey = true
	}
	out.width, out.height = width, height
	if out.gpuTex[0] != 0 {
		back := (out.gpuFront + 1) % len(out.gpuTex)
		if out.gpuTex[back] == 0 {
			back = out.gpuFront
		}
		gpusync.Lock(out.adapterLUID)
		comCall(out.context, 47, out.gpuTex[back], tex)
		gpusync.Unlock(out.adapterLUID)
		out.gpuFront = back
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
	out.fresh = true
	out.recovery.OnSuccess()
	return nil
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
		diag.Errorf("capture error monitor=%d,%d DuplicateOutput hr=0x%x", out.x, out.y, uint32(hr))
		return fmt.Errorf("DuplicateOutput 0x%x", hr)
	}
	out.dup = dup
	return nil
}

func (c *dxgiCapturer) releaseDXGI() {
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
	iidDXGIAdapter1 = guid(0x29038f61, 0x3839, 0x4626, 0x91, 0xfd, 0x08, 0x68, 0x79, 0x01, 0x1a, 0x05)
	iidDXGIOutput1  = guid(0x00cddea8, 0x939b, 0x4b83, 0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc)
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
	device, context, err := createD3DDeviceWithFlags(create, adapter, driver, 0x20|0x800) // BGRA + video
	if err != nil {
		diag.Printf("D3D11CreateDevice with video support failed: %v", err)
		device, context, err = createD3DDeviceWithFlags(create, adapter, driver, 0x20)
	}
	if err != nil {
		return 0, 0, err
	}
	enableD3D11Multithread(device)
	return device, context, nil
}

func createD3DDeviceWithFlags(create *windows.LazyProc, adapter, driver uintptr, flags uint32) (uintptr, uintptr, error) {
	var device, context uintptr
	var level uint32
	hr, _, _ := create.Call(
		adapter,
		driver,
		0,
		uintptr(flags),
		0,
		0,
		7,
		uintptr(unsafe.Pointer(&device)),
		uintptr(unsafe.Pointer(&level)),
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
	return device, context, nil
}

func enableD3D11Multithread(device uintptr) {
	iid := guid(0x9b7e4e00, 0x342c, 0x4106, 0xa1, 0x9f, 0x4f, 0x27, 0x04, 0xf6, 0x89, 0xf0)
	var mt uintptr
	if hr := comCall(device, 0, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&mt))); hr != 0 || mt == 0 {
		return
	}
	defer release(mt)
	comCall(mt, 5, 1) // ID3D11Multithread::SetMultithreadProtected(TRUE)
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

func duplicateOutputsOnAllAdapters() ([]dxgiOutput, []dxgiDevice, error) {
	factory, err := createDXGIFactory1()
	if err != nil {
		return duplicateOutputsDefaultAdapter()
	}
	defer release(factory)

	var devices []dxgiDevice
	var outputs []dxgiOutput
	seen := map[[2]int]bool{}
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
		if desc.Flags&dxgiAdapterSoftware != 0 {
			release(adapter)
			continue
		}
		device, context, err := createD3DDeviceOnAdapter(adapter)
		if err != nil {
			release(adapter)
			continue
		}
		owned := dxgiDevice{adapter: adapter, device: device, context: context, luid: AdapterLUID(desc.AdapterLuidLow, desc.AdapterLuidHigh)}
		adapterOutputs, err := duplicateAdapterOutputs(owned, seen, AdapterLUID(desc.AdapterLuidLow, desc.AdapterLuidHigh), desc.VendorID)
		if err != nil {
			diag.Printf("dxgi adapter %d duplicate failed: %v", index, err)
		}
		if len(adapterOutputs) == 0 {
			release(context)
			release(device)
			release(adapter)
			continue
		}
		devices = append(devices, owned)
		outputs = append(outputs, adapterOutputs...)
	}
	if len(outputs) == 0 {
		releaseDevices(devices)
		return duplicateOutputsDefaultAdapter()
	}
	return outputs, devices, nil
}

func duplicateOutputsDefaultAdapter() ([]dxgiOutput, []dxgiDevice, error) {
	device, context, err := createD3DDeviceOnAdapter(0)
	if err != nil {
		return nil, nil, err
	}
	owned := dxgiDevice{device: device, context: context}
	outputs, err := duplicateAdapterOutputs(owned, map[[2]int]bool{}, 0, 0)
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

func AdapterLUID(low uint32, high int32) uint64 {
	return uint64(low) | uint64(uint32(high))<<32
}

func adapterLUIDFromOutputParent(adapter uintptr) (uint64, uint32, bool) {
	if adapter == 0 {
		return 0, 0, false
	}
	adapter1, err := queryInterface(adapter, &iidDXGIAdapter1)
	if err != nil || adapter1 == 0 {
		return 0, 0, false
	}
	defer release(adapter1)
	return adapterDescLUID(adapter1)
}

func adapterLUIDFromDXGIOutput(output uintptr) (uint64, uint32, bool) {
	if output == 0 {
		return 0, 0, false
	}
	var adapter1 uintptr
	iid := iidDXGIAdapter1
	if hr := comCall(output, 6, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&adapter1))); hr != 0 || adapter1 == 0 { // GetParent
		return 0, 0, false
	}
	defer release(adapter1)
	return adapterDescLUID(adapter1)
}

func adapterDescLUID(adapter1 uintptr) (uint64, uint32, bool) {
	if adapter1 == 0 {
		return 0, 0, false
	}
	var desc dxgiAdapterDesc1
	if hr := comCall(adapter1, 10, uintptr(unsafe.Pointer(&desc))); hr != 0 { // GetDesc1
		return 0, 0, false
	}
	luid := AdapterLUID(desc.AdapterLuidLow, desc.AdapterLuidHigh)
	if luid == 0 && desc.VendorID == 0 {
		return 0, 0, false
	}
	diag.Printf("dxgi adapter luid=%#x vendor=0x%x", luid, desc.VendorID)
	return luid, desc.VendorID, true
}

func duplicateAdapterOutputs(dev dxgiDevice, seen map[[2]int]bool, luid uint64, vendor uint32) ([]dxgiOutput, error) {
	dxgiDev, err := queryInterface(dev.device, &iidDXGIDevice)
	if err != nil {
		return nil, err
	}
	defer release(dxgiDev)
	var adapter uintptr
	if hr := comCall(dxgiDev, 7, uintptr(unsafe.Pointer(&adapter))); hr != 0 || adapter == 0 {
		return nil, fmt.Errorf("GetAdapter 0x%x", hr)
	}
	defer release(adapter)
	if readLUID, readVendor, ok := adapterLUIDFromOutputParent(adapter); ok {
		luid, vendor = readLUID, readVendor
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
		width := int(desc.Desktop.Right - desc.Desktop.Left)
		height := int(desc.Desktop.Bottom - desc.Desktop.Top)
		outLUID, outVendor := luid, vendor
		if readLUID, readVendor, ok := adapterLUIDFromDXGIOutput(output); ok {
			outLUID, outVendor = readLUID, readVendor
		}
		item := dxgiOutput{
			device:        dev.device,
			context:       dev.context,
			width:         width,
			height:        height,
			x:             int(desc.Desktop.Left),
			y:             int(desc.Desktop.Top),
			adapterLUID:   outLUID,
			adapterVendor: outVendor,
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
		releaseGPUTextures(&outputs[i])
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

func releaseGPUTextures(out *dxgiOutput) {
	if out == nil {
		return
	}
	for i := range out.gpuTex {
		if out.gpuTex[i] != 0 {
			release(out.gpuTex[i])
			out.gpuTex[i] = 0
		}
	}
	out.gpuFront = 0
	out.gpuW, out.gpuH = 0, 0
}

func (c *dxgiCapturer) AdapterDevice(luid uint64) (uintptr, uintptr) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := range c.devices {
		if luid == 0 || c.devices[i].luid == 0 || c.devices[i].luid == luid {
			return c.devices[i].device, c.devices[i].context
		}
	}
	for i := range c.outputs {
		if c.outputs[i].adapterLUID == luid && c.outputs[i].device != 0 {
			return c.outputs[i].device, c.outputs[i].context
		}
	}
	return 0, 0
}

func createDefaultBGRA(device uintptr, width, height int) (uintptr, error) {
	desc := texture2DDesc{
		Width:       uint32(width),
		Height:      uint32(height),
		MipLevels:   1,
		ArraySize:   1,
		Format:      87,
		SampleCount: 1,
		Usage:       0,
		BindFlags:   0x28,
	}
	var tex uintptr
	if hr := comCall(device, 5, uintptr(unsafe.Pointer(&desc)), 0, uintptr(unsafe.Pointer(&tex))); hr != 0 || tex == 0 {
		return 0, fmt.Errorf("CreateTexture2D GPU 0x%x", hr)
	}
	return tex, nil
}

func (c *dxgiCapturer) syncSelectionLocked(monitorID string) {
	if c.selected == monitorID && monitorID != "" {
		// Still ensure newly selected outputs are duplicated after a previous stop.
	}
	c.selected = monitorID
	mons := c.fallback.Monitors()
	ids := make([]string, 0, len(c.outputs))
	for i := range c.outputs {
		id := monitorIDForRect(mons, c.outputs[i].x, c.outputs[i].y, c.outputs[i].width, c.outputs[i].height)
		if id == "" && i < len(mons) {
			id = mons[i].ID
		}
		ids = append(ids, id)
	}
	plan := PlanCaptureSelection(monitorID, ids)
	active := map[string]bool{}
	for _, id := range plan.Active {
		active[id] = true
	}
	for i := range c.outputs {
		out := &c.outputs[i]
		id := ids[i]
		if active[id] {
			if !out.gdi && out.dup == 0 && out.output1 != 0 {
				if err := c.recreateDuplication(out); err != nil {
					diag.Printf("dxgi start capture monitor=%s: %v", id, err)
					out.gdi = true
					c.partial = true
				} else {
					diag.Printf("dxgi start capture monitor=%s", id)
				}
			}
			continue
		}
		if out.dup != 0 {
			release(out.dup)
			out.dup = 0
			out.filled = false
			diag.Printf("dxgi stop capture monitor=%s", id)
		}
	}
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
