//go:build windows

package audio

import (
	"runtime"
	"runtime/debug"
	"sync"
	"time"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/mixer"
	"github.com/go-ole/go-ole"
	"golang.org/x/sys/windows"
)

type tickSettings struct {
	boost     bool
	agc       bool
	duck      bool
	isolation bool
	mode       string
	noiseAware bool
}

type threadCapturer struct {
	inner     *wasapiCapturer
	capture   chan func()
	other     chan func()
	once      sync.Once
	wake      windows.Handle
	settings  tickSettings
	settingMu sync.Mutex
	peakMu    sync.Mutex
	desktopPk int
	micPk     int
	detected  string
	stats     *CaptureStats
}

func openPlatform() (Capturer, error) {
	ready := make(chan error, 1)
	wake, err := newCaptureEvent()
	if err != nil {
		wake = 0
	}
	tc := &threadCapturer{
		capture: make(chan func(), 8),
		other:   make(chan func(), 8),
		wake:    wake,
		settings: tickSettings{
			agc:       true,
			duck:      true,
			isolation: true,
			mode:      DefaultIsolationMode(),
		},
	}
	go tc.loop(ready)
	if err := <-ready; err != nil {
		diag.Errorf("WASAPI audio thread failed: %v", err)
		return silentCapturer{}, nil
	}
	go tc.meterLoop()
	return tc, nil
}

func (t *threadCapturer) loop(ready chan error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	_ = ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED)
	defer ole.CoUninitialize()
	mmcss, mmcssErr := enableProAudioMMCSS()
	if mmcssErr != nil {
		diag.Printf("MMCSS Pro Audio unavailable: %v", mmcssErr)
	}
	defer revertMMCSS(mmcss)
	inner, err := openWASAPI()
	if err != nil {
		ready <- err
		return
	}
	t.inner = inner
	t.stats = inner.CaptureStats()
	ready <- nil
	for {
		t.runCaptureJobs()
		if t.inner == nil {
			return
		}
		handles := t.inner.captureEventHandles(t.wake)
		if len(handles) == 0 {
			time.Sleep(5 * time.Millisecond)
		} else {
			waitCaptureEvents(handles, 8)
		}
		t.inner.PumpCapture()
		t.cachePeaks()
	}
}

func (t *threadCapturer) meterLoop() {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	_ = ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED)
	defer ole.CoUninitialize()
	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case fn, ok := <-t.other:
			if !ok {
				return
			}
			fn()
		case <-ticker.C:
			if t.inner != nil {
				peaks := t.inner.AutoMicPeaks()
				if len(peaks) > 0 {
					t.dispatch(t.capture, func() {
						if t.inner != nil {
							t.inner.ApplyAutoMicPeaks(peaks)
						}
					})
				}
				t.peakMu.Lock()
				t.detected = t.inner.DetectedMic()
				t.peakMu.Unlock()
			}
		}
	}
}

func (t *threadCapturer) runCaptureJobs() {
	for {
		select {
		case fn, ok := <-t.capture:
			if !ok {
				if t.inner != nil {
					t.inner.Close()
					t.inner = nil
				}
				return
			}
			fn()
		default:
			return
		}
	}
}

func (t *threadCapturer) cachePeaks() {
	if t.inner == nil {
		return
	}
	desktop, mic := t.inner.Peaks()
	t.peakMu.Lock()
	t.desktopPk, t.micPk = desktop, mic
	t.peakMu.Unlock()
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
	if queue == t.capture && t.wake != 0 {
		_ = windows.SetEvent(t.wake)
	}
	<-done
}

func (t *threadCapturer) applyPendingSettings() {
	if t.inner == nil {
		return
	}
	t.settingMu.Lock()
	settings := t.settings
	t.settingMu.Unlock()
	t.inner.ApplyTickSettings(settings.boost, settings.agc, settings.duck, settings.isolation, settings.mode)
	t.inner.SetNoiseAwareAGC(settings.noiseAware)
}

func (t *threadCapturer) Refresh() ([]mixer.Session, []mixer.Mic, error) {
	var sessions []mixer.Session
	var mics []mixer.Mic
	var err error
	t.dispatch(t.other, func() {
		if t.inner == nil {
			return
		}
		sessions, mics, err = t.inner.RefreshMeter()
	})
	return sessions, mics, err
}

