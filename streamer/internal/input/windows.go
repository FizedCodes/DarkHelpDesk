//go:build windows

package input

import (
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
	px, py := CursorPos(x, y)
	procSetCursor.Call(px, py)
}

func (winInjector) Button(button int, down bool) {
	flags := uint32(0x0002) // LEFTDOWN
	if button == ButtonRight {
		flags = 0x0008
	} else if button == ButtonMiddle {
		flags = 0x0020
	}
	if !down {
		flags <<= 1
	}
	sendMouse(flags, 0)
}

func (winInjector) Wheel(delta int) {
	sendMouse(0x0800, uint32(NormalizeWheel(delta)))
}

func (winInjector) Key(name string, down bool) {
	stroke := LookupKey(name)
	if stroke.PreferUnicode && stroke.Rune != 0 {
		sendUnicode(stroke.Rune, down)
		return
	}
	if stroke.VK == 0 {
		if stroke.Rune != 0 {
			sendUnicode(stroke.Rune, down)
		}
		return
	}
	flags := uint32(0)
	if !down {
		flags = 0x0002
	}
	sendKey(stroke.VK, flags)
}

func (winInjector) SetClipboard(text string) {
	setClipboardText(text)
}

func sendMouse(flags uint32, data uint32) {
	in := mouseInput{Type: 0, Flags: flags, Data: data}
	procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
}

func sendKey(vk uint16, flags uint32) {
	in := keyInput{Type: 1, Vk: vk, Flags: flags}
	procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
}

func sendUnicode(r rune, down bool) {
	flags := uint32(0x0004) // KEYEVENTF_UNICODE
	if !down {
		flags |= 0x0002
	}
	if r > 0xFFFF {
		r = 0xFFFD
	}
	in := keyInput{Type: 1, Scan: uint16(r), Flags: flags}
	procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
}
