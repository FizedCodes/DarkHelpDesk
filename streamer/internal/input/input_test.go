package input

import (
	"runtime"
	"testing"
	"unsafe"
)

func TestNormalizeWheelUsesWindowsNotches(t *testing.T) {
	if NormalizeWheel(0) != 0 {
		t.Fatal("zero wheel")
	}
	if NormalizeWheel(1) != 120 || NormalizeWheel(120) != 120 {
		t.Fatalf("up wheel %d %d", NormalizeWheel(1), NormalizeWheel(120))
	}
	if NormalizeWheel(-1) != -120 || NormalizeWheel(-240) != -240 {
		t.Fatalf("down wheel %d %d", NormalizeWheel(-1), NormalizeWheel(-240))
	}
	if NormalizeWheel(30) != 30 || NormalizeWheel(-45) != -45 {
		t.Fatalf("proportional wheel %d %d", NormalizeWheel(30), NormalizeWheel(-45))
	}
}

func TestCursorPosKeepsNegativeMonitorOrigins(t *testing.T) {
	x, y := CursorPos(-1920, -120)
	if int32(x) != -1920 || int32(y) != -120 {
		t.Fatalf("cursor pos %d,%d", int32(x), int32(y))
	}
}

func TestButtonMapping(t *testing.T) {
	if ButtonLeft != 0 || ButtonMiddle != 1 || ButtonRight != 2 {
		t.Fatal("browser button mapping drifted")
	}
}

func TestInputStructSizesOnAMD64(t *testing.T) {
	if runtime.GOARCH != "amd64" {
		t.Skip("SendInput structs are 40 bytes on amd64")
	}
	if unsafe.Sizeof(mouseInput{}) != 40 {
		t.Fatalf("mouseInput size=%d", unsafe.Sizeof(mouseInput{}))
	}
	if unsafe.Sizeof(keyInput{}) != 40 {
		t.Fatalf("keyInput size=%d", unsafe.Sizeof(keyInput{}))
	}
}
