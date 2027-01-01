package session

import (
	"errors"
	"net"
	"sync"
	"testing"
	"time"

	"darkhelpdesk/streamer/internal/encode"
	"darkhelpdesk/streamer/internal/flags"
	"darkhelpdesk/streamer/internal/mixer"
	"darkhelpdesk/streamer/internal/protocol"
)

type failMixerAudio struct {
	outputErr error
	micErr    error
}

func (f failMixerAudio) Refresh() ([]mixer.Session, []mixer.Mic, error) {
	return []mixer.Session{{PID: 44, Name: "Discord", Volume: 80, Output: "SteelSeries Sonar - Chat"}}, []mixer.Mic{{ID: "default", Name: "Default Microphone"}}, nil
}
func (f failMixerAudio) Outputs() []mixer.Mic {
	return []mixer.Mic{{ID: "sonar-chat", Name: "SteelSeries Sonar - Chat"}}
}
func (f failMixerAudio) SetOutput(string) error       { return f.outputErr }
func (f failMixerAudio) SetMicDevice(string) error    { return f.micErr }
func (f failMixerAudio) CloseMic()                    {}
func (f failMixerAudio) SetApp(int, int, bool) error  { return nil }
func (f failMixerAudio) SetMicBoost(bool)             {}
func (f failMixerAudio) SetVoiceFX(bool, bool)        {}
func (f failMixerAudio) SetVoiceIsolation(bool)       {}
func (f failMixerAudio) SetVoiceIsolationMode(string) {}
func (f failMixerAudio) SetNoiseAwareAGC(bool)        {}
func (f failMixerAudio) Peaks() (int, int)            { return 0, 0 }
func (f failMixerAudio) DetectedMic() string          { return "" }
func (f failMixerAudio) ReadPCM(bool, string, int, int, bool) ([]int16, error) {
	return make([]int16, 8), nil
}
func (f failMixerAudio) Close() {}

type micOrderAudio struct {
	failMixerAudio
	mu    sync.Mutex
	calls []string
}

func (m *micOrderAudio) SetMicDevice(string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls = append(m.calls, "set")
	return nil
}
func (m *micOrderAudio) CloseMic() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls = append(m.calls, "close")
}
func (m *micOrderAudio) snapshot() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]string(nil), m.calls...)
}

