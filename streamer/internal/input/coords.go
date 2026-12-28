package input

// MouseButtons maps browser MouseEvent.button values onto the streamer injector.
const (
	ButtonLeft   = 0
	ButtonMiddle = 1
	ButtonRight  = 2
)

// WheelDelta is one Windows wheel notch.
const WheelDelta = 120

// NormalizeWheel converts a client wheel delta into signed multiples of 120.
// Positive values scroll up, matching MOUSEEVENTF_WHEEL.
func NormalizeWheel(delta int) int {
	if delta == 0 {
		return 0
	}
	if delta == 1 {
		return WheelDelta
	}
	if delta == -1 {
		return -WheelDelta
	}
	if delta > 1200 {
		return 1200
	}
	if delta < -1200 {
		return -1200
	}
	if delta > -WheelDelta && delta < WheelDelta {
		return delta
	}
	notches := delta / WheelDelta
	if notches == 0 {
		if delta > 0 {
			return WheelDelta
		}
		return -WheelDelta
	}
	return notches * WheelDelta
}

// CursorPos packs a virtual-desktop coordinate for SetCursorPos, including
// negative secondary-monitor origins.
func CursorPos(x, y int) (uintptr, uintptr) {
	return uintptr(int32(x)), uintptr(int32(y))
}
