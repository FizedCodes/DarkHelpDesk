package session

import (
	"net"
	"testing"
	"time"

	"darkhelpdesk/streamer/internal/protocol"
)

func TestPacketWriterPrefersAudioOverQueuedVideo(t *testing.T) {
	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()
	writer := newPacketWriter(server)
	done := make(chan struct{})
	defer close(done)
	writer.sendVideo(protocol.TypeVideo, []byte("video-frame-aaaaaaaa"))
	writer.sendAudio([]byte("aud"))
	go writer.run(done)

	_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
	kind, payload, err := protocol.ReadPacket(client)
	if err != nil {
		t.Fatal(err)
	}
	if kind != protocol.TypeAudio || string(payload) != "aud" {
		t.Fatalf("expected audio first, got kind=%d payload=%q", kind, payload)
	}
}