func TestMicDisableClosesWithoutOpening(t *testing.T) {
	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 10})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	audio := &micOrderAudio{}
	srv.audio = audio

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
	if err := protocol.WriteJSON(client, protocol.Message{Type: "mixer-mic", MicDevice: "fifine", CaptureMic: false, MicVolume: 80}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	var calls []string
	for time.Now().Before(deadline) {
		calls = audio.snapshot()
		if len(calls) >= 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if len(calls) < 2 || calls[0] != "close" || calls[1] != "set" {
		t.Fatalf("disable must close the mic before storing the device, calls=%v", calls)
	}
	_ = client.Close()
	_ = server.Close()
	<-done
}

func TestIdleTimeoutFiresWithoutViewerAndCancelsOnConnect(t *testing.T) {
	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 10, IdleTimeout: 80 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	exited := make(chan struct{}, 2)
	srv.idleExit = func() {
		select {
		case exited <- struct{}{}:
		default:
		}
	}

	srv.armIdleWatch()
	select {
	case <-exited:
	case <-time.After(time.Second):
		t.Fatal("idle timeout must fire when no viewer ever connects")
	}

	srv.armIdleWatch()
	client, server := net.Pipe()
	defer client.Close()
	done := make(chan struct{})
	go func() {
		defer close(done)
		srv.handle(server)
	}()
	_ = client.SetDeadline(time.Now().Add(3 * time.Second))
	if err := drainUntil(client, "ready"); err != nil {
		t.Fatal(err)
	}

	select {
	case <-exited:
		t.Fatal("idle timeout must cancel while a viewer is connected")
	case <-time.After(200 * time.Millisecond):
	}

	_ = client.Close()
	_ = server.Close()
	<-done

	select {
	case <-exited:
	case <-time.After(time.Second):
		t.Fatal("idle timeout must restart after the last viewer disconnects")
	}
}

func TestSingleActiveViewerReplacesPrevious(t *testing.T) {
	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 10})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	firstClient, firstServer := net.Pipe()
	defer firstClient.Close()
	firstDone := make(chan struct{})
	go func() {
		defer close(firstDone)
		srv.handle(firstServer)
	}()
	_ = firstClient.SetDeadline(time.Now().Add(3 * time.Second))
	if err := drainUntil(firstClient, "ready"); err != nil {
		t.Fatal(err)
	}

	secondClient, secondServer := net.Pipe()
	defer secondClient.Close()
	secondDone := make(chan struct{})
	go func() {
		defer close(secondDone)
		srv.handle(secondServer)
	}()
	replacedCh := make(chan protocol.Message, 1)
	replacedErr := make(chan error, 1)
	go func() {
		msg, err := readUntilType(firstClient, "replaced")
		if err != nil {
			replacedErr <- err
			return
		}
		replacedCh <- msg
	}()
	_ = secondClient.SetDeadline(time.Now().Add(5 * time.Second))
	if err := drainUntil(secondClient, "ready"); err != nil {
		t.Fatal(err)
	}

	var replaced protocol.Message
	select {
	case replaced = <-replacedCh:
	case err := <-replacedErr:
		t.Fatal(err)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for replaced")
	}
	if replaced.Reason != "Another viewer took over this session" {
		t.Fatalf("replaced reason=%q", replaced.Reason)
	}

	deadline := time.Now().Add(2 * time.Second)
	closed := false
	for time.Now().Before(deadline) {
		_ = firstClient.SetDeadline(time.Now().Add(200 * time.Millisecond))
		buf := make([]byte, 64)
		if _, err := firstClient.Read(buf); err != nil {
			closed = true
			break
		}
	}
	if !closed {
		t.Fatal("previous viewer connection must close when a new viewer connects")
	}
	_ = secondClient.Close()
	_ = secondServer.Close()
	<-secondDone
	<-firstDone
}

func TestClampFPSAndDefaultSessionRate(t *testing.T) {
	if encode.ClampFPS(0) != 60 || encode.ClampFPS(3) != 5 || encode.ClampFPS(60) != 60 || encode.ClampFPS(120) != 60 {
		t.Fatal("fps must clamp to 5..60 with a 60 FPS default")
	}
	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 90})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	if srv.opt.FPS != 60 {
		t.Fatalf("session fps=%d want 60", srv.opt.FPS)
	}
}

func TestVoiceIsolationToggleDoesNotReopenMic(t *testing.T) {
	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 10})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	audio := &micOrderAudio{}
	srv.audio = audio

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
	on := true
	if err := protocol.WriteJSON(client, protocol.Message{Type: "mixer-mic", MicDevice: "headset", CaptureMic: true, MicVolume: 80, VoiceIsolation: &on}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if calls := audio.snapshot(); len(calls) >= 1 && calls[0] == "set" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	off := false
	if err := protocol.WriteJSON(client, protocol.Message{Type: "mixer-mic", MicDevice: "headset", CaptureMic: true, MicVolume: 80, VoiceIsolation: &off}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(150 * time.Millisecond)
	calls := audio.snapshot()
	if len(calls) != 1 || calls[0] != "set" {
		t.Fatalf("toggling voice isolation must not reopen the mic, calls=%v", calls)
	}
	if srv.mixer.Snapshot().VoiceIsolation {
		t.Fatal("voice isolation should follow the live toggle")
	}
	_ = client.Close()
	_ = server.Close()
	<-done
}

func TestDefaultOptionsKeepMicOn(t *testing.T) {
	if !protocol.DefaultMicEnabled() {
		t.Fatal("mic must default on")
	}
	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 10})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	if !srv.mixer.Snapshot().CaptureMic {
		t.Fatal("session mixer left mic capture off by default")
	}
	if srv.mixer.Snapshot().OutputDevice != "auto" || srv.mixer.Snapshot().MicDevice != "auto" {
		t.Fatalf("expected auto devices, got %+v", srv.mixer.Snapshot())
	}
}

