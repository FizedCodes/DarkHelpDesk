//go:build !windows

package audio

import "darkhelpdesk/streamer/internal/mixer"

type stubCapturer struct {
	tick int
}

func openPlatform() (Capturer, error) { return &stubCapturer{}, nil }

func (s *stubCapturer) Refresh() ([]mixer.Session, []mixer.Mic, error) {
	return []mixer.Session{{PID: 100, Name: "stub-app", Volume: 80}}, []mixer.Mic{{ID: "default", Name: "Default Microphone"}}, nil
}

func (s *stubCapturer) SetApp(int, int, bool) error { return nil }

func (s *stubCapturer) ReadPCM(captureMic bool, _ string, _ int) ([]int16, error) {
	s.tick++
	pcm := make([]int16, 160)
	if captureMic {
		pcm[0] = 1200
	}
	return pcm, nil
}

func (s *stubCapturer) Close() {}
