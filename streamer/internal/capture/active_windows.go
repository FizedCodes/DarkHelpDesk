//go:build windows

package capture

import (
	"unsafe"

	"darkhelpdesk/streamer/internal/protocol"
	"golang.org/x/sys/windows"
)

const (
	monitorDefaultToNearest = 2
)

var (
	activeUser32             = windows.NewLazySystemDLL("user32.dll")
	procGetCursorPos         = activeUser32.NewProc("GetCursorPos")
	procMonitorFromPoint     = activeUser32.NewProc("MonitorFromPoint")
	procGetMonitorInfoActive = activeUser32.NewProc("GetMonitorInfoW")
)

type cursorPoint struct {
	X int32
	Y int32
}

// CursorMonitorIndex reports the monitor that currently contains the cursor.
func CursorMonitorIndex(mons []protocol.Monitor) (int, bool) {
	return CursorMonitorIndexOnOutputs(mons, nil)
}

// CursorMonitorIndexOnOutputs maps the cursor HMONITOR onto DXGI output handles.
func CursorMonitorIndexOnOutputs(mons []protocol.Monitor, handles []uintptr) (int, bool) {
	var pt cursorPoint
	r, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	if r == 0 {
		return 0, false
	}
	hmon := monitorFromPoint(pt.X, pt.Y)
	if index, ok := MonitorIndexForHandles(handles, hmon); ok {
		return index, true
	}
	if index, ok := monitorIndexFromHandle(mons, hmon); ok {
		return index, true
	}
	return MonitorIndexAtPoint(mons, int(pt.X), int(pt.Y)), true
}

// ForegroundMonitorIndex is unused for active-monitor tracking. Focus changes
// must not move the active display while the cursor is parked.
func ForegroundMonitorIndex(mons []protocol.Monitor) (int, bool) {
	_ = mons
	return 0, false
}

func monitorFromPoint(x, y int32) uintptr {
	packed := uintptr(uint32(x)) | uintptr(uint32(y))<<32
	hmon, _, _ := procMonitorFromPoint.Call(packed, monitorDefaultToNearest)
	return hmon
}

func monitorIndexFromHandle(mons []protocol.Monitor, hmon uintptr) (int, bool) {
	if hmon == 0 || len(mons) == 0 {
		return 0, false
	}
	var info monitorInfo
	info.Size = uint32(unsafe.Sizeof(info))
	r, _, _ := procGetMonitorInfoActive.Call(hmon, uintptr(unsafe.Pointer(&info)))
	if r == 0 {
		return 0, false
	}
	x := int(info.Monitor.Left)
	y := int(info.Monitor.Top)
	w := int(info.Monitor.Right - info.Monitor.Left)
	h := int(info.Monitor.Bottom - info.Monitor.Top)
	return MonitorIndexForRect(mons, x, y, w, h), true
}
