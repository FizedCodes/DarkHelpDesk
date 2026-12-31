package session

import (
	"testing"

	"darkhelpdesk/streamer/internal/encode"
)

type pendingThenNVENC struct{}

func (pendingThenNVENC) Encode(int, int, []byte, int) (encode.Encoded, error) {
	return encode.Encoded{}, nil
}
func (pendingThenNVENC) RequestKeyframe() {}
func (pendingThenNVENC) Codec() string    { return "h264" }
func (pendingThenNVENC) Close()           {}
func (pendingThenNVENC) Path() string     { return encode.PendingPath }

type liveNVENC struct{}

func (liveNVENC) Encode(int, int, []byte, int) (encode.Encoded, error) {
	return encode.Encoded{}, nil
}
func (liveNVENC) RequestKeyframe() {}
func (liveNVENC) Codec() string    { return "h264" }
func (liveNVENC) Close()           {}
func (liveNVENC) Path() string     { return "NVENC CPU" }

func TestEncodePathSkipsPendingWhenAMonitorIsProducing(t *testing.T) {
	srv := &Server{
		enc:      pendingThenNVENC{},
		encoders: map[int]encode.Encoder{1: liveNVENC{}},
	}
	if got := srv.EncodePath(); got != "NVENC CPU" {
		t.Fatalf("header must show the encoder that is producing frames, got %q", got)
	}
}
