package encode

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestNvidiaAsyncMFTEventSlotsAndStartupOrder(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("caller path")
	}
	src, err := os.ReadFile(filepath.Join(filepath.Dir(file), "hw_windows.go"))
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	for _, want := range []string{
		"imfMediaEventGeneratorGetEvent = 3",
		"imfMediaEventGetType = 33",
		"mfENoEventsAvailable",
		"IMFMediaEventGenerator.GetEvent",
		"MF_TRANSFORM_ASYNC_UNLOCK",
		"SET_D3D_MANAGER before SetOutputType",
		"NOTIFY_BEGIN_STREAMING",
		"NOTIFY_START_OF_STREAM",
		"wait := 3 * time.Second",
		"collectAsyncEvents(wait",
		"QSVConfigureNeedInputTimeout",
		"NVENC keeps the previous order",
		"MfNoEventsAvailable(rawHR)",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("hw_windows.go missing %q", want)
		}
	}
	if strings.Contains(text, "comCall(event, 3, uintptr(unsafe.Pointer(&kind)))") {
		t.Fatal("IMFMediaEvent.GetType must not use vtable slot 3")
	}
}

func TestStreamerStartupCapsMemory(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("caller path")
	}
	mainSrc, err := os.ReadFile(filepath.Join(filepath.Dir(file), "..", "..", "cmd", "dhd-webrtc", "main.go"))
	if err != nil {
		t.Fatal(err)
	}
	text := string(mainSrc)
	if !strings.Contains(text, "debug.SetGCPercent(50)") {
		t.Fatal("dhd-webrtc must set GC percent to 50")
	}
	if !strings.Contains(text, "debug.SetMemoryLimit(256 << 20)") {
		t.Fatal("dhd-webrtc must cap memory at 256MiB")
	}
}
