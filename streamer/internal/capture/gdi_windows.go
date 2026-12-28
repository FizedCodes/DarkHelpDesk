//go:build windows

package capture

import (
	"fmt"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"darkhelpdesk/streamer/internal/protocol"
	"golang.org/x/sys/windows"
)

var (
	user32               = windows.NewLazySystemDLL("user32.dll")
	gdi32                = windows.NewLazySystemDLL("gdi32.dll")
	procGetDC            = user32.NewProc("GetDC")
	procReleaseDC        = user32.NewProc("ReleaseDC")
	procGetSystemMetrics = user32.NewProc("GetSystemMetrics")
	procEnumDisplayMons  = user32.NewProc("EnumDisplayMonitors")
	procGetMonitorInfo   = user32.NewProc("GetMonitorInfoW")
	procCreateCompatDC   = gdi32.NewProc("CreateCompatibleDC")
	procCreateCompatBmp  = gdi32.NewProc("CreateCompatibleBitmap")
	procSelectObject     = gdi32.NewProc("SelectObject")
	procBitBlt           = gdi32.NewProc("BitBlt")
	procGetDIBits        = gdi32.NewProc("GetDIBits")
	procDeleteObject     = gdi32.NewProc("DeleteObject")
	procDeleteDC         = gdi32.NewProc("DeleteDC")
)

const (
	smXVirtualScreen  = 76
	smYVirtualScreen  = 77
	smCXVirtualScreen = 78
	smCYVirtualScreen = 79
	srccopy           = 0x00CC0020
	dibRGBColors      = 0
)

type rect struct{ Left, Top, Right, Bottom int32 }

type monitorInfo struct {
	Size    uint32
	Monitor rect
	Work    rect
	Flags   uint32
	Device  [32]uint16
}

type gdiCapturer struct {
	monitors   []protocol.Monitor
	monitorsAt time.Time
	hdc        uintptr
	mem        uintptr
	bmp        uintptr
	width      int
	height     int
	bgra       []byte
	snaps      [2][]byte
	snapI      int
}

var (
	monitorEnumCallback OnceCallback
	monitorEnumMu       sync.Mutex
	monitorEnumFound    []protocol.Monitor
)

func enumDisplayMonitorsProc(hmon, hdc, lprc, data uintptr) uintptr {
	var info monitorInfo
	info.Size = uint32(unsafe.Sizeof(info))
	procGetMonitorInfo.Call(hmon, uintptr(unsafe.Pointer(&info)))
	monitorEnumFound = append(monitorEnumFound, protocol.Monitor{
		ID:      fmt.Sprintf("monitor-%d", len(monitorEnumFound)+1),
		Name:    windows.UTF16ToString(info.Device[:]),
		X:       int(info.Monitor.Left),
		Y:       int(info.Monitor.Top),
		Width:   int(info.Monitor.Right - info.Monitor.Left),
		Height:  int(info.Monitor.Bottom - info.Monitor.Top),
		Primary: info.Flags&1 == 1,
	})
	_ = hdc
	_ = lprc
	_ = data
	return 1
}

func allocMonitorEnumCallback() uintptr {
	return syscall.NewCallback(enumDisplayMonitorsProc)
}

func init() {
	monitorEnumCallback.Get(allocMonitorEnumCallback)
}

func openGDI() (*gdiCapturer, error) {
	c := &gdiCapturer{}
	c.refreshMonitors(true)
	if len(c.monitors) == 0 {
		return nil, fmt.Errorf("no displays found")
	}
	return c, nil
}

func (c *gdiCapturer) refreshMonitors(force bool) {
	if !monitorsNeedRefresh(len(c.monitors), c.monitorsAt, time.Now(), force) {
		return
	}
	cb := monitorEnumCallback.Get(allocMonitorEnumCallback)
	monitorEnumMu.Lock()
	monitorEnumFound = monitorEnumFound[:0]
	procEnumDisplayMons.Call(0, 0, cb, 0)
	c.monitors = append([]protocol.Monitor(nil), monitorEnumFound...)
	monitorEnumMu.Unlock()
	c.monitorsAt = time.Now()
}

func (c *gdiCapturer) Monitors() []protocol.Monitor {
	c.refreshMonitors(true)
	return append([]protocol.Monitor(nil), c.monitors...)
}

