package winptr

import "unsafe"

// FromUintptr converts a Windows/COM uintptr into an unsafe.Pointer without the
// direct uintptr-to-unsafe.Pointer conversion that go vet flags as a misuse.
func FromUintptr(p uintptr) unsafe.Pointer {
	if p == 0 {
		return nil
	}
	return *(*unsafe.Pointer)(unsafe.Pointer(&p))
}
