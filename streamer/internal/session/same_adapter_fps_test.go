package session

import (
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"darkhelpdesk/streamer/internal/capture"
	"darkhelpdesk/streamer/internal/encode"
	"darkhelpdesk/streamer/internal/protocol"
)

type twoMonitorCapture struct {
	luid uint64
}

func (c *twoMonitorCapture) Monitors() []protocol.Monitor {
	return []protocol.Monitor{
		{ID: "monitor-1", Name: "A", Width: 64, Height: 64, Primary: true},
		{ID: "monitor-2", Name: "B", Width: 64, Height: 64, X: 64},
	}
}

func (c *twoMonitorCapture) Capture(monitorID string) (capture.Frame, error) {
	frames, err := c.CaptureMonitors(monitorID)
	if err != nil || len(frames) == 0 {
		return capture.Frame{}, err
	}
	return frames[0].Frame, nil
}

func (c *twoMonitorCapture) CaptureMonitors(string) ([]capture.MonitorFrame, error) {
	bgra := make([]byte, 64*64*4)
	for i := range bgra {
		bgra[i] = byte(i)
	}
	frame := capture.Frame{Width: 64, Height: 64, BGRA: bgra, Dirty: true, AdapterLUID: c.luid, AdapterVendor: 0x10DE}
	return []capture.MonitorFrame{
		{ID: "monitor-1", Index: 0, Frame: frame},
		{ID: "monitor-2", Index: 1, Frame: frame},
	}, nil
}

func (c *twoMonitorCapture) Close() {}

func (c *twoMonitorCapture) AdapterDevice(uint64) (uintptr, uintptr) { return 1, 1 }

type delayEncoder struct {
	delay    time.Duration
	path     string
	encoded  atomic.Uint64
	mu       sync.Mutex
	inFlight int
	maxFly   int
}

func (e *delayEncoder) Encode(int, int, []byte, int) (encode.Encoded, error) {
	e.mu.Lock()
	e.inFlight++
	if e.inFlight > e.maxFly {
		e.maxFly = e.inFlight
	}
	e.mu.Unlock()
	time.Sleep(e.delay)
	e.mu.Lock()
	e.inFlight--
	e.mu.Unlock()
	e.encoded.Add(1)
	return encode.Encoded{Codec: "h264", Bytes: []byte{0, 0, 0, 1, 0x65, 1, 2, 3}, Width: 64, Height: 64}, nil
}

func (e *delayEncoder) RequestKeyframe() {}
func (e *delayEncoder) Codec() string    { return "h264" }
func (e *delayEncoder) Close()           {}
func (e *delayEncoder) Path() string {
	if e.path == "" {
		return encode.PendingPath
	}
	return e.path
}
func (e *delayEncoder) SetFPS(int)              {}
func (e *delayEncoder) SetLowData(bool)         {}
func (e *delayEncoder) SetBitrateScale(float64) {}

func TestTwoMonitorSameAdapterCaptureKeepsUpWithSerialEncode(t *testing.T) {
	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 60, Quality: 6, Monitor: "all"})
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
	cap := &twoMonitorCapture{luid: 0x11790}
	enc0 := &delayEncoder{delay: 10 * time.Millisecond, path: "NVENC GPU"}
	enc1 := &delayEncoder{delay: 10 * time.Millisecond, path: "NVENC GPU"}
	srv.cap = cap
	srv.enc = enc0
	srv.encoders = map[int]encode.Encoder{1: enc1}
	srv.opt.FPS = 60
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
				if ne, ok := err.(interface{ Timeout() bool }); ok && ne.Timeout() {
					select {
					case <-done:
						return
					default:
						continue
					}
				}
				return
			}
		}
	}()

	time.Sleep(300 * time.Millisecond)
	start0c := atomic.LoadUint64(&srv.counterFor(0).captured)
	start1c := atomic.LoadUint64(&srv.counterFor(1).captured)
	start0e := atomic.LoadUint64(&srv.counterFor(0).encoded)
	start1e := atomic.LoadUint64(&srv.counterFor(1).encoded)
	window := 1500 * time.Millisecond
	time.Sleep(window)
	elapsed := window.Seconds()
	cap0 := float64(atomic.LoadUint64(&srv.counterFor(0).captured)-start0c) / elapsed
	cap1 := float64(atomic.LoadUint64(&srv.counterFor(1).captured)-start1c) / elapsed
	encRate0 := float64(atomic.LoadUint64(&srv.counterFor(0).encoded)-start0e) / elapsed
	encRate1 := float64(atomic.LoadUint64(&srv.counterFor(1).encoded)-start1e) / elapsed
	if cap0 < 48 || cap1 < 48 {
		t.Fatalf("captured FPS m0=%.1f m1=%.1f, want >=48 like PR #19", cap0, cap1)
	}
	if encRate0 < 35 || encRate1 < 35 {
		t.Fatalf("encoded FPS m0=%.1f m1=%.1f, want >=35 with serial 10ms encode", encRate0, encRate1)
	}
	_ = client.Close()
	_ = server.Close()
	<-done
}

func TestSameAdapterEncodeWorkersRace(t *testing.T) {
	enc0 := &delayEncoder{delay: time.Millisecond, path: "NVENC GPU"}
	enc1 := &delayEncoder{delay: time.Millisecond, path: "NVENC GPU"}
	var wg sync.WaitGroup
	bgra := make([]byte, 64*64*4)
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for n := 0; n < 40; n++ {
				_, _ = enc0.Encode(64, 64, bgra, 6)
				_ = enc0.Path()
			}
		}()
		go func() {
			defer wg.Done()
			for n := 0; n < 40; n++ {
				_, _ = enc1.Encode(64, 64, bgra, 6)
				_ = enc1.Path()
			}
		}()
	}
	wg.Wait()
}
