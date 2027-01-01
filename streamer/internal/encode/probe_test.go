package encode

import "testing"

type probeEncoder struct {
	fail bool
	n    int
}

func (p *probeEncoder) Encode(width, height int, bgra []byte, quality int) (Encoded, error) {
	p.n++
	if p.fail {
		return Encoded{}, errString("timed out waiting for MFT event 601")
	}
	return Encoded{Bytes: []byte{1, 2, 3}, Codec: "h264"}, nil
}
func (p *probeEncoder) RequestKeyframe() {}
func (p *probeEncoder) Codec() string    { return "h264" }
func (p *probeEncoder) Close()           {}

func TestProbeOneRejectsStalledEncoder(t *testing.T) {
	if probeOne(&probeEncoder{fail: true}, "qsv") {
		t.Fatal("stalled probe must fail")
	}
	ok := &probeEncoder{}
	if !probeOne(ok, "nvenc") || ok.n != probeFrames {
		t.Fatalf("healthy probe frames=%d", ok.n)
	}
}
