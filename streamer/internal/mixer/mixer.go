package mixer

import "sync"

type Session struct {
	PID    int
	Name   string
	Volume int
	Muted  bool
	Output string
}

type Mic struct {
	ID   string
	Name string
}

type State struct {
	mu           sync.Mutex
	Master       int
	Muted        bool
	CaptureMic   bool
	MicVolume    int
	MicDevice    string
	OutputDevice string
	Sessions     []Session
	Mics         []Mic
	Outputs      []Mic
	Error        string
}

func New() *State {
	return &State{Master: 100, MicVolume: 80, CaptureMic: false, MicDevice: "auto", OutputDevice: "auto"}
}

func (s *State) Snapshot() State {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := State{
		Master:       s.Master,
		Muted:        s.Muted,
		CaptureMic:   s.CaptureMic,
		MicVolume:    s.MicVolume,
		MicDevice:    s.MicDevice,
		OutputDevice: s.OutputDevice,
		Sessions:     append([]Session(nil), s.Sessions...),
		Mics:         append([]Mic(nil), s.Mics...),
		Outputs:      append([]Mic(nil), s.Outputs...),
		Error:        s.Error,
	}
	return out
}

func (s *State) SetMaster(volume int, muted bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Master = clamp(volume)
	s.Muted = muted
}

func (s *State) SetMic(enabled bool, volume int, device string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.CaptureMic = enabled
	if volume > 0 {
		s.MicVolume = clamp(volume)
	}
	if device != "" {
		s.MicDevice = device
	}
}

func (s *State) SetOutput(deviceID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if deviceID != "" {
		s.OutputDevice = deviceID
	}
}

func (s *State) SetError(message string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Error = message
}

func (s *State) ClearError() {
	s.SetError("")
}

func (s *State) SetApp(pid int, volume int, muted bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Sessions {
		if s.Sessions[i].PID == pid {
			s.Sessions[i].Volume = clamp(volume)
			s.Sessions[i].Muted = muted
			return
		}
	}
}

func (s *State) ReplaceSessions(sessions []Session, mics []Mic) {
	s.mu.Lock()
	outputs := append([]Mic(nil), s.Outputs...)
	s.mu.Unlock()
	s.ReplaceDevices(sessions, mics, outputs)
}

func (s *State) ReplaceDevices(sessions []Session, mics []Mic, outputs []Mic) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Sessions = append([]Session(nil), sessions...)
	s.Mics = append([]Mic(nil), mics...)
	s.Outputs = append([]Mic(nil), outputs...)
}

func clamp(v int) int {
	if v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}
