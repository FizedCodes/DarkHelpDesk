//go:build !windows

package audio

import "darkhelpdesk/streamer/internal/mixer"

type stubCapturer struct {
	tick    int
	micOpen bool
}

func openPlatform() (Capturer, error) { return &stubCapturer{}, nil }

func (s *stubCapturer) Refresh() ([]mixer.Session, []mixer.Mic, error) {
	return []mixer.Session{{PID: 100, Name: "stub-app", Volume: 80}}, []mixer.Mic{{ID: "default", Name: "Default Microphone"}}, nil
}

func (s *stubCapturer) Outputs() []mixer.Mic {
	return []mixer.Mic{{ID: "default", Name: "Default Output"}}
}
func (s *stubCapturer) SetOutput(string) error       { return nil }
func (s *stubCapturer) SetMicDevice(string) error    { s.micOpen = true; return nil }
func (s *stubCapturer) SetApp(int, int, bool) error  { return nil }
func (s *stubCapturer) SetMicBoost(bool)             {}
func (s *stubCapturer) SetVoiceFX(bool, bool)        {}
func (s *stubCapturer) SetVoiceIsolation(bool)       {}
func (s *stubCapturer) SetVoiceIsolationMode(string) {}
func (s *stubCapturer) SetNoiseAwareAGC(bool)        {}
func (s *stubCapturer) Peaks() (int, int)            { return 800, 0 }
func (s *stubCapturer) DetectedMic() string          { return "Default Microphone" }

func (s *stubCapturer) ReadPCM(captureMic bool, _ string, micVolume int, master int, muted bool) ([]int16, error) {
	s.tick++
	desktop := make([]int16, 48000/50*2)
	desktop[0] = 800
	mic := make([]int16, len(desktop))
	if captureMic {
		mic[0] = 1200
		return MixDesktopAndMic(desktop, mic, master, muted, micVolume), nil
	}
	return ApplyDesktopGain(desktop, master, muted), nil
}

func (s *stubCapturer) SetCaptureMic(on bool) { s.micOpen = on }

func (s *stubCapturer) MicCapturing() bool { return s.micOpen }

func (s *stubCapturer) CloseMic() { s.micOpen = false }

func (s *stubCapturer) ReadPCMChunks(captureMic bool, micDevice string, micVolume int, master int, muted bool) ([][]int16, error) {
	pcm, err := s.ReadPCM(captureMic, micDevice, micVolume, master, muted)
	if err != nil {
		return nil, err
	}
	return [][]int16{pcm}, nil
}

func (s *stubCapturer) ReadSplitChunks(captureMic bool, _ string, micVolume int, master int, muted bool) ([]SplitChunk, error) {
	s.tick++
	desktop := make([]int16, 48000/50*2)
	desktop[0] = 800
	mic := make([]int16, len(desktop))
	if captureMic {
		mic[0] = int16(float64(1200) * float64(MicGain(micVolume, micVolume > 100)))
	}
	return []SplitChunk{{Desktop: ApplyDesktopGain(desktop, master, muted), Mic: mic}}, nil
}

func (s *stubCapturer) Close() {}

func (s *stubCapturer) AudioCounters() (int, int, int) { return 0, 0, 0 }
