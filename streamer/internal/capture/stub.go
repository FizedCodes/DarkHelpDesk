//go:build !windows

package capture

import (
	"fmt"
	"image"
	"image/color"

	"darkhelpdesk/streamer/internal/protocol"
)

type stubCapturer struct{}

func openPlatform() (Capturer, error) { return stubCapturer{}, nil }

func (stubCapturer) Monitors() []protocol.Monitor {
	return []protocol.Monitor{{ID: "monitor-1", Name: "stub", Width: 640, Height: 360, Primary: true}}
}

func (s stubCapturer) Capture(monitorID string) (Frame, error) {
	img := image.NewRGBA(image.Rect(0, 0, 640, 360))
	for y := 0; y < 360; y++ {
		for x := 0; x < 640; x++ {
			img.Set(x, y, color.RGBA{uint8(x), uint8(y), 80, 255})
		}
	}
	bgra := make([]byte, 640*360*4)
	for i := 0; i < 640*360; i++ {
		bgra[i*4+0] = img.Pix[i*4+2]
		bgra[i*4+1] = img.Pix[i*4+1]
		bgra[i*4+2] = img.Pix[i*4+0]
		bgra[i*4+3] = 255
	}
	_ = monitorID
	return Frame{Width: 640, Height: 360, BGRA: bgra, Dirty: true}, nil
}

func (s stubCapturer) CaptureMonitors(monitorID string) ([]MonitorFrame, error) {
	frame, err := s.Capture(monitorID)
	if err != nil {
		return nil, err
	}
	mons := s.Monitors()
	id := "monitor-1"
	if len(mons) > 0 {
		id = mons[0].ID
	}
	if monitorID != "" && monitorID != "all" {
		id = monitorID
	}
	return []MonitorFrame{{ID: id, Index: 0, Frame: frame}}, nil
}

func (stubCapturer) PrepareIndependentCapture() error { return nil }

func (s stubCapturer) CaptureMonitorIndex(index int) (MonitorFrame, error) {
	frames, err := s.CaptureMonitors("all")
	if err != nil {
		return MonitorFrame{}, err
	}
	for _, frame := range frames {
		if frame.Index == index {
			return frame, nil
		}
	}
	if len(frames) == 1 && index == 0 {
		return frames[0], nil
	}
	return MonitorFrame{}, fmt.Errorf("stub monitor %d unavailable", index)
}

func (stubCapturer) SetZeroCopy(bool) {}

func (stubCapturer) SetMonitorZeroCopy(int, bool) {}

func (stubCapturer) Close() {}

func Unavailable() error { return fmt.Errorf("windows capture is unavailable on this OS") }
