package diag

import (
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"sync"
)

var (
	mu   sync.Mutex
	file *os.File
)

// Init truncates the streamer log on launch and mirrors diagnostics to the file.
func Init() {
	dir := filepath.Join(os.TempDir(), "DarkHelpDesk-WebRTC")
	_ = os.MkdirAll(dir, 0o755)
	path := filepath.Join(dir, "dhd-webrtc.log")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		log.SetOutput(os.Stderr)
		log.Printf("log open failed: %v", err)
		return
	}
	mu.Lock()
	if file != nil {
		_ = file.Close()
	}
	file = f
	mu.Unlock()
	log.SetOutput(io.MultiWriter(os.Stderr, f))
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	Printf("log started path=%s", path)
}

func Printf(format string, args ...any) {
	log.Printf(format, args...)
}

func Errorf(format string, args ...any) {
	log.Printf("error: "+format, args...)
}

func Close() {
	mu.Lock()
	defer mu.Unlock()
	if file != nil {
		_ = file.Close()
		file = nil
	}
}

func Path() string {
	return filepath.Join(os.TempDir(), "DarkHelpDesk-WebRTC", "dhd-webrtc.log")
}

func HRESULT(op string, hr uintptr) string {
	return fmt.Sprintf("%s hr=0x%X", op, hr)
}
