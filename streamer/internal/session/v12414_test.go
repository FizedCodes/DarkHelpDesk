package session

import (
	"testing"
	"time"

	"darkhelpdesk/streamer/internal/protocol"
)

func TestVideoQueueDepthStaysOneAndKeepsLatestKeyframe(t *testing.T) {
	writer := newPacketWriter(nil)
	writer.sendVideo(protocol.TypeVideo, []byte{0, 1, 2})
	writer.sendVideo(protocol.TypeVideo, []byte{1, 3, 4})
	if got := len(writer.video[0]); got != 1 {
		t.Fatalf("queue depth=%d want 1", got)
	}
	pkt := <-writer.video[0]
	if !videoPacketIsKeyframe(pkt.kind, pkt.payload) {
		t.Fatal("a newer keyframe must replace a queued delta")
	}
}

func TestKeyframeRequestsCoalesceInsideDebounce(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	if !keyframeRequestAllowed(time.Time{}, now) {
		t.Fatal("first keyframe request must be allowed")
	}
	if keyframeRequestAllowed(now, now.Add(200*time.Millisecond)) {
		t.Fatal("a second request inside the debounce window must coalesce")
	}
	if !keyframeRequestAllowed(now, now.Add(keyframeDebounce)) {
		t.Fatal("a request after the debounce window must be allowed")
	}
}
