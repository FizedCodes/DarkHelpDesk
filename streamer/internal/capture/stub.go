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

func (stubCapturer) Capture(string) (Frame, error) {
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
	return Frame{Width: 640, Height: 360, BGRA: bgra}, nil
}

func (stubCapturer) Close() {}

func Unavailable() error { return fmt.Errorf("windows capture is unavailable on this OS") }
