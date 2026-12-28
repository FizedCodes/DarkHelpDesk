package capture

import "darkhelpdesk/streamer/internal/protocol"

type Frame struct {
	Width  int
	Height int
	BGRA   []byte
	X      int
	Y      int
}

type Capturer interface {
	Monitors() []protocol.Monitor
	Capture(monitorID string) (Frame, error)
	Close()
}

func Open() (Capturer, error) {
	return openPlatform()
}
