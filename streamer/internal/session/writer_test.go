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
	writer.onVideoDrop = func(int) { dropped++ }
	writer.sendVideo(protocol.TypeVideo, []byte("frame-one"))
	writer.sendVideo(protocol.TypeVideo, []byte("frame-two"))
	if dropped == 0 {
		t.Fatal("dropping a queued H.264 frame must request a keyframe")
	}
}

type delayConn struct {
	net.Conn
	delay time.Duration
	min   int
}

func (d delayConn) Write(p []byte) (int, error) {
	if len(p) >= d.min {
		time.Sleep(d.delay)
	}
	return d.Conn.Write(p)
}

func TestPacketWriterSlowVideoWritePrioritizesAudioAndThrottles(t *testing.T) {
	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()
	writer := newPacketWriter(delayConn{Conn: server, delay: 25 * time.Millisecond, min: 40})
	done := make(chan struct{})
	defer close(done)

	go func() {
		buf := make([]byte, 4096)
		for {
			_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
			if _, err := client.Read(buf); err != nil {
				return
			}
		}
	}()
	go writer.run(done)

	for i := 0; i < 3; i++ {
		writer.sendVideo(protocol.TypeVideo, append([]byte{1}, make([]byte, 64)...))
		time.Sleep(30 * time.Millisecond)
	}
	writer.sendAudio([]byte("aud-priority"))
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		scale, congested, _, write, _ := writer.congest.snapshot()
		if congested && scale < 1 && write >= 15*time.Millisecond {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	scale, congested, dropped, write, wait := writer.congest.snapshot()
	t.Fatalf("slow writes should congest and throttle: congested=%v scale=%v dropped=%d write=%s wait=%s", congested, scale, dropped, write, wait)
}

func TestPacketWriterNoCongestionKeepsTargetBitrate(t *testing.T) {
	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()
	writer := newPacketWriter(server)
	done := make(chan struct{})
	defer close(done)
	go func() {
		buf := make([]byte, 4096)
		for {
			_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
			if _, err := client.Read(buf); err != nil {
				return
			}
		}
	}()
	go writer.run(done)
	for i := 0; i < 40; i++ {
		writer.sendAudio([]byte("aud"))
		writer.sendVideo(protocol.TypeVideo, append([]byte{1}, make([]byte, 32)...))
		time.Sleep(5 * time.Millisecond)
		scale, congested, _, _, _ := writer.congest.snapshot()
		if congested || scale != 1 {
			t.Fatalf("tick %d congested=%v scale=%v, want idle scale 1", i, congested, scale)
		}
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
