package encode

import "testing"

func TestNV12SizeAndH264FrameHeader(t *testing.T) {
	bgra := make([]byte, 4*4*4)
	for i := range bgra {
		bgra[i] = 80
	}
	nv12 := BGRAToNV12(4, 4, bgra)
	if len(nv12) != 4*4+4*4/2 {
		t.Fatalf("nv12 len=%d", len(nv12))
	}
	annex := []byte{0, 0, 0, 1, 0x67, 0x42, 0, 0, 0, 1, 0x65, 0x88}
	if !AnnexBIsKeyframe(annex) {
		t.Fatal("expected keyframe NALs")
	}
	framed := FrameH264(true, 1234, annex)
	if framed[0] != 1 || len(framed) != 9+len(annex) {
		t.Fatalf("frame header: %v", framed[:9])
	}
	if BitrateForQuality(9, false) <= BitrateForQuality(1, false) {
		t.Fatal("quality slider should raise bitrate")
	}
}

func TestAnnexBKeyframeGetsSPSPPS(t *testing.T) {
	idrOnly := []byte{0, 0, 0, 1, 0x65, 0x88}
	if AnnexBHasIDRWithParameterSets(idrOnly) {
		t.Fatal("IDR without SPS/PPS is not a complete decoder start")
	}
	sps := []byte{0x67, 0x42, 0xe0, 0x1f}
	pps := []byte{0x68, 0xce}
	complete := PrependAnnexBParameterSets(idrOnly, sps, pps)
	if !AnnexBHasIDRWithParameterSets(complete) {
		t.Fatal("prepending SPS/PPS must produce an IDR the browser can decode")
	}
	gotSPS, gotPPS := AnnexBParameterSets(complete)
	if len(gotSPS) == 0 || len(gotPPS) == 0 {
		t.Fatal("expected cached SPS/PPS")
	}
}