func (c *gdiCapturer) Capture(monitorID string) (Frame, error) {
	c.refreshMonitors(false)
	x, y, w, h := virtualBounds(c.monitors)
	if monitorID != "" && monitorID != "all" {
		for _, mon := range c.monitors {
			if mon.ID == monitorID {
				x, y, w, h = mon.X, mon.Y, mon.Width, mon.Height
				break
			}
		}
	}
	if w <= 0 || h <= 0 {
		c.refreshMonitors(true)
		return Frame{}, fmt.Errorf("invalid capture bounds")
	}
	if c.width != 0 && c.height != 0 && (c.width != w || c.height != h) {
		c.refreshMonitors(true)
		x, y, w, h = virtualBounds(c.monitors)
		if monitorID != "" && monitorID != "all" {
			for _, mon := range c.monitors {
				if mon.ID == monitorID {
					x, y, w, h = mon.X, mon.Y, mon.Width, mon.Height
					break
				}
			}
		}
	}
	if err := c.ensureSurface(w, h); err != nil {
		c.refreshMonitors(true)
		return Frame{}, err
	}
	blit, _, _ := procBitBlt.Call(c.mem, 0, 0, uintptr(w), uintptr(h), c.hdc, uintptr(x), uintptr(y), srccopy)
	if blit == 0 {
		c.refreshMonitors(true)
		return Frame{}, fmt.Errorf("BitBlt failed")
	}

	need := w * h * 4
	if cap(c.bgra) < need {
		c.bgra = make([]byte, need)
	}
	bgra := c.bgra[:need]
	type bitmapInfoHeader struct {
		Size          uint32
		Width         int32
		Height        int32
		Planes        uint16
		BitCount      uint16
		Compression   uint32
		SizeImage     uint32
		XPelsPerMeter int32
		YPelsPerMeter int32
		ClrUsed       uint32
		ClrImportant  uint32
	}
	hdr := bitmapInfoHeader{Size: 40, Width: int32(w), Height: -int32(h), Planes: 1, BitCount: 32}
	procGetDIBits.Call(c.mem, c.bmp, 0, uintptr(h), uintptr(unsafe.Pointer(&bgra[0])), uintptr(unsafe.Pointer(&hdr)), dibRGBColors)
	i := c.snapI
	c.snapI ^= 1
	if cap(c.snaps[i]) < need {
		c.snaps[i] = make([]byte, need)
	}
	dst := c.snaps[i][:need]
	copy(dst, bgra)
	return Frame{Width: w, Height: h, BGRA: dst, X: x, Y: y}, nil
}

func (c *gdiCapturer) ensureSurface(w, h int) error {
	if c.hdc != 0 && c.mem != 0 && c.bmp != 0 && c.width == w && c.height == h {
		return nil
	}
	c.releaseSurface()
	hdc, _, _ := procGetDC.Call(0)
	if hdc == 0 {
		return fmt.Errorf("GetDC failed")
	}
	mem, _, _ := procCreateCompatDC.Call(hdc)
	if mem == 0 {
		procReleaseDC.Call(0, hdc)
		return fmt.Errorf("CreateCompatibleDC failed")
	}
	bmp, _, _ := procCreateCompatBmp.Call(hdc, uintptr(w), uintptr(h))
	if bmp == 0 {
		procDeleteDC.Call(mem)
		procReleaseDC.Call(0, hdc)
		return fmt.Errorf("CreateCompatibleBitmap failed")
	}
	procSelectObject.Call(mem, bmp)
	c.hdc, c.mem, c.bmp, c.width, c.height = hdc, mem, bmp, w, h
	return nil
}

func (c *gdiCapturer) releaseSurface() {
	if c.bmp != 0 {
		procDeleteObject.Call(c.bmp)
		c.bmp = 0
	}
	if c.mem != 0 {
		procDeleteDC.Call(c.mem)
		c.mem = 0
	}
	if c.hdc != 0 {
		procReleaseDC.Call(0, c.hdc)
		c.hdc = 0
	}
}

func (c *gdiCapturer) Close() { c.releaseSurface() }

func virtualBounds(monitors []protocol.Monitor) (int, int, int, int) {
	if len(monitors) == 0 {
		vx, _, _ := procGetSystemMetrics.Call(smXVirtualScreen)
		vy, _, _ := procGetSystemMetrics.Call(smYVirtualScreen)
		vw, _, _ := procGetSystemMetrics.Call(smCXVirtualScreen)
		vh, _, _ := procGetSystemMetrics.Call(smCYVirtualScreen)
		return int(vx), int(vy), int(vw), int(vh)
	}
	minX, minY := monitors[0].X, monitors[0].Y
	maxX, maxY := monitors[0].X+monitors[0].Width, monitors[0].Y+monitors[0].Height
	for _, mon := range monitors[1:] {
		if mon.X < minX {
			minX = mon.X
		}
		if mon.Y < minY {
			minY = mon.Y
		}
		if mon.X+mon.Width > maxX {
			maxX = mon.X + mon.Width
		}
		if mon.Y+mon.Height > maxY {
			maxY = mon.Y + mon.Height
		}
	}
	return minX, minY, maxX - minX, maxY - minY
}
