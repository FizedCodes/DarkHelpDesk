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
	procGetCursorInfo        = activeUser32.NewProc("GetCursorInfo")
	procGetClipCursor        = activeUser32.NewProc("GetClipCursor")
	procGetForegroundWindow  = activeUser32.NewProc("GetForegroundWindow")
	procMonitorFromWindow    = activeUser32.NewProc("MonitorFromWindow")
	procMonitorFromPoint     = activeUser32.NewProc("MonitorFromPoint")
	procGetMonitorInfoActive = activeUser32.NewProc("GetMonitorInfoW")
)

const (
	cursorShowingFlag = 0x00000001
)

type cursorInfo struct {
	Size      uint32
	Flags     uint32
	Cursor    uintptr
	ScreenPos cursorPoint
}

type clipRect struct {
	Left, Top, Right, Bottom int32
}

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

// ForegroundMonitorIndex maps MonitorFromWindow(GetForegroundWindow()) onto DXGI outputs.
func ForegroundMonitorIndex(mons []protocol.Monitor) (int, bool) {
	return ForegroundMonitorIndexOnOutputs(mons, nil)
}

func ForegroundMonitorIndexOnOutputs(mons []protocol.Monitor, handles []uintptr) (int, bool) {
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return 0, false
	}
	hmon, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
	if index, ok := MonitorIndexForHandles(handles, hmon); ok {
		return index, true
	}
	return monitorIndexFromHandle(mons, hmon)
}

func cursorShowing() bool {
	info := cursorInfo{Size: uint32(unsafe.Sizeof(cursorInfo{}))}
	r, _, _ := procGetCursorInfo.Call(uintptr(unsafe.Pointer(&info)))
	if r == 0 {
		return true
	}
	return info.Flags&cursorShowingFlag != 0
}

func cursorClipped() bool {
	var clip clipRect
	r, _, _ := procGetClipCursor.Call(uintptr(unsafe.Pointer(&clip)))
	if r == 0 {
		return false
	}
	vx, _, _ := procGetSystemMetrics.Call(smXVirtualScreen)
	vy, _, _ := procGetSystemMetrics.Call(smYVirtualScreen)
	vw, _, _ := procGetSystemMetrics.Call(smCXVirtualScreen)
	vh, _, _ := procGetSystemMetrics.Call(smCYVirtualScreen)
	if vw == 0 || vh == 0 {
		return false
	}
	virt := clipRect{Left: int32(vx), Top: int32(vy), Right: int32(vx) + int32(vw), Bottom: int32(vy) + int32(vh)}
	return clip.Left > virt.Left || clip.Top > virt.Top || clip.Right < virt.Right || clip.Bottom < virt.Bottom
}

var (
	procGetWindowRectGame  = activeUser32.NewProc("GetWindowRect")
	procGetWindowLongGame  = activeUser32.NewProc("GetWindowLongW")
	procShellNotifyState   = windows.NewLazySystemDLL("shell32.dll").NewProc("SHQueryUserNotificationState")
)

const (
	gwlStyle     = ^uintptr(15) // -16 as uintptr
	wsCaption    = 0x00C00000
	qunsBusy     = 2
	qunsD3DFull  = 3
)

type gameRect struct {
	Left, Top, Right, Bottom int32
}

// ForegroundGameActive reports an exclusive or borderless fullscreen foreground window.
func ForegroundGameActive() bool {
	var state uint32
	if hr, _, _ := procShellNotifyState.Call(uintptr(unsafe.Pointer(&state))); hr == 0 {
		if state == qunsBusy || state == qunsD3DFull {
			return true
		}
	}
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return false
	}
	var wr gameRect
	if r, _, _ := procGetWindowRectGame.Call(hwnd, uintptr(unsafe.Pointer(&wr))); r == 0 {
		return false
	}
	hmon, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNearest)
	if hmon == 0 {
		return false
	}
	var info monitorInfo
	info.Size = uint32(unsafe.Sizeof(info))
	if r, _, _ := procGetMonitorInfoActive.Call(hmon, uintptr(unsafe.Pointer(&info))); r == 0 {
		return false
	}
	style, _, _ := procGetWindowLongGame.Call(hwnd, uintptr(^uint32(15)))
	covers := wr.Left <= info.Monitor.Left && wr.Top <= info.Monitor.Top && wr.Right >= info.Monitor.Right && wr.Bottom >= info.Monitor.Bottom
	borderless := style&wsCaption == 0
	return covers && borderless
}

// CursorLockedOrHiddenNow reports a hidden or clipped cursor on Windows.
func CursorLockedOrHiddenNow() bool {
	return CursorLockedOrHidden(cursorShowing(), cursorClipped())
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
