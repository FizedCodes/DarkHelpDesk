package tunnel

import (
	"os/exec"
	"sync"
	"time"
)

// Leg is one reverse tunnel. Killing it does not touch any other leg.
type Leg struct {
	Name string

	mu        sync.Mutex
	cmd       *exec.Cmd
	Failures  int
	NextRetry time.Time
}

func (l *Leg) Alive() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.cmd != nil && l.cmd.Process != nil && l.cmd.ProcessState == nil
}

func (l *Leg) Start(cmd *exec.Cmd) error {
	l.Kill()
	if err := cmd.Start(); err != nil {
		return err
	}
	l.mu.Lock()
	l.cmd = cmd
	l.mu.Unlock()
	go func() {
		_ = cmd.Wait()
		l.mu.Lock()
		if l.cmd == cmd {
			l.cmd = nil
		}
		l.mu.Unlock()
	}()
	return nil
}

func (l *Leg) Kill() {
	l.mu.Lock()
	cmd := l.cmd
	l.cmd = nil
	l.mu.Unlock()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

func (l *Leg) NoteFailure(now time.Time) time.Duration {
	l.Failures++
	delay := Backoff(l.Failures)
	l.NextRetry = now.Add(delay)
	return delay
}

func (l *Leg) NoteUp() {
	l.Failures = 0
	l.NextRetry = time.Time{}
}
