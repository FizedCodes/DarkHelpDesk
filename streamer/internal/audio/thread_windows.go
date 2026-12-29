//go:build windows

package audio

import (
	"runtime"
	"runtime/debug"
	"sync"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/mixer"
	"github.com/go-ole/go-ole"
)

type threadCapturer struct {
	inner   *wasapiCapturer
	capture chan func()
	other   chan func()
	once    sync.Once
}

func openPlatform() (Capturer, error) {
	ready := make(chan error, 1)
	tc := &threadCapturer{
		capture: make(chan func()),
		other:   make(chan func()),
	}
	go tc.loop(ready)
	if err := <-ready; err != nil {
		diag.Errorf("WASAPI audio thread failed: %v", err)
		return silentCapturer{}, nil
	}
	return tc, nil
}

func (t *threadCapturer) loop(ready chan error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	_ = ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED)
	defer ole.CoUninitialize()
	inner, err := openWASAPI()
	if err != nil {
		ready <- err
		return
	}
	t.inner = inner
	ready <- nil
	for {
		select {
		case fn, ok := <-t.capture:
			if !ok {
				return
			}
			fn()
			continue
		default:
		}
		select {
		case fn, ok := <-t.capture:
			if !ok {
				return
			}
			fn()
		case fn, ok := <-t.other:
			if !ok {
				return
			}
			fn()
		}
	}
}

func (t *threadCapturer) dispatch(queue chan func(), fn func()) {
	done := make(chan struct{})
	defer func() {
		if rec := recover(); rec != nil {
			diag.Errorf("audio dispatch panic: %v", rec)
		}
	}()
	queue <- func() {
		defer func() {
			if rec := recover(); rec != nil {
				diag.Errorf("audio thread panic: %v\n%s", rec, debug.Stack())
			}
			close(done)
		}()
		fn()
	}
	<-done
}

func (t *threadCapturer) Refresh() ([]mixer.Session, []mixer.Mic, error) {
	var sessions []mixer.Session
	var mics []mixer.Mic
	var err error
	t.dispatch(t.other, func() {
		if t.inner == nil {
			return
		}
		sessions, mics, err = t.inner.Refresh()
	})
	return sessions, mics, err
}

func (t *threadCapturer) Outputs() []mixer.Mic {
	var out []mixer.Mic
	t.dispatch(t.other, func() {
		if t.inner != nil {
			out = t.inner.Outputs()
		}
	})
	return out
}

func (t *threadCapturer) SetOutput(deviceID string) error {
	var err error
	t.dispatch(t.capture, func() {
		if t.inner == nil {
			return
		}
		err = t.inner.SetOutput(deviceID)
	})
	return err
}

func (t *threadCapturer) SetMicDevice(deviceID string) error {
	var err error
	t.dispatch(t.capture, func() {
		if t.inner == nil {
			return
		}
		err = t.inner.SetMicDevice(deviceID)
	})
	return err
}

func (t *threadCapturer) CloseMic() {
	t.dispatch(t.capture, func() {
		if t.inner != nil {
			t.inner.CloseMic()
		}
	})
}

func (t *threadCapturer) SetApp(pid int, volume int, muted bool) error {
	var err error
	t.dispatch(t.other, func() {
		if t.inner == nil {
			return
		}
		err = t.inner.SetApp(pid, volume, muted)
	})
	return err
}

func (t *threadCapturer) SetMicBoost(boost bool) {
	t.dispatch(t.other, func() {
		if t.inner != nil {
			t.inner.SetMicBoost(boost)
		}
	})
}

func (t *threadCapturer) SetVoiceFX(agc bool, duck bool) {
	t.dispatch(t.other, func() {
		if t.inner != nil {
			t.inner.SetVoiceFX(agc, duck)
		}
	})
}

func (t *threadCapturer) SetVoiceIsolation(enabled bool) {
	t.dispatch(t.other, func() {
		if t.inner != nil {
			t.inner.SetVoiceIsolation(enabled)
		}
	})
}

func (t *threadCapturer) SetVoiceIsolationMode(mode string) {
	t.dispatch(t.other, func() {
		if t.inner != nil {
			t.inner.SetVoiceIsolationMode(mode)
		}
	})
}

func (t *threadCapturer) Peaks() (int, int) {
	var desktop, mic int
	t.dispatch(t.other, func() {
		if t.inner != nil {
			desktop, mic = t.inner.Peaks()
		}
	})
	return desktop, mic
}

func (t *threadCapturer) DetectedMic() string {
	var name string
	t.dispatch(t.other, func() {
		if t.inner != nil {
			name = t.inner.DetectedMic()
		}
	})
	return name
}

func (t *threadCapturer) ReadPCM(captureMic bool, micDevice string, micVolume int, master int, muted bool) ([]int16, error) {
	var pcm []int16
	var err error
	t.dispatch(t.capture, func() {
		if t.inner == nil {
			return
		}
		pcm, err = t.inner.ReadPCM(captureMic, micDevice, micVolume, master, muted)
	})
	return pcm, err
}

func (t *threadCapturer) Close() {
	t.once.Do(func() {
		t.dispatch(t.capture, func() {
			if t.inner != nil {
				t.inner.Close()
			}
		})
		close(t.capture)
		close(t.other)
	})
}
