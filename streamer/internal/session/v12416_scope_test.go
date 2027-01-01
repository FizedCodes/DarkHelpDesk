package session

import (
	"testing"

	"darkhelpdesk/streamer/internal/capture"
	"darkhelpdesk/streamer/internal/protocol"
)

type scopeCapturer struct {
	scope string
}

func (c *scopeCapturer) Monitors() []protocol.Monitor {
	return []protocol.Monitor{
		{ID: "monitor-1", Name: "Laptop", Width: 1920, Height: 1080, Primary: true},
		{ID: "monitor-2", Name: "External", Width: 1920, Height: 1080},
	}
}
func (c *scopeCapturer) Capture(string) (capture.Frame, error) { return capture.Frame{}, nil }
func (c *scopeCapturer) CaptureMonitors(string) ([]capture.MonitorFrame, error) {
	return nil, nil
}
func (c *scopeCapturer) Close() {}
func (c *scopeCapturer) SetCaptureScope(monitorID string) {
	if monitorID == "" {
		monitorID = "all"
	}
	c.scope = monitorID
}
func (c *scopeCapturer) Path() string {
	if c.scope != "" && c.scope != "all" {
		return "capture=dxgi-single"
	}
	return "capture=dxgi-multi"
}

func TestConfigMonitorToggleReachesCaptureScope(t *testing.T) {
	cap := &scopeCapturer{scope: "all"}
	srv := &Server{cap: cap, opt: Options{Monitor: "all"}}
	srv.handleMessage(nil, protocol.Message{Type: "config", Monitor: "monitor-2"})
	if srv.opt.Monitor != "monitor-2" {
		t.Fatalf("monitor = %q", srv.opt.Monitor)
	}
	if cap.scope != "monitor-2" {
		t.Fatalf("capture scope = %q", cap.scope)
	}
	if got := srv.CapturePath(); got != "capture=dxgi-single" {
		t.Fatalf("capture path = %q", got)
	}
	srv.handleMessage(nil, protocol.Message{Type: "config", Monitor: "all"})
	if cap.scope != "all" {
		t.Fatalf("dual scope = %q", cap.scope)
	}
	if got := srv.CapturePath(); got != "capture=dxgi-multi" {
		t.Fatalf("dual capture path = %q", got)
	}
}
