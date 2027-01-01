package mixer

import "sync"

type Session struct {
	PID         int
	Name        string
	Volume      int
	Muted       bool
	Output      string
	Exe         string
	MemberPIDs  []int
	AttachError string
}

type Mic struct {
	ID   string
	Name string
}

type State struct {
	mu             sync.Mutex
	Master         int
	Muted          bool
	CaptureMic     bool
	MicVolume      int
	MicDevice      string
	MicBoost       bool
	MicAGC         bool
	AutoDuck       bool
	VoiceIsolation bool
	IsolationMode  string
	SeparateMic    bool
	NoiseAwareAGC  bool
	MasterTouched  bool
	DetectedMic    string
	OutputDevice   string
	Sessions       []Session
	Mics           []Mic
	Outputs        []Mic
	Error          string
	DesktopPeak    int
	MicPeak        int
	AudioSentPps   int
}

// Snapshot is a lock-free copy of mixer state for broadcasts and fingerprints.
type Snapshot struct {
	Master         int
	Muted          bool
	CaptureMic     bool
	MicVolume      int
	MicDevice      string
	MicBoost       bool
	MicAGC         bool
	AutoDuck       bool
	VoiceIsolation bool
	IsolationMode  string
	SeparateMic    bool
	NoiseAwareAGC  bool
	MasterTouched  bool
	DetectedMic    string
	OutputDevice   string
	Sessions       []Session
	Mics           []Mic
	Outputs        []Mic
	Error          string
	DesktopPeak    int
	MicPeak        int
	AudioSentPps   int
}

func New() *State {
	return &State{Master: 60, MicVolume: 80, CaptureMic: true, MicAGC: true, AutoDuck: true, VoiceIsolation: true, IsolationMode: "light", MicDevice: "auto", OutputDevice: "auto"}
}

func (s *State) Snapshot() Snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Snapshot{
		Master:         s.Master,
		Muted:          s.Muted,
		CaptureMic:     s.CaptureMic,
		MicVolume:      s.MicVolume,
		MicDevice:      s.MicDevice,
		MicBoost:       s.MicBoost,
		MicAGC:         s.MicAGC,
		AutoDuck:       s.AutoDuck,
		VoiceIsolation: s.VoiceIsolation,
		IsolationMode:  s.IsolationMode,
		SeparateMic:    s.SeparateMic,
		NoiseAwareAGC:  s.NoiseAwareAGC,
		MasterTouched:  s.MasterTouched,
		DetectedMic:    s.DetectedMic,
		OutputDevice:   s.OutputDevice,
		Sessions:       append([]Session(nil), s.Sessions...),
		Mics:           append([]Mic(nil), s.Mics...),
		Outputs:        append([]Mic(nil), s.Outputs...),
		Error:          s.Error,
		DesktopPeak:    s.DesktopPeak,
		MicPeak:        s.MicPeak,
		AudioSentPps:   s.AudioSentPps,
	}
}

func (s *State) SetMaster(volume int, muted bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Master = clamp(volume)
	s.Muted = muted
	s.MasterTouched = true
}

func (s *State) SetMasterAuto(volume int, muted bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Master = clamp(volume)
	s.Muted = muted
}

func (s *State) SetPeaks(desktop, mic int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.DesktopPeak = desktop
	s.MicPeak = mic
}

func (s *State) SetAudioSentPps(pps int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if pps < 0 {
		pps = 0
	}
	s.AudioSentPps = pps
}

func (s *State) SetVoiceFX(agc, duck bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.MicAGC = agc
	s.AutoDuck = duck
}

func (s *State) SetVoiceIsolation(enabled bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.VoiceIsolation = enabled
}

func (s *State) SetSeparateMic(enabled bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.SeparateMic = enabled
}

func (s *State) SetNoiseAwareAGC(enabled bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.NoiseAwareAGC = enabled
}

func (s *State) SetVoiceIsolationMode(mode string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch mode {
	case "standard":
		s.IsolationMode = "standard"
	case "strong":
		s.IsolationMode = "strong"
	default:
		s.IsolationMode = "light"
	}
}

func (s *State) SetMic(enabled bool, volume int, device string) {
	s.mu.Lock()
	boost := s.MicBoost
	s.mu.Unlock()
	s.SetMicBoost(enabled, volume, device, boost)
}

func (s *State) SetMicBoost(enabled bool, volume int, device string, boost bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	wasCapture := s.CaptureMic
	s.CaptureMic = enabled
	s.MicBoost = boost
	if enabled && !wasCapture && !s.MasterTouched && s.Master >= 100 && !s.Muted {
		s.Master = 60
	}
	if volume > 0 {
		s.MicVolume = clampMic(volume, boost)
	} else if !boost && s.MicVolume > 100 {
		s.MicVolume = 100
	}
	if device != "" {
		s.MicDevice = device
	}
}

func (s *State) SetDetectedMic(name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.DetectedMic = name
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

func (s *State) SetAppAttachError(pid int, message string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.Sessions {
		if s.Sessions[i].PID == pid {
			s.Sessions[i].AttachError = message
			return
		}
	}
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
	prev := map[int]string{}
	for _, session := range s.Sessions {
		if session.AttachError != "" {
			prev[session.PID] = session.AttachError
		}
	}
	next := append([]Session(nil), sessions...)
	for i := range next {
		if next[i].AttachError == "" {
			next[i].AttachError = prev[next[i].PID]
		}
	}
	s.Sessions = next
	s.Mics = append([]Mic(nil), mics...)
	s.Outputs = append([]Mic(nil), outputs...)
}

func clamp(v int) int {
	return clampMic(v, false)
}

func clampMic(v int, boost bool) int {
	if v < 0 {
		return 0
	}
	limit := 100
	if boost {
		limit = 300
	}
	if v > limit {
		return limit
	}
	return v
}
