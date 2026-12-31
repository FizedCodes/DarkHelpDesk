package session

import (
	"testing"
	"time"

	"darkhelpdesk/streamer/internal/protocol"
)

func TestWriterSkipsPreEncodeWhenCongested(t *testing.T) {
	writer := newPacketWriter(nil)
	if writer.IsCongested() {
		t.Fatal("fresh writer should not be congested")
	}
	writer.SetFrameBudget(8)
	writer.sendMonitorVideo(0, protocol.TypeVideo, []byte{1, 0, 0, 0, 0, 0, 0, 0, 1, 9, 8, 7, 6, 5, 4, 3, 2})
	if !writer.IsCongested() {
		t.Fatal("queued video above 2x the per-frame budget must signal congestion")
	}
	writer2 := newPacketWriter(nil)
	writer2.sendAudio([]byte("aud"))
	if writer2.IsCongested() {
		t.Fatal("queued audio must not by itself skip video")
	}
}

func TestPostEncodeDropForcesKeyframeAndSuppressesOrphanPFrames(t *testing.T) {
	writer := newPacketWriter(nil)
	drops := 0
	writer.onVideoDrop = func(monitor int) {
		if monitor != 1 {
			t.Fatalf("drop monitor=%d", monitor)
		}
		drops++
	}
	key := []byte{1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0x65}
	p1 := []byte{1, 0, 0, 0, 0, 0, 0, 0, 2, 0x41}
	p2 := []byte{1, 0, 0, 0, 0, 0, 0, 0, 3, 0x41}
	writer.sendMonitorVideo(1, protocol.TypeVideoMonitor, key)
	writer.sendMonitorVideo(1, protocol.TypeVideoMonitor, p1)
	if drops == 0 {
		t.Fatal("replacing a queued frame must request a keyframe")
	}
	writer.sendMonitorVideo(1, protocol.TypeVideoMonitor, p2)
	select {
	case pkt := <-writer.video[1]:
		if !videoPacketIsKeyframe(pkt.kind, pkt.payload) {
			t.Fatal("orphaned P-frames must be suppressed until the next IDR keyframe")
		}
	default:
		t.Fatal("expected the queued keyframe to stay available while P-frames are suppressed")
	}
	idr := []byte{1, 1, 0, 0, 0, 0, 0, 0, 4, 0x65}
	writer.sendMonitorVideo(1, protocol.TypeVideoMonitor, idr)
	select {
	case pkt := <-writer.video[1]:
		if !videoPacketIsKeyframe(pkt.kind, pkt.payload) {
			t.Fatal("recovery frame must be a keyframe")
		}
	default:
		t.Fatal("keyframe after drop must be accepted")
	}
}

func TestWriterDoesNotDropEncodedPFramesAfterDequeue(t *testing.T) {
	c := newCongestionController()
	c.observeVideoWrite(25*time.Millisecond, false, 0)
	c.observeVideoWrite(25*time.Millisecond, false, 0)
	c.observeVideoWrite(25*time.Millisecond, false, 0)
	if !c.isCongested() {
		t.Fatal("slow write should mark congestion for pre-encode skip")
	}
	if !c.shouldSkipVideo(false, false) {
		t.Fatal("controller still reports congestion")
	}
}
