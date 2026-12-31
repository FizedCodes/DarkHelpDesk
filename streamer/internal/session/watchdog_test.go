package session

import (
	"sync/atomic"
	"testing"
	"time"

	"darkhelpdesk/streamer/internal/encode"
)

type resyncEncoder struct {
	resyncs  atomic.Uint64
	rebuilds atomic.Uint64
}

func (e *resyncEncoder) Encode(int, int, []byte, int) (encode.Encoded, error) {
	return encode.Encoded{Codec: "h264", Buffering: true}, nil
}
func (e *resyncEncoder) RequestKeyframe() {}
func (e *resyncEncoder) Codec() string    { return "h264" }
func (e *resyncEncoder) Close()           {}
func (e *resyncEncoder) Resync()          { e.resyncs.Add(1) }
func (e *resyncEncoder) Rebuild()         { e.rebuilds.Add(1) }

func TestEncodeWatchdogResyncsThenRebuilds(t *testing.T) {
	srv := &Server{counters: map[int]*monitorCounters{}, sendState: map[int]*monitorSendState{}}
	enc := &resyncEncoder{}
	now := time.Now()
	srv.watchEncodeProgress(0, enc, true, now)
	srv.watchEncodeProgress(0, enc, true, now.Add(encode.EncodeWatchdogAfter()))
	if enc.resyncs.Load() != 1 {
		t.Fatalf("resyncs=%d, want 1 after 2s without encoded frames", enc.resyncs.Load())
	}
	if enc.rebuilds.Load() != 0 {
		t.Fatal("rebuild must wait until resync fails")
	}
	srv.watchEncodeProgress(0, enc, true, now.Add(2*encode.EncodeWatchdogAfter()))
	if enc.rebuilds.Load() != 1 {
		t.Fatalf("rebuilds=%d, want 1 after resync did not restore output", enc.rebuilds.Load())
	}
}

func TestSingleAdapterHotPathFromSharedFrames(t *testing.T) {
	srv := &Server{}
	if !srv.singleAdapterHotPath(nil) {
		t.Fatal("unknown adapters default to the single-adapter hot path")
	}
}
