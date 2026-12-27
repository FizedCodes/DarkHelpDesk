package capture

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestOnceCallbackAllocatesOnlyOnce(t *testing.T) {
	var cb OnceCallback
	allocs := 0
	for i := 0; i < 90; i++ {
		ptr := cb.Get(func() uintptr {
			allocs++
			return 42
		})
		if ptr != 42 {
			t.Fatalf("callback ptr=%d", ptr)
		}
	}
	if allocs != 1 || cb.Allocs() != 1 {
		t.Fatalf("callback allocated %d times, want 1", allocs)
	}
}

func TestRefreshMonitorsDoesNotAllocatePerFrameCallbacks(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("missing caller path")
	}
	src, err := os.ReadFile(filepath.Join(filepath.Dir(file), "gdi_windows.go"))
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	refresh := sliceBetween(text, "func (c *gdiCapturer) refreshMonitors", "func (c *gdiCapturer) Monitors")
	if refresh == "" {
		t.Fatal("refreshMonitors source missing")
	}
	if strings.Contains(refresh, "NewCallback") {
		t.Fatal("refreshMonitors must not allocate syscall.NewCallback per frame")
	}
	if !strings.Contains(text, "monitorEnumCallback.Get") {
		t.Fatal("EnumDisplayMonitors callback must be allocated once")
	}
	if !strings.Contains(text, "monitorsNeedRefresh") {
		t.Fatal("monitor list must be cached instead of re-enumerated every frame")
	}
}

func TestStreamerNewCallbacksAreAllocatedOnce(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("missing caller path")
	}
	root := filepath.Clean(filepath.Join(filepath.Dir(file), "..", ".."))
	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		text := string(data)
		if !strings.Contains(text, "NewCallback") && !strings.Contains(text, "NewCallbackCDecl") {
			return nil
		}
		if !strings.Contains(text, "sync.Once") && !strings.Contains(text, "OnceCallback") {
			t.Errorf("%s allocates syscall.NewCallback without sync.Once", path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func sliceBetween(text, start, end string) string {
	i := strings.Index(text, start)
	j := strings.Index(text, end)
	if i < 0 || j < 0 || j <= i {
		return ""
	}
	return text[i:j]
}
