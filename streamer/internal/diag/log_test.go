package diag

import (
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInitWritesFileOnlyAndKeepsPreviousLog(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	logDirPath := filepath.Join(dir, "DarkHelpDesk-WebRTC")
	if err := os.MkdirAll(logDirPath, 0o755); err != nil {
		t.Fatal(err)
	}
	prevContents := "crash from previous launch\n"
	if err := os.WriteFile(filepath.Join(logDirPath, "dhd-webrtc.log"), []byte(prevContents), 0o644); err != nil {
		t.Fatal(err)
	}

	Init()
	t.Cleanup(Close)

	if _, ok := log.Writer().(*rotatingWriter); !ok {
		t.Fatalf("log output must be the rotating file writer, got %T", log.Writer())
	}

	Printf("after-init marker")
	data, err := os.ReadFile(Path())
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	if !strings.Contains(text, "log started") || !strings.Contains(text, "after-init marker") {
		t.Fatalf("log file missing diagnostics: %q", text)
	}
	if !strings.Contains(text, "crash log path=") {
		t.Fatalf("crash log was not wired: %q", text)
	}
	if _, err := os.Stat(CrashPath()); err != nil {
		t.Fatalf("crash log missing: %v", err)
	}
	if len(data) == 0 {
		t.Fatal("dhd-webrtc.log must not be empty")
	}

	prev, err := os.ReadFile(PrevPath())
	if err != nil {
		t.Fatal(err)
	}
	if string(prev) != prevContents {
		t.Fatalf("previous log=%q", prev)
	}
}

func TestLogRotatesWhenSizeCapExceeded(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	Init()
	t.Cleanup(Close)

	chunk := strings.Repeat("x", 256*1024)
	for i := 0; i < 48; i++ {
		Printf("%s", chunk)
	}
	info, err := os.Stat(Path())
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() > maxLogBytes+128*1024 {
		t.Fatalf("rotated log grew too large: %d", info.Size())
	}
	if _, err := os.Stat(PrevPath()); err != nil {
		t.Fatalf("expected rotated previous log: %v", err)
	}
	for i := 0; i < 160; i++ {
		Printf("%s", chunk)
	}
	dir = filepath.Dir(Path())
	for _, name := range []string{"dhd-webrtc.1.log", "dhd-webrtc.2.log", "dhd-webrtc.3.log", "dhd-webrtc.4.log"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Fatalf("expected rotated log %s: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "dhd-webrtc.5.log")); err == nil {
		t.Fatal("rotation must keep only dhd-webrtc.log and .1 through .4")
	}
}

func TestRecoverWritesPanicToLog(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	Init()
	t.Cleanup(Close)

	func() {
		defer Recover("unit-test")
		panic("mixer boom")
	}()

	data, err := os.ReadFile(Path())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "panic unit-test: mixer boom") {
		t.Fatalf("panic was not logged: %q", data)
	}
}
