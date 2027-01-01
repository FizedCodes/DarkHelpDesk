//go:build windows

package audio

import (
	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/mixer"
	"github.com/moutend/go-wca/pkg/wca"
)

func (c *wasapiCapturer) ensureMeterEnum() error {
	if c.meterEnum != nil {
		return nil
	}
	return wca.CoCreateInstance(wca.CLSID_MMDeviceEnumerator, 0, wca.CLSCTX_ALL, wca.IID_IMMDeviceEnumerator, &c.meterEnum)
}

func (c *wasapiCapturer) RefreshMeter() ([]mixer.Session, []mixer.Mic, error) {
	if err := c.ensureMeterEnum(); err != nil {
		return c.Refresh()
	}
	sessions, _ := listSessionsOn(c.meterEnum)
	mics, _ := listMicsOn(c.meterEnum)
	return sessions, mics, nil
}

func (c *wasapiCapturer) OutputsMeter() []mixer.Mic {
	if err := c.ensureMeterEnum(); err != nil {
		return c.Outputs()
	}
	return listOutputsOn(c.meterEnum)
}

func (c *wasapiCapturer) AutoMicPeaks() []MicPeak {
	if err := c.ensureMeterEnum(); err != nil {
		return nil
	}
	c.mu.Lock()
	auto := c.captureMicOn && (c.micDevice == "" || c.micDevice == "auto")
	c.mu.Unlock()
	if !auto {
		return nil
	}
	return c.capturePeaksOn(c.meterEnum)
}

func (c *wasapiCapturer) ApplyAutoMicPeaks(peaks []MicPeak) {
	if len(peaks) == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.applyAutoMicPeaks(peaks)
}

func (c *wasapiCapturer) capturePeaksOn(enum *wca.IMMDeviceEnumerator) []MicPeak {
	mics, err := listMicsOn(enum)
	if err != nil {
		return nil
	}
	out := make([]MicPeak, 0, len(mics))
	for _, mic := range mics {
		peak, err := endpointPeakOn(enum, mic.ID)
		if err != nil {
			continue
		}
		out = append(out, MicPeak{ID: mic.ID, Name: mic.Name, Peak: peak})
	}
	return out
}

func (c *wasapiCapturer) applyAutoMicPeaks(peaks []MicPeak) {
	micDevice := c.micDevice
	if micDevice != "" && micDevice != "auto" {
		c.detectedMic = ""
		c.micDetect = MicDetectState{}
		c.autoMicLock = false
		return
	}
	currentPeak := float32(0)
	for _, peak := range peaks {
		if peak.ID == c.lastMicID {
			currentPeak = peak.Peak
			if c.detectedMic == "" {
				c.detectedMic = peak.Name
			}
			break
		}
	}
	if c.autoMicLock && c.micOpen {
		c.cachedDetected = c.detectedMic
		return
	}
	nextID, nextName, state := SelectActiveMic(c.lastMicID, currentPeak, peaks, c.micDetect)
	c.micDetect = state
	if nextID == "" {
		c.cachedDetected = c.detectedMic
		return
	}
	if err := c.openMic(nextID); err != nil {
		diag.Errorf("auto mic switch failed device=%s: %v", nextID, err)
		return
	}
	c.detectedMic = nextName
	c.cachedDetected = nextName
	c.autoMicLock = true
	diag.Printf("auto mic switched device=%s name=%s", nextID, nextName)
}

func (c *wasapiCapturer) PumpCapture() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.followDefaultDevices(c.micDevice)
	c.drainCaptureLocked()
	c.recoverDesktopLocked()
	c.recoverMicLocked()
}
