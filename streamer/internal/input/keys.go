package input

import (
	"strings"
	"unicode/utf8"
)

// Windows virtual-key codes used by SendInput.
const (
	vkBack      = 0x08
	vkTab       = 0x09
	vkReturn    = 0x0D
	vkShift     = 0x10
	vkControl   = 0x11
	vkMenu      = 0x12
	vkPause     = 0x13
	vkCapital   = 0x14
	vkEscape    = 0x1B
	vkSpace     = 0x20
	vkPrior     = 0x21
	vkNext      = 0x22
	vkEnd       = 0x23
	vkHome      = 0x24
	vkLeft      = 0x25
	vkUp        = 0x26
	vkRight     = 0x27
	vkDown      = 0x28
	vkSnapshot  = 0x2C
	vkInsert    = 0x2D
	vkDelete    = 0x2E
	vkLWin      = 0x5B
	vkF1        = 0x70
	vkOem1      = 0xBA // ;:
	vkOemPlus   = 0xBB // =+
	vkOemComma  = 0xBC // ,<
	vkOemMinus  = 0xBD // -_
	vkOemPeriod = 0xBE // .>
	vkOem2      = 0xBF // /?
	vkOem3      = 0xC0 // `~
	vkOem4      = 0xDB // [{
	vkOem5      = 0xDC // \|
	vkOem6      = 0xDD // ]}
	vkOem7      = 0xDE // '"
)

// KeyStroke is a layout-independent mapping from a browser KeyboardEvent.key
// name onto a Windows virtual-key and/or a Unicode code point.
type KeyStroke struct {
	VK            uint16
	Rune          rune
	PreferUnicode bool
}

func namedVK(name string) uint16 {
	switch name {
	case "enter":
		return vkReturn
	case "escape":
		return vkEscape
	case "backspace":
		return vkBack
	case "tab":
		return vkTab
	case " ":
		return vkSpace
	case "shift":
		return vkShift
	case "control":
		return vkControl
	case "alt":
		return vkMenu
	case "meta":
		return vkLWin
	case "arrowleft":
		return vkLeft
	case "arrowup":
		return vkUp
	case "arrowright":
		return vkRight
	case "arrowdown":
		return vkDown
	case "delete":
		return vkDelete
	case "home":
		return vkHome
	case "end":
		return vkEnd
	case "pageup":
		return vkPrior
	case "pagedown":
		return vkNext
	case "insert":
		return vkInsert
	case "capslock":
		return vkCapital
	case "printscreen":
		return vkSnapshot
	case "pause":
		return vkPause
	}
	if len(name) >= 2 && name[0] == 'f' {
		n := 0
		for i := 1; i < len(name); i++ {
			if name[i] < '0' || name[i] > '9' {
				return 0
			}
			n = n*10 + int(name[i]-'0')
		}
		if n >= 1 && n <= 12 {
			return uint16(vkF1 + n - 1)
		}
	}
	return 0
}

func oemVK(ch byte) uint16 {
	switch ch {
	case ';', ':':
		return vkOem1
	case '=', '+':
		return vkOemPlus
	case ',', '<':
		return vkOemComma
	case '-', '_':
		return vkOemMinus
	case '.', '>':
		return vkOemPeriod
	case '/', '?':
		return vkOem2
	case '`', '~':
		return vkOem3
	case '[', '{':
		return vkOem4
	case '\\', '|':
		return vkOem5
	case ']', '}':
		return vkOem6
	case '\'', '"':
		return vkOem7
	case '!', '1':
		return '1'
	case '@', '2':
		return '2'
	case '#', '3':
		return '3'
	case '$', '4':
		return '4'
	case '%', '5':
		return '5'
	case '^', '6':
		return '6'
	case '&', '7':
		return '7'
	case '*', '8':
		return '8'
	case '(', '9':
		return '9'
	case ')', '0':
		return '0'
	}
	return 0
}

// LookupKey maps a browser key name onto a Windows key stroke.
// Printable punctuation prefers KEYEVENTF_UNICODE so "-", "+", and shifted
// symbols type correctly regardless of the remote keyboard layout. OEM VK
// codes are still filled in as a fallback.
func LookupKey(name string) KeyStroke {
	if name == "" {
		return KeyStroke{}
	}
	lower := strings.ToLower(name)
	if vk := namedVK(lower); vk != 0 {
		return KeyStroke{VK: vk}
	}
	if utf8.RuneCountInString(name) == 1 {
		r, _ := utf8.DecodeRuneInString(name)
		if r >= 'A' && r <= 'Z' {
			return KeyStroke{VK: uint16(r), Rune: r}
		}
		if r >= 'a' && r <= 'z' {
			return KeyStroke{VK: uint16(r - 32), Rune: r}
		}
		if r >= '0' && r <= '9' {
			return KeyStroke{VK: uint16(r), Rune: r}
		}
		stroke := KeyStroke{Rune: r, PreferUnicode: true}
		if r < 128 {
			stroke.VK = oemVK(byte(r))
		}
		return stroke
	}
	return KeyStroke{}
}

// vkFromName keeps the historical helper used by older tests and call sites.
func vkFromName(name string) uint16 {
	return LookupKey(name).VK
}
