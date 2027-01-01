//go:build windows

package capture

import (
	"fmt"
	"runtime"
	"time"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/winptr"
	"unsafe"
)

func (c *dxgiCapturer) PrepareIndependentCapture() error {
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
	if !c.ready {
		return fmt.Errorf("independent capture unavailable")
	}
	if c.independent {
		return nil
	}
	for i := range c.outputs {
		if c.outputs[i].paused {
			continue
		}
		if err := c.bindIndependentDevice(&c.outputs[i]); err != nil {
			diag.Errorf("per-monitor D3D device failed mon=%d: %v", i, err)
			c.releaseIndependentDevicesLocked()
			return err
		}
	}
	c.applyCaptureScopeLocked()
	c.independent = true
	diag.Printf("capture=parallel-monitors outputs=%d zeroCopy=%v", len(c.outputs), c.zeroCopy)
	return nil
}

func (c *dxgiCapturer) bindIndependentDevice(out *dxgiOutput) error {
	if out == nil || out.gdi {
		return nil
	}
	adapter, err := dxgiAdapterByLUIDCapture(out.adapterLUID)
	if err != nil {
		device, context, createErr := createD3DDeviceOnAdapter(0)
		if createErr != nil {
			return err
		}
		out.ownDevice, out.ownContext = device, context
	} else {
		device, context, createErr := createD3DDeviceOnAdapter(adapter)
		if createErr != nil {
			release(adapter)
			return createErr
		}
		out.ownAdapter = adapter
		out.ownDevice, out.ownContext = device, context
	}
	enableCaptureMultithread(out.ownDevice)
	if out.dup != 0 {
		release(out.dup)
		out.dup = 0
	}
	if out.staging != 0 {
		release(out.staging)
		out.staging = 0
	}
	if out.gpuBGRA != 0 {
		release(out.gpuBGRA)
		out.gpuBGRA = 0
	}
	out.device = out.ownDevice
	out.context = out.ownContext
	if out.output1 != 0 {
		if err := duplicateOutput(out.device, out); err != nil {
			return err
		}
	}
	staging, err := createStaging(out.device, out.width, out.height)
	if err != nil {
		return err
	}
	out.staging = staging
	out.filled = false
	return nil
}

func (c *dxgiCapturer) releaseIndependentDevicesLocked() {
	for i := range c.outputs {
		out := &c.outputs[i]
		if out.gpuBGRA != 0 {
			release(out.gpuBGRA)
			out.gpuBGRA = 0
		}
		if out.ownContext != 0 {
			release(out.ownContext)
			out.ownContext = 0
		}
		if out.ownDevice != 0 {
			release(out.ownDevice)
			out.ownDevice = 0
		}
		if out.ownAdapter != 0 {
			release(out.ownAdapter)
			out.ownAdapter = 0
		}
	}
	c.independent = false
}

func (c *dxgiCapturer) CaptureMonitorIndex(index int) (MonitorFrame, error) {
	c.mu.Lock()
	ready := c.ready
	independent := c.independent
	zeroCopy := c.monitorZeroCopyLocked(index)
	fps := c.fps
	n := len(c.outputs)
	c.mu.Unlock()
	if !ready || index < 0 {
		frames, err := c.CaptureMonitors("all")
		if err != nil {
			return MonitorFrame{}, err
		}
		for _, frame := range frames {
			if frame.Index == index {
				return frame, nil
			}
		}
		return MonitorFrame{}, fmt.Errorf("monitor %d not captured", index)
	}
	if !independent {
		if err := c.PrepareIndependentCapture(); err != nil {
			frames, capErr := c.CaptureMonitors("all")
			if capErr != nil {
				return MonitorFrame{}, err
			}
			for _, frame := range frames {
				if frame.Index == index {
					return frame, nil
				}
			}
			return MonitorFrame{}, err
		}
	}

	c.mu.Lock()
	if index >= len(c.outputs) {
		c.mu.Unlock()
		return MonitorFrame{}, fmt.Errorf("monitor %d not captured", index)
	}
	// Map monitor index through the same ID table used by the serial path.
	mons := c.fallback.Monitors()
	outIndex := -1
	for i := range c.outputs {
		id := monitorIDForRect(mons, c.outputs[i].x, c.outputs[i].y, c.outputs[i].width, c.outputs[i].height)
		if id == "" && i < len(mons) {
			id = mons[i].ID
		}
		if monitorIndexByID(mons, id) == index {
			outIndex = i
			break
		}
	}
	if outIndex < 0 && index < n {
		outIndex = index
	}
	if outIndex < 0 || outIndex >= len(c.outputs) {
		c.mu.Unlock()
		return MonitorFrame{}, fmt.Errorf("monitor %d not captured", index)
	}
	out := &c.outputs[outIndex]
	c.mu.Unlock()

	out.mu.Lock()
	defer out.mu.Unlock()
	if out.paused {
		return MonitorFrame{}, fmt.Errorf("monitor %d capture paused", index)
	}

	id := monitorIDForRect(mons, out.x, out.y, out.width, out.height)
	if id == "" && outIndex < len(mons) {
		id = mons[outIndex].ID
	}
	monIndex := monitorIndexByID(mons, id)
	timeout := uintptr(AcquireTimeoutMS(fps, !out.gdi && !out.filled))
	if out.gdi {
		frame, err := c.fallback.Capture(id)
		if err != nil {
			return MonitorFrame{}, err
		}
		return MonitorFrame{ID: id, Index: monIndex, Frame: Frame{Width: frame.Width, Height: frame.Height, BGRA: frame.BGRA, X: out.x, Y: out.y, Dirty: true, AdapterLUID: out.adapterLUID, AdapterVendor: out.adapterVendor}}, nil
	}
	if err := c.refreshOutputIndependent(out, timeout, zeroCopy); err != nil {
		frame, gdiErr := c.fallback.Capture(id)
		if gdiErr != nil {
			return MonitorFrame{}, err
		}
		out.gdi = true
		return MonitorFrame{ID: id, Index: monIndex, Frame: Frame{Width: frame.Width, Height: frame.Height, BGRA: frame.BGRA, X: out.x, Y: out.y, Dirty: true, AdapterLUID: out.adapterLUID, AdapterVendor: out.adapterVendor}}, nil
	}
	frame := Frame{Width: out.width, Height: out.height, X: out.x, Y: out.y, Dirty: out.fresh, AdapterLUID: out.adapterLUID, AdapterVendor: out.adapterVendor, WaitNs: out.lastWaitNs}
	if zeroCopy && out.gpuBGRA != 0 {
		frame.GPU = GPUSurface{Texture: out.gpuBGRA, Device: out.device, Context: out.context, Width: out.width, Height: out.height}
	}
	if !zeroCopy || len(out.cache) >= out.width*out.height*4 {
		if len(out.cache) >= out.width*out.height*4 {
			frame.BGRA = c.takeSnapLocked(out)
		}
	}
	if len(frame.BGRA) == 0 && !frame.GPU.Valid() {
		return MonitorFrame{}, fmt.Errorf("dxgi output cache empty")
	}
	return MonitorFrame{ID: id, Index: monIndex, Frame: frame}, nil
}

