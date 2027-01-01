package diag

import (
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime/debug"
	"sync"
)

const maxLogBytes = 10 << 20

var (
	mu        sync.Mutex
	file      *os.File
	crashFile *os.File
	rotator   *rotatingWriter
)

func logDir() string {
	return filepath.Join(os.TempDir(), "DarkHelpDesk-WebRTC")
}

type rotatingWriter struct {
	mu   sync.Mutex
	path string
	prev string
	file *os.File
	size int64
}

func (w *rotatingWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file == nil {
		return 0, io.ErrClosedPipe
	}
	if w.size+int64(len(p)) > maxLogBytes {
		_ = w.rotateLocked()
	}
	n, err := w.file.Write(p)
	w.size += int64(n)
	return n, err
}

func (w *rotatingWriter) rotateLocked() error {
	if w.file != nil {
		_ = w.file.Close()
		w.file = nil
	}
	rotateLogs(w.path)
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	w.file = f
	w.size = 0
	return nil
}

func (w *rotatingWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file == nil {
		return nil
	}
	err := w.file.Close()
	w.file = nil
	return err
}

// Init rolls the previous streamer log aside and writes diagnostics to the file only.
// windowsgui binaries have no console, so mirroring to os.Stderr would abort the
// MultiWriter before anything reached dhd-webrtc.log.
func Init() {
	dir := logDir()
	_ = os.MkdirAll(dir, 0o755)
	path := filepath.Join(dir, "dhd-webrtc.log")
	if _, err := os.Stat(path); err == nil {
		rotateLogs(path)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return
	}
	mu.Lock()
	if rotator != nil {
		_ = rotator.Close()
	}
	if file != nil {
		_ = file.Close()
	}
	file = f
	rotator = &rotatingWriter{path: path, file: f}
	mu.Unlock()
	log.SetOutput(rotator)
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
	if rotator != nil {
		_ = rotator.Close()
		rotator = nil
	}
	file = nil
	if crashFile != nil {
		_ = crashFile.Close()
		crashFile = nil
	}
}

func Path() string {
	return filepath.Join(logDir(), "dhd-webrtc.log")
}

func PrevPath() string {
	return filepath.Join(logDir(), "dhd-webrtc.1.log")
}

func rotateLogs(path string) {
	dir := filepath.Dir(path)
	_ = os.Remove(filepath.Join(dir, "dhd-webrtc.4.log"))
	for i := 3; i >= 1; i-- {
		from := filepath.Join(dir, fmt.Sprintf("dhd-webrtc.%d.log", i))
		to := filepath.Join(dir, fmt.Sprintf("dhd-webrtc.%d.log", i+1))
		if _, err := os.Stat(from); err == nil {
			_ = os.Rename(from, to)
		}
	}
	_ = os.Rename(path, filepath.Join(dir, "dhd-webrtc.1.log"))
}

func CrashPath() string {
	return filepath.Join(logDir(), "dhd-webrtc-crash.log")
}

func HRESULT(op string, hr uintptr) string {
	return fmt.Sprintf("%s hr=0x%X", op, hr)
}