func TestMixerSwitchFailureIsNonFatal(t *testing.T) {
	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 10})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	srv.audio = failMixerAudio{outputErr: errors.New("output busy"), micErr: errors.New("mic busy")}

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
	if err := protocol.WriteJSON(client, protocol.Message{Type: "mixer-output", OutputDevice: "sonar-chat"}); err != nil {
		t.Fatal(err)
	}
	msg, err := readUntilType(client, "mixer-error")
	if err != nil {
		t.Fatal(err)
	}
	if msg.Type == "error" {
		t.Fatal("mixer failures must not use fatal error messages")
	}
	if msg.Error != "output busy" {
		t.Fatalf("mixer-error=%q", msg.Error)
	}
	snap, err := readUntilType(client, "mixer")
	if err != nil {
		t.Fatal(err)
	}
	if snap.Error != "output busy" {
		t.Fatalf("mixer snapshot error=%q", snap.Error)
	}

	if err := protocol.WriteJSON(client, protocol.Message{Type: "mixer-mic", MicDevice: "headset", CaptureMic: true, MicVolume: 50}); err != nil {
		t.Fatal(err)
	}
	micMsg, err := readUntilType(client, "mixer-error")
	if err != nil {
		t.Fatal(err)
	}
	if micMsg.Error != "mic busy" {
		t.Fatalf("mic mixer-error=%q", micMsg.Error)
	}
	_ = client.Close()
	_ = server.Close()
	<-done
}

func TestControlHelloDoesNotReplaceViewer(t *testing.T) {
	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 10})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	viewerClient, viewerServer := net.Pipe()
	defer viewerClient.Close()
	viewerDone := make(chan struct{})
	go func() {
		defer close(viewerDone)
		srv.handle(viewerServer)
	}()
	_ = viewerClient.SetDeadline(time.Now().Add(3 * time.Second))
	if err := drainUntil(viewerClient, "ready"); err != nil {
		t.Fatal(err)
	}

	controlClient, controlServer := net.Pipe()
	defer controlClient.Close()
	controlDone := make(chan struct{})
	go func() {
		defer close(controlDone)
		srv.handle(controlServer)
	}()
	if err := protocol.WriteJSON(controlClient, protocol.Message{Type: "control"}); err != nil {
		t.Fatal(err)
	}
	_ = controlClient.SetDeadline(time.Now().Add(3 * time.Second))
	msg, err := readUntilType(controlClient, "control")
	if err != nil {
		t.Fatal(err)
	}
	if msg.Type != "control" {
		t.Fatalf("control reply type=%q", msg.Type)
	}

	_ = viewerClient.SetDeadline(time.Now().Add(400 * time.Millisecond))
	kind, payload, readErr := protocol.ReadPacket(viewerClient)
	if readErr == nil && kind == protocol.TypeJSON {
		got, decErr := protocol.DecodeJSON(payload)
		if decErr == nil && got.Type == "replaced" {
			t.Fatal("control hello must not replace the live viewer")
		}
	}

	_ = controlClient.Close()
	_ = controlServer.Close()
	_ = viewerClient.Close()
	_ = viewerServer.Close()
	<-controlDone
	<-viewerDone
}

