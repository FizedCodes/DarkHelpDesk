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

func TestPacketWriterRequestsKeyframeWhenVideoDrops(t *testing.T) {
	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()
	writer := newPacketWriter(server)
	dropped := 0
	writer.onVideoDrop = func() { dropped++ }
	writer.sendVideo(protocol.TypeVideo, []byte("frame-one"))
	writer.sendVideo(protocol.TypeVideo, []byte("frame-two"))
	if dropped == 0 {
		t.Fatal("dropping a queued H.264 frame must request a keyframe")
	}
}

func TestPacketWriterClosesOnFatalWriteError(t *testing.T) {
	client, server := net.Pipe()
	writer := newPacketWriter(server)
	_ = client.Close()
	if writer.write(outboundPacket{kind: protocol.TypeAudio, payload: []byte("aud")}) {
		t.Fatal("fatal write errors must close the viewer connection")
	}
}