func (t *threadCapturer) Outputs() []mixer.Mic {
	var out []mixer.Mic
	t.dispatch(t.other, func() {
		if t.inner != nil {
			out = t.inner.OutputsMeter()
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

func (t *threadCapturer) MicCapturing() bool {
	on := false
	t.dispatch(t.capture, func() {
		if t.inner != nil {
			on = t.inner.MicCapturing()
		}
	})
	return on
}

func (t *threadCapturer) SetCaptureMic(on bool) {
	t.dispatch(t.capture, func() {
		if t.inner != nil {
			t.inner.SetCaptureMic(on)
		}
	})
}

func (t *threadCapturer) SetApp(pid int, volume int, muted bool) error {
	var err error
	t.dispatch(t.capture, func() {
		if t.inner == nil {
			return
		}
		err = t.inner.SetApp(pid, volume, muted)
	})
	return err
}

func (t *threadCapturer) SetMicBoost(boost bool) {
	t.settingMu.Lock()
	t.settings.boost = boost
	t.settingMu.Unlock()
}

func (t *threadCapturer) SetVoiceFX(agc bool, duck bool) {
	t.settingMu.Lock()
	t.settings.agc = agc
	t.settings.duck = duck
	t.settingMu.Unlock()
}

func (t *threadCapturer) SetVoiceIsolation(enabled bool) {
	t.settingMu.Lock()
	t.settings.isolation = enabled
	t.settingMu.Unlock()
}

func (t *threadCapturer) SetVoiceIsolationMode(mode string) {
	t.settingMu.Lock()
	t.settings.mode = mode
	t.settingMu.Unlock()
}

func (t *threadCapturer) SetNoiseAwareAGC(enabled bool) {
	t.settingMu.Lock()
	t.settings.noiseAware = enabled
	t.settingMu.Unlock()
}

func (t *threadCapturer) Peaks() (int, int) {
	t.peakMu.Lock()
	defer t.peakMu.Unlock()
	return t.desktopPk, t.micPk
}

func (t *threadCapturer) DetectedMic() string {
	t.peakMu.Lock()
	defer t.peakMu.Unlock()
	if t.detected != "" {
		return t.detected
	}
	return ""
}

func (t *threadCapturer) ReadPCM(captureMic bool, micDevice string, micVolume int, master int, muted bool) ([]int16, error) {
	chunks, err := t.ReadPCMChunks(captureMic, micDevice, micVolume, master, muted)
	if err != nil || len(chunks) == 0 {
		return nil, err
	}
	return chunks[0], nil
}

func (t *threadCapturer) ReadSplitChunks(captureMic bool, micDevice string, micVolume int, master int, muted bool) ([]SplitChunk, error) {
	var chunks []SplitChunk
	var err error
	t.dispatch(t.capture, func() {
		if t.inner == nil {
			return
		}
		t.applyPendingSettings()
		chunks, err = t.inner.ReadSplitChunks(captureMic, micDevice, micVolume, master, muted)
	})
	t.cachePeaks()
	return chunks, err
}

func (t *threadCapturer) ReadPCMChunks(captureMic bool, micDevice string, micVolume int, master int, muted bool) ([][]int16, error) {
	var chunks [][]int16
	var err error
	t.dispatch(t.capture, func() {
		if t.inner == nil {
			return
		}
		t.applyPendingSettings()
		chunks, err = t.inner.ReadPCMChunks(captureMic, micDevice, micVolume, master, muted)
	})
	t.cachePeaks()
	return chunks, err
}

func (t *threadCapturer) CaptureStats() *CaptureStats {
	if t.stats != nil {
		return t.stats
	}
	if t.inner != nil {
		return t.inner.CaptureStats()
	}
	return nil
}

func (t *threadCapturer) AudioCounters() (int, int, int) {
	var underruns, concealed, bufferMs int
	t.dispatch(t.capture, func() {
		if t.inner != nil {
			underruns, concealed, bufferMs = t.inner.AudioCounters()
		}
	})
	return underruns, concealed, bufferMs
}

func (t *threadCapturer) Close() {
	t.once.Do(func() {
		t.dispatch(t.capture, func() {
			if t.inner != nil {
				t.inner.Close()
				t.inner = nil
			}
		})
		close(t.capture)
		close(t.other)
		if t.wake != 0 {
			windows.CloseHandle(t.wake)
			t.wake = 0
		}
	})
}
