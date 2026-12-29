//go:build windows

package session

import (
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	desktopReadObjects     = 0x0001
	uoiName                = 2
	wtsCurrentServerHandle = 0
	wtsCurrentSession      = 0xFFFFFFFF
	wtsSessionInfoEx       = 25
	wtsSessionStateLock    = 0
	wtsSessionStateUnlock  = 1
)

var (
	user32                         = windows.NewLazySystemDLL("user32.dll")
	wtsapi32                       = windows.NewLazySystemDLL("wtsapi32.dll")
	procOpenInputDesktop           = user32.NewProc("OpenInputDesktop")
	procCloseDesktop               = user32.NewProc("CloseDesktop")
	procGetUserObjectInformationW  = user32.NewProc("GetUserObjectInformationW")
	procWTSQuerySessionInformation = wtsapi32.NewProc("WTSQuerySessionInformationW")
	procWTSFreeMemory              = wtsapi32.NewProc("WTSFreeMemory")
)

type wtsInfoExLevelW struct {
	Level uint32
	_     uint32
	Data  wtsInfoExLevel1W
}

type wtsInfoExLevel1W struct {
	SessionID               uint32
	SessionState            uint32
	SessionFlags            int32
	WinStationName          [33]uint16
	UserName                [21]uint16
	DomainName              [18]uint16
	LogonTime               int64
	ConnectTime             int64
	DisconnectTime          int64
	LastInputTime           int64
	CurrentTime             int64
	IncomingBytes           uint32
	OutgoingBytes           uint32
	IncomingFrames          uint32
	OutgoingFrames          uint32
	IncomingCompressedBytes uint32
	OutgoingCompressedBytes uint32
}

func sessionLocked() bool {
	if locked, ok := wtsSessionLocked(); ok {
		return locked
	}
	return inputDesktopLocked()
}

func wtsSessionLocked() (bool, bool) {
	var buf uintptr
	var bytes uint32
	ok, _, _ := procWTSQuerySessionInformation.Call(
		wtsCurrentServerHandle,
		wtsCurrentSession,
		wtsSessionInfoEx,
		uintptr(unsafe.Pointer(&buf)),
		uintptr(unsafe.Pointer(&bytes)),
	)
	if ok == 0 || buf == 0 {
		return false, false
	}
	defer procWTSFreeMemory.Call(buf)
	info := (*wtsInfoExLevelW)(unsafe.Pointer(buf))
	if info.Level != 1 {
		return false, false
	}
	switch info.Data.SessionFlags {
	case wtsSessionStateLock:
		return true, true
	case wtsSessionStateUnlock:
		return false, true
	default:
		return false, false
	}
}

func inputDesktopLocked() bool {
	desk, _, _ := procOpenInputDesktop.Call(0, 0, desktopReadObjects)
	if desk == 0 {
		return true
	}
	defer procCloseDesktop.Call(desk)
	var needed uint32
	nameBuf := make([]uint16, 256)
	ok, _, _ := procGetUserObjectInformationW.Call(
		desk,
		uoiName,
		uintptr(unsafe.Pointer(&nameBuf[0])),
		uintptr(len(nameBuf)*2),
		uintptr(unsafe.Pointer(&needed)),
	)
	if ok == 0 {
		return true
	}
	name := strings.ToLower(windows.UTF16ToString(nameBuf))
	return name != "" && name != "default"
}