func TestKeepSessionLateControlHelloDoesNotReplaceViewer(t *testing.T) {
	flags.ResetForTest()
	defer flags.ResetForTest()

	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 10})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	viewerClient, viewerServer := net.Pipe()
	defer viewerClient.Close()
	viewerDone := make(chan struct{})
	go func() {
		defer close(viewerDone)
		srv.handle(viewerServer)
	}()
	_ = viewerClient.SetDeadline(time.Now().Add(3 * time.Second))
	if err := drainUntil(viewerClient, "ready"); err != nil {
		t.Fatal(err)
	}

	controlClient, controlServer := net.Pipe()
	defer controlClient.Close()
	controlDone := make(chan struct{})
	go func() {
		defer close(controlDone)
		srv.handle(controlServer)
	}()
	time.Sleep(400 * time.Millisecond)
	if err := protocol.WriteJSON(controlClient, protocol.Message{Type: "control"}); err != nil {
		t.Fatal(err)
	}
	_ = controlClient.SetDeadline(time.Now().Add(3 * time.Second))
	if _, err := readUntilType(controlClient, "control"); err != nil {
		t.Fatal(err)
	}
	if err := protocol.WriteJSON(controlClient, protocol.Message{Type: "processes"}); err != nil {
		t.Fatal(err)
	}
	if _, err := readUntilType(controlClient, "processes"); err != nil {
		t.Fatal(err)
	}

	_ = viewerClient.SetDeadline(time.Now().Add(400 * time.Millisecond))
	kind, payload, readErr := protocol.ReadPacket(viewerClient)
	if readErr == nil && kind == protocol.TypeJSON {
		got, decErr := protocol.DecodeJSON(payload)
		if decErr == nil && got.Type == "replaced" {
			t.Fatal("late Processes control hello must not replace the live viewer")
		}
	}

	_ = controlClient.Close()
	_ = controlServer.Close()
	_ = viewerClient.Close()
	_ = viewerServer.Close()
	<-controlDone
	<-viewerDone
}

func TestKeepSessionOffLateHelloStillReplacesViewer(t *testing.T) {
	off := flags.Defaults()
	off.KeepSession = false
	flags.SetCurrent(off)
	defer flags.ResetForTest()

	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 10})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	viewerClient, viewerServer := net.Pipe()
	defer viewerClient.Close()
	viewerDone := make(chan struct{})
	go func() {
		defer close(viewerDone)
		srv.handle(viewerServer)
	}()
	_ = viewerClient.SetDeadline(time.Now().Add(3 * time.Second))
	if err := drainUntil(viewerClient, "ready"); err != nil {
		t.Fatal(err)
	}

	controlClient, controlServer := net.Pipe()
	defer controlClient.Close()
	go func() {
		srv.handle(controlServer)
	}()
	time.Sleep(400 * time.Millisecond)

	_ = viewerClient.SetDeadline(time.Now().Add(2 * time.Second))
	replaced := false
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		kind, payload, readErr := protocol.ReadPacket(viewerClient)
		if readErr != nil {
			break
		}
		if kind != protocol.TypeJSON {
			continue
		}
		got, decErr := protocol.DecodeJSON(payload)
		if decErr == nil && got.Type == "replaced" {
			replaced = true
			break
		}
	}
	if !replaced {
		t.Fatal("v1.22.1 path must still replace the viewer when a late hello misses the 250ms window")
	}

	_ = controlClient.Close()
	_ = controlServer.Close()
	_ = viewerClient.Close()
	_ = viewerServer.Close()
	<-viewerDone
}

func drainUntil(conn net.Conn, want string) error {
	_, err := readUntilType(conn, want)
	return err
}

func readUntilType(conn net.Conn, want string) (protocol.Message, error) {
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		_ = conn.SetDeadline(time.Now().Add(500 * time.Millisecond))
		kind, payload, err := protocol.ReadPacket(conn)
		if err != nil {
			continue
		}
		if kind != protocol.TypeJSON {
			continue
		}
		msg, err := protocol.DecodeJSON(payload)
		if err != nil {
			continue
		}
		if msg.Type == want {
			return msg, nil
		}
		if msg.Type == "error" {
			return msg, errors.New("fatal error: " + msg.Error)
		}
	}
	return protocol.Message{}, errors.New("timed out waiting for " + want)
}