func (c *dxgiCapturer) takeSnapLocked(out *dxgiOutput) []byte {
	src := out.cache
	dst := make([]byte, len(src))
	copy(dst, src)
	return dst
}

func (c *dxgiCapturer) refreshOutputIndependent(out *dxgiOutput, timeout uintptr, zeroCopy bool) error {
	if !zeroCopy {
		return c.refreshOutput(out, timeout)
	}
	return c.refreshOutputGPU(out, timeout)
}

func (c *dxgiCapturer) refreshOutputGPU(out *dxgiOutput, timeout uintptr) error {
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
	if out.gpuBGRA == 0 || out.width != width || out.height != height {
		if out.gpuBGRA != 0 {
			release(out.gpuBGRA)
			out.gpuBGRA = 0
		}
		gpu, err := createDefaultBGRA(out.device, width, height)
		if err != nil {
			return err
		}
		out.gpuBGRA = gpu
		out.width, out.height = width, height
	}
	comCall(out.context, 47, out.gpuBGRA, tex) // CopyResource, stays on GPU
	// Keep a CPU copy beside the GPU texture. A zero-copy MFT timeout must be
	// able to fall back to the v1.24.15 NVENC readback path on this same frame.
	if err := c.readbackTextureLocked(out, tex, width, height); err != nil {
		return err
	}
	out.filled = true
	out.fresh = changed
	return nil
}

func (c *dxgiCapturer) readbackTextureLocked(out *dxgiOutput, tex uintptr, width, height int) error {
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
	}
	comCall(out.context, 47, out.staging, tex)
	var mapped mappedSubresource
	hr := comCall(out.context, 14, out.staging, 0, 1, 0, uintptr(unsafe.Pointer(&mapped)))
	if hr != 0 || mapped.PData == 0 {
		return fmt.Errorf("Map failed 0x%x", hr)
	}
	defer comCall(out.context, 15, out.staging, 0)
	need := width * height * 4
	if cap(out.cache) < need {
		out.cache = make([]byte, need)
	}
	out.cache = out.cache[:need]
	src := unsafe.Slice((*byte)(winptr.FromUintptr(mapped.PData)), int(mapped.RowPitch)*height)
	for y := 0; y < height; y++ {
		copy(out.cache[y*width*4:(y+1)*width*4], src[y*int(mapped.RowPitch):y*int(mapped.RowPitch)+width*4])
	}
	return nil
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
		BindFlags:   0x20 | 0x8, // RENDER_TARGET | SHADER_RESOURCE
	}
	var tex uintptr
	if hr := comCall(device, 5, uintptr(unsafe.Pointer(&desc)), 0, uintptr(unsafe.Pointer(&tex))); hr != 0 || tex == 0 {
		return 0, fmt.Errorf("CreateTexture2D GPU BGRA 0x%x", hr)
	}
	return tex, nil
}

func enableCaptureMultithread(device uintptr) {
	if device == 0 {
		return
	}
	iid := guid(0x9b7e4e00, 0x342c, 0x4106, 0xa1, 0x9f, 0x4f, 0x27, 0x04, 0xf6, 0x89, 0xf0)
	mt, err := queryInterface(device, &iid)
	if err != nil || mt == 0 {
		return
	}
	defer release(mt)
	comCall(mt, 5, 1)
}

func dxgiAdapterByLUIDCapture(luid uint64) (uintptr, error) {
	if luid == 0 {
		return 0, fmt.Errorf("missing adapter LUID")
	}
	factory, err := createDXGIFactory1()
	if err != nil {
		return 0, err
	}
	defer release(factory)
	for index := 0; ; index++ {
		var adapter uintptr
		if comCall(factory, 12, uintptr(index), uintptr(unsafe.Pointer(&adapter))) != 0 || adapter == 0 {
			break
		}
		var desc dxgiAdapterDesc1
		comCall(adapter, 10, uintptr(unsafe.Pointer(&desc)))
		if AdapterLUID(desc.AdapterLuidLow, desc.AdapterLuidHigh) == luid {
			return adapter, nil
		}
		release(adapter)
	}
	return 0, fmt.Errorf("adapter LUID %#x not found", luid)
}
