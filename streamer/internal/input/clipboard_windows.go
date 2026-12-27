//go:build windows

package input

import (
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	cfUnicodeText = 13
	gmemMoveable  = 0x0002
)

var (
	kernel32             = windows.NewLazySystemDLL("kernel32.dll")
	procOpenClipboard    = user32.NewProc("OpenClipboard")
	procCloseClipboard   = user32.NewProc("CloseClipboard")
	procEmptyClipboard   = user32.NewProc("EmptyClipboard")
	procSetClipboardData = user32.NewProc("SetClipboardData")
	procGlobalAlloc      = kernel32.NewProc("GlobalAlloc")
	procGlobalLock       = kernel32.NewProc("GlobalLock")
	procGlobalUnlock     = kernel32.NewProc("GlobalUnlock")
	procGlobalFree       = kernel32.NewProc("GlobalFree")
	procRtlMoveMemory    = kernel32.NewProc("RtlMoveMemory")
)

func setClipboardText(text string) {
	encoded := utf16.Encode([]rune(text))
	encoded = append(encoded, 0)
	bytes := len(encoded) * 2
	handle, _, _ := procGlobalAlloc.Call(gmemMoveable, uintptr(bytes))
	if handle == 0 {
		return
	}
	ptr, _, _ := procGlobalLock.Call(handle)
	if ptr == 0 {
		procGlobalFree.Call(handle)
		return
	}
	procRtlMoveMemory.Call(ptr, uintptr(unsafe.Pointer(&encoded[0])), uintptr(bytes))
	procGlobalUnlock.Call(handle)

	opened, _, _ := procOpenClipboard.Call(0)
	if opened == 0 {
		procGlobalFree.Call(handle)
		return
	}
	procEmptyClipboard.Call()
	owned, _, _ := procSetClipboardData.Call(cfUnicodeText, handle)
	procCloseClipboard.Call()
	if owned == 0 {
		procGlobalFree.Call(handle)
	}
}
