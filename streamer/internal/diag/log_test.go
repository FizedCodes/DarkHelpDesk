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

	if _, ok := log.Writer().(*os.File); !ok {
		t.Fatalf("log output must be the file itself, got %T", log.Writer())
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
