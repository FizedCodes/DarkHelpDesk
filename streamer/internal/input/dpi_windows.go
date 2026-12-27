//go:build windows

package input

import "golang.org/x/sys/windows"

const dpiAwarenessContextPerMonitorAwareV2 = ^uintptr(3) // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4

// EnablePerMonitorDPI makes SetCursorPos and SendInput use physical desktop pixels.
func EnablePerMonitorDPI() {
	user32 := windows.NewLazySystemDLL("user32.dll")
	if proc := user32.NewProc("SetProcessDpiAwarenessContext"); proc.Find() == nil {
		if ok, _, _ := proc.Call(dpiAwarenessContextPerMonitorAwareV2); ok != 0 {
			return
		}
	}
	shcore := windows.NewLazySystemDLL("shcore.dll")
	if proc := shcore.NewProc("SetProcessDpiAwareness"); proc.Find() == nil {
		if hr, _, _ := proc.Call(2); hr == 0 { // PROCESS_PER_MONITOR_DPI_AWARE
			return
		}
	}
	if proc := user32.NewProc("SetProcessDPIAware"); proc.Find() == nil {
		proc.Call()
	}
}
