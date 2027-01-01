package log

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	maxBytes = 1 << 20
	keep     = 3
)

// Logger writes rotated lines to agent.log.
type Logger struct {
	mu   sync.Mutex
	path string
}

func Open(path string) (*Logger, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	return &Logger{path: path}, nil
}

func (l *Logger) Printf(format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	_ = l.rotateIfNeeded()
	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = fmt.Fprintf(f, "%s %s\n", time.Now().UTC().Format(time.RFC3339), fmt.Sprintf(format, args...))
}

func (l *Logger) rotateIfNeeded() error {
	info, err := os.Stat(l.path)
	if err != nil || info.Size() < maxBytes {
		return err
	}
	for i := keep; i >= 1; i-- {
		src := l.path
		if i > 1 {
			src = fmt.Sprintf("%s.%d", l.path, i-1)
		}
		dst := fmt.Sprintf("%s.%d", l.path, i)
		_ = os.Remove(dst)
		_ = os.Rename(src, dst)
	}
	return nil
}
