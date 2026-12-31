package audio

import "sync"

// MicSwitch serializes mic device changes against the audio loop.
type MicSwitch struct {
	mu         sync.Mutex
	generation uint64
	device     string
	capture    bool
}

func NewMicSwitch() *MicSwitch {
	return &MicSwitch{device: "auto", capture: true}
}

func (s *MicSwitch) Snapshot() (device string, capture bool, generation uint64) {
	if s == nil {
		return "auto", true, 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.device, s.capture, s.generation
}

// Apply records a user mic selection. A later stale snapshot cannot overwrite it.
func (s *MicSwitch) Apply(device string, capture bool) uint64 {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if device == "" {
		device = s.device
	}
	s.device = device
	s.capture = capture
	s.generation++
	return s.generation
}

// AcceptSnapshot reports whether a mixer snapshot is still current.
func (s *MicSwitch) AcceptSnapshot(generation uint64) bool {
	if s == nil {
		return true
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return generation == s.generation
}
