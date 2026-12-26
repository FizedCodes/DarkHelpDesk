package encode

import "testing"

func TestJPEGFallbackProducesFrame(t *testing.T) {
	bgra := make([]byte, 16*16*4)
	for i := range bgra {
		bgra[i] = 120
	}
	enc := jpegEncoder{}
	out, err := enc.Encode(16, 16, bgra, 70)
	if err != nil {
		t.Fatal(err)
	}
	if !out.JPEG || len(out.Bytes) < 20 {
		t.Fatalf("expected jpeg payload, got %+v", out)
	}
}
