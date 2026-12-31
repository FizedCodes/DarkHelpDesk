package session

import (
	"net"
	"sync"
	"testing"
	"time"

	"darkhelpdesk/streamer/internal/capture"
	"darkhelpdesk/streamer/internal/encode"
	"darkhelpdesk/streamer/internal/protocol"
)

type fpsRecorder struct {
	mu     sync.Mutex
	fps    int
	scale  float64
	frames int
}

func (e *fpsRecorder) Encode(int, int, []byte, int) (encode.Encoded, error) {
	e.mu.Lock()
	e.frames++
	e.mu.Unlock()
	return encode.Encoded{Codec: "h264", Bytes: []byte{0, 0, 0, 1, 0x65, 1}, Width: 64, Height: 64}, nil
}
func (e *fpsRecorder) RequestKeyframe() {}
func (e *fpsRecorder) Codec() string    { return "h264" }
func (e *fpsRecorder) Close()           {}
func (e *fpsRecorder) SetFPS(fps int) {
	e.mu.Lock()
	e.fps = fps
	e.mu.Unlock()
}
func (e *fpsRecorder) SetBitrateScale(scale float64) {
	e.mu.Lock()
	e.scale = scale
	e.mu.Unlock()
}
func (e *fpsRecorder) snapshot() (int, float64, int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.fps, e.scale, e.frames
}

type oneMonitorCapture struct{}

func (oneMonitorCapture) Monitors() []protocol.Monitor {
	return []protocol.Monitor{{ID: "monitor-1", Name: "A", Width: 64, Height: 64, Primary: true}}
}
func (oneMonitorCapture) Capture(string) (capture.Frame, error) {
	return capture.Frame{Width: 64, Height: 64, BGRA: make([]byte, 64*64*4), Dirty: true, AdapterLUID: 0x11790}, nil
}
func (c oneMonitorCapture) CaptureMonitors(string) ([]capture.MonitorFrame, error) {
	frame, err := c.Capture("monitor-1")
	if err != nil {
		return nil, err
	}
	return []capture.MonitorFrame{{ID: "monitor-1", Index: 0, Frame: frame}}, nil
}
func (oneMonitorCapture) Close() {}

func TestConfigSixtyConfiguresEncoderAtSixty(t *testing.T) {
	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 30, Quality: 6, Monitor: "all"})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	if srv.cap != nil {
		srv.cap.Close()
	}
	if srv.enc != nil {
		srv.enc.Close()
	}
	enc := &fpsRecorder{}
	srv.cap = oneMonitorCapture{}
	srv.enc = enc
	srv.opt.FPS = 30
	srv.opt.Quality = 6
	srv.opt.Monitor = "all"

	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()
	done := make(chan struct{})
	go func() {
		defer close(done)
		srv.handle(server)
	}()
	_ = client.SetDeadline(time.Now().Add(3 * time.Second))
	if err := drainUntil(client, "ready"); err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			_ = client.SetDeadline(time.Now().Add(200 * time.Millisecond))
			if _, _, err := protocol.ReadPacket(client); err != nil {
				return
			}
		}
	}()
	if err := protocol.WriteJSON(client, protocol.Message{Type: "config", Monitor: "all", Quality: 6, FPS: 60}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		fps, _, frames := enc.snapshot()
		if fps == 60 && frames > 0 {
			_ = client.Close()
			_ = server.Close()
			<-done
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	fps, _, frames := enc.snapshot()
	t.Fatalf("encoder fps=%d frames=%d, want 60 after config", fps, frames)
}

func TestMissingFPSDefaultsToSixty(t *testing.T) {
	if encode.DefaultFPS() != 60 {
		t.Fatalf("default fps=%d", encode.DefaultFPS())
	}
	if frameBudgetBytes(6, 0) != frameBudgetBytes(6, 60) {
		t.Fatal("missing fps must use the 60 FPS frame budget")
	}
	if encode.BitrateForQuality(6, false, 1920) != 6_000_000 {
		t.Fatalf("q6 bitrate=%d, want PR #19 6000000", encode.BitrateForQuality(6, false, 1920))
	}
	if frameBudgetBytes(6, 60) != 12_500 {
		t.Fatalf("q6/60 budget=%d, want 12500", frameBudgetBytes(6, 60))
	}
}
