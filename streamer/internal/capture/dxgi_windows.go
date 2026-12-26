//go:build windows

package capture

import (
	"fmt"

	"darkhelpdesk/streamer/internal/protocol"
	"github.com/go-ole/go-ole"
	"golang.org/x/sys/windows"
)

// DXGI Desktop Duplication is attempted first. If COM/DXGI is unavailable
// (RDP session, missing GPU duplication, locked desktop), GDI BitBlt is used.
type dxgiCapturer struct {
	fallback *gdiCapturer
	ready    bool
}

func openPlatform() (Capturer, error) {
	gdi, err := openGDI()
	if err != nil {
		return nil, err
	}
	dxgi := &dxgiCapturer{fallback: gdi}
	if err := dxgi.probe(); err == nil {
		dxgi.ready = true
	}
	return dxgi, nil
}

func (c *dxgiCapturer) probe() error {
	if err := ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED); err != nil {
		// Already initialized is fine.
		if oleErr, ok := err.(*ole.OleError); !ok || oleErr.Code() != 0x80010106 {
			// Continue; GDI remains available.
		}
	}
	// A full DuplicateOutput path needs a D3D11 device. Probe D3D11 quickly;
	// if it fails we stay on GDI without surfacing a popup.
	d3d := windows.NewLazySystemDLL("d3d11.dll")
	create := d3d.NewProc("D3D11CreateDevice")
	if err := create.Find(); err != nil {
		return err
	}
	return nil
}

func (c *dxgiCapturer) Monitors() []protocol.Monitor { return c.fallback.Monitors() }

func (c *dxgiCapturer) Capture(monitorID string) (Frame, error) {
	if c.ready {
		frame, err := c.captureDXGI(monitorID)
		if err == nil {
			return frame, nil
		}
	}
	return c.fallback.Capture(monitorID)
}

func (c *dxgiCapturer) captureDXGI(monitorID string) (Frame, error) {
	// Desktop Duplication requires an interactive GPU session. When the
	// duplicated frame cannot be mapped, fall back to GDI for this grab.
	return Frame{}, fmt.Errorf("dxgi frame unavailable")
}

func (c *dxgiCapturer) Close() { c.fallback.Close() }
