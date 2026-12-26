//go:build windows

package input

import (
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32        = windows.NewLazySystemDLL("user32.dll")
	procSendInput = user32.NewProc("SendInput")
	procSetCursor = user32.NewProc("SetCursorPos")
)

type winInjector struct{}

func openPlatform() Injector { return winInjector{} }

func (winInjector) Move(x, y int) {
	procSetCursor.Call(uintptr(x), uintptr(y))
}

func (winInjector) Button(button int, down bool) {
	flags := uint32(0x0002) // LEFTDOWN
	if button == 2 {
		flags = 0x0008
	} else if button == 1 {
		flags = 0x0020
	}
	if !down {
		flags <<= 1
	}
	sendMouse(flags, 0)
}

func (winInjector) Wheel(delta int) {
	sendMouse(0x0800, uint32(delta))
}

func (winInjector) Key(name string, down bool) {
	vk := vkFromName(name)
	if vk == 0 {
		return
	}
	flags := uint32(0)
	if !down {
		flags = 0x0002
	}
	sendKey(vk, flags)
}

type mouseInput struct {
	Type uint32
	_    uint32
	Dx   int32
	Dy   int32
	Data uint32
	Flags uint32
	Time uint32
	Extra uintptr
}

type keyInput struct {
	Type  uint32
	_     uint32
	Vk    uint16
	Scan  uint16
	Flags uint32
	Time  uint32
	Extra uintptr
	_     [8]byte
}

func sendMouse(flags uint32, data uint32) {
	in := mouseInput{Type: 0, Flags: flags, Data: data}
	procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
}

func sendKey(vk uint16, flags uint32) {
	in := keyInput{Type: 1, Vk: vk, Flags: flags}
	procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
}

func vkFromName(name string) uint16 {
	n := strings.ToLower(name)
	table := map[string]uint16{
		"enter": 0x0D, "escape": 0x1B, "backspace": 0x08, "tab": 0x09, " ": 0x20,
		"shift": 0x10, "control": 0x11, "alt": 0x12, "meta": 0x5B,
		"arrowleft": 0x25, "arrowup": 0x26, "arrowright": 0x27, "arrowdown": 0x28,
		"delete": 0x2E,
	}
	if vk, ok := table[n]; ok {
		return vk
	}
	if len(n) == 1 {
		ch := n[0]
		if ch >= 'a' && ch <= 'z' {
			return uint16(ch - 32)
		}
		if ch >= '0' && ch <= '9' {
			return uint16(ch)
		}
	}
	return 0
}
