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

func TestAllMonitorsDownscaleAndQualitySlider(t *testing.T) {
	bgra := make([]byte, 3840*8*4)
	w, h, scaled := ScaleForViewport(3840, 8, bgra, "all")
	if w != 1920 || h != 4 || len(scaled) != 1920*4*4 {
		t.Fatalf("all-mode scale %dx%d len=%d", w, h, len(scaled))
	}
	w, h, scaled = ScaleForViewport(1920, 1080, bgra[:1920*8*4], "monitor-1")
	if w != 1920 || h != 1080 {
		t.Fatalf("single monitor should stay native, got %dx%d", w, h)
	}
	if QualityFromSlider(9, false) <= QualityFromSlider(1, false) {
		t.Fatal("higher quality slider should raise JPEG quality")
	}
	if QualityFromSlider(9, true) > 48 {
		t.Fatal("low-data mode should cap JPEG quality")
	}
}
