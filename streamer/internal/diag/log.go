package diag

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime/debug"
	"sync"
)

var (
	mu        sync.Mutex
	file      *os.File
	crashFile *os.File
)

func logDir() string {
	return filepath.Join(os.TempDir(), "DarkHelpDesk-WebRTC")
}

// Init rolls the previous streamer log aside and writes diagnostics to the file only.
// windowsgui binaries have no console, so mirroring to os.Stderr would abort the
// MultiWriter before anything reached dhd-webrtc.log.
func Init() {
	dir := logDir()
	_ = os.MkdirAll(dir, 0o755)
	path := filepath.Join(dir, "dhd-webrtc.log")
	prev := filepath.Join(dir, "dhd-webrtc.prev.log")
	if _, err := os.Stat(path); err == nil {
		_ = os.Remove(prev)
		if err := os.Rename(path, prev); err != nil {
			_ = copyFile(path, prev)
		}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return
	}
	mu.Lock()
	if file != nil {
		_ = file.Close()
	}
	file = f
	mu.Unlock()
	log.SetOutput(f)
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	enableCrashOutput()
	Printf("log started path=%s", path)
}

func enableCrashOutput() {
	path := CrashPath()
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		Errorf("crash log open failed: %v", err)
		return
	}
	mu.Lock()
	if crashFile != nil {
		_ = crashFile.Close()
	}
	crashFile = f
	mu.Unlock()
	if err := debug.SetCrashOutput(f, debug.CrashOptions{}); err != nil {
		Errorf("crash output unavailable: %v", err)
		return
	}
	Printf("crash log path=%s", path)
}

func copyFile(src, dst string) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0o644)
}

func Printf(format string, args ...any) {
	log.Printf(format, args...)
}

func Errorf(format string, args ...any) {
	log.Printf("error: "+format, args...)
}

// Recover logs a panic from a streamer goroutine so windowsgui crashes still land in dhd-webrtc.log.
func Recover(scope string) {
	if rec := recover(); rec != nil {
		Errorf("panic %s: %v\n%s", scope, rec, debug.Stack())
	}
}

func Close() {
	mu.Lock()
	defer mu.Unlock()
	if file != nil {
		_ = file.Close()
		file = nil
	}
	if crashFile != nil {
		_ = crashFile.Close()
		crashFile = nil
	}
}

func Path() string {
	return filepath.Join(logDir(), "dhd-webrtc.log")
}

func PrevPath() string {
	return filepath.Join(logDir(), "dhd-webrtc.prev.log")
}

func CrashPath() string {
	return filepath.Join(logDir(), "dhd-webrtc-crash.log")
}

func HRESULT(op string, hr uintptr) string {
	return fmt.Sprintf("%s hr=0x%X", op, hr)
}
