package capture

import "darkhelpdesk/streamer/internal/protocol"

type Frame struct {
	Width         int
	Height        int
	BGRA          []byte
	X             int
	Y             int
	Dirty         bool
	GPUTexture    uintptr
	GPUDevice     uintptr
	AdapterLUID   uint64
	AdapterVendor uint32
}

// MonitorFrame is one independently captured display.
type MonitorFrame struct {
	ID    string
	Index int
	Frame Frame
}

type Capturer interface {
	Monitors() []protocol.Monitor
	Capture(monitorID string) (Frame, error)
	CaptureMonitors(monitorID string) ([]MonitorFrame, error)
	Close()
}

func Open() (Capturer, error) {
	return openPlatform()
}

func monitorIndexByID(mons []protocol.Monitor, id string) int {
	for i, mon := range mons {
		if mon.ID == id {
			return i
		}
	}
	return 0
}
