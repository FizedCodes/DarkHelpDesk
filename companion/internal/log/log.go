package log

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"

	"darkhelpdesk/companion/internal/config"
)

var (
	mu   sync.Mutex
	file *os.File
)

type Entry struct {
	Time    string         `json:"time"`
	Level   string         `json:"level"`
	Message string         `json:"message"`
	Fields  map[string]any `json:"fields,omitempty"`
}

func Init() error {
	dir := config.LogDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	path := filepath.Join(dir, "dc2.log")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	mu.Lock()
	if file != nil {
		_ = file.Close()
	}
	file = f
	mu.Unlock()
	Info("log started", map[string]any{"path": path})
	return nil
}

func Path() string {
	return filepath.Join(config.LogDir(), "dc2.log")
}

func Info(message string, fields map[string]any)  { write("info", message, fields) }
func Warn(message string, fields map[string]any)  { write("warn", message, fields) }
func Error(message string, fields map[string]any) { write("error", message, fields) }

func write(level, message string, fields map[string]any) {
	entry := Entry{
		Time:    time.Now().UTC().Format(time.RFC3339Nano),
		Level:   level,
		Message: message,
		Fields:  fields,
	}
	raw, err := json.Marshal(entry)
	if err != nil {
		return
	}
	mu.Lock()
	defer mu.Unlock()
	if file != nil {
		_, _ = file.Write(append(raw, '\n'))
	}
}

func Close() {
	mu.Lock()
	defer mu.Unlock()
	if file != nil {
		_ = file.Close()
		file = nil
	}
}
