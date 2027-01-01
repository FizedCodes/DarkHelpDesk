package capture

import "darkhelpdesk/streamer/internal/protocol"

// GPUSurface is a captured desktop texture that stayed on the GPU. Pointers are
// ID3D11Texture2D / device / context values owned by the capturer until the next
// capture of the same monitor. Zero means the frame is CPU-only.
type GPUSurface struct {
	Texture uintptr
	Device  uintptr
	Context uintptr
	Width   int
	Height  int
}

// Valid reports whether the surface can be fed to a D3D11-aware encoder.
func (s GPUSurface) Valid() bool {
	return s.Texture != 0 && s.Device != 0 && s.Width >= 2 && s.Height >= 2
}

type Frame struct {
	Width         int
	Height        int
	BGRA          []byte
	X             int
	Y             int
	Dirty         bool
	AdapterLUID   uint64
	AdapterVendor uint32
	GPU           GPUSurface
	WaitNs        int64
}

// ActiveCaptureNs removes time spent waiting for the next DXGI frame.
func ActiveCaptureNs(totalNs, waitNs int64) int64 {
	if totalNs < 0 {
		totalNs = 0
	}
	if waitNs <= 0 {
		return totalNs
	}
	if waitNs >= totalNs {
		return 0
	}
	return totalNs - waitNs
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

// IndependentCapturer captures one display without waiting on the others.
// Parallel monitor pipelines use this when the flag is on.
type IndependentCapturer interface {
	PrepareIndependentCapture() error
	CaptureMonitorIndex(index int) (MonitorFrame, error)
}

// CaptureMonitorIndex captures one monitor. Capturers that implement
// IndependentCapturer run without the all-monitor serial loop.
func CaptureMonitorIndex(cap Capturer, index int) (MonitorFrame, error) {
	if cap == nil {
		return MonitorFrame{}, errString("capturer unavailable")
	}
	if independent, ok := cap.(IndependentCapturer); ok {
		return independent.CaptureMonitorIndex(index)
	}
	mons := cap.Monitors()
	id := "all"
	if index >= 0 && index < len(mons) {
		id = mons[index].ID
	}
	frames, err := cap.CaptureMonitors(id)
	if err != nil {
		return MonitorFrame{}, err
	}
	for _, frame := range frames {
		if frame.Index == index {
			return frame, nil
		}
	}
	if len(frames) == 1 {
		return frames[0], nil
	}
	return MonitorFrame{}, errString("monitor not captured")
}

type errString string

func (e errString) Error() string { return string(e) }

func Open() (Capturer, error) {
	return openPlatform()
}

// ZeroCopySetter is implemented by capturers that can keep frames on the GPU.
type ZeroCopySetter interface {
	SetZeroCopy(bool)
}

// SetZeroCopy asks the capturer to keep desktop textures on the GPU when it can.
func SetZeroCopy(cap Capturer, enabled bool) {
	if setter, ok := cap.(ZeroCopySetter); ok {
		setter.SetZeroCopy(enabled)
	}
}

// MonitorReadbackSetter forces one monitor back onto CPU readback.
type MonitorReadbackSetter interface {
	SetMonitorZeroCopy(index int, enabled bool)
}

// SetMonitorZeroCopy disables GPU-only capture for one monitor after a zero-copy failure.
func SetMonitorZeroCopy(cap Capturer, index int, enabled bool) {
	if setter, ok := cap.(MonitorReadbackSetter); ok {
		setter.SetMonitorZeroCopy(index, enabled)
	}
}

func monitorIndexByID(mons []protocol.Monitor, id string) int {
	for i, mon := range mons {
		if mon.ID == id {
			return i
		}
	}
	return 0
}
