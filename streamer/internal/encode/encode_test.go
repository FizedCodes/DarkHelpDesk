package encode

import "testing"

type bufferingEncoder struct{}

func (bufferingEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
}
func (bufferingEncoder) RequestKeyframe() {}
func (bufferingEncoder) Codec() string    { return "h264" }
func (bufferingEncoder) Close()           {}

func TestH264BufferingDoesNotFallBackToJPEG(t *testing.T) {
	enc := &fallbackEncoder{hardware: bufferingEncoder{}, software: jpegEncoder{}}
	bgra := make([]byte, 4*4*4)
	out, err := enc.Encode(4, 4, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if !out.Buffering || out.JPEG || out.Codec != "h264" || len(out.Bytes) != 0 {
		t.Fatalf("buffering fell back to JPEG: %+v", out)
	}
}
