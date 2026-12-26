package session

import (
	"testing"

	"darkhelpdesk/streamer/internal/protocol"
)

func TestDefaultOptionsKeepMicOff(t *testing.T) {
	if protocol.DefaultMicEnabled() {
		t.Fatal("mic must default off")
	}
	srv, err := New(Options{Listen: "127.0.0.1:0", FPS: 10})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	if srv.mixer.Snapshot().CaptureMic {
		t.Fatal("session mixer enabled mic by default")
	}
	if srv.mixer.Snapshot().OutputDevice != "auto" || srv.mixer.Snapshot().MicDevice != "auto" {
		t.Fatalf("expected auto devices, got %+v", srv.mixer.Snapshot())
	}
}
