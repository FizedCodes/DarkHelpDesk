package encode

import (
	"runtime"
	"testing"
)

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

func TestParallelNV12MatchesSerialReference(t *testing.T) {
	prev := runtime.GOMAXPROCS(4)
	defer runtime.GOMAXPROCS(prev)
	width, height := 64, 36
	bgra := make([]byte, width*height*4)
	for i := range bgra {
		bgra[i] = byte((i*37 + 11) % 251)
	}
	parallel := BGRAToNV12(width, height, bgra)
	serial := make([]byte, nv12Size(width&^1, height&^1))
	bgraToNV12Serial(width&^1, height&^1, bgra, serial)
	if string(parallel) != string(serial) {
		t.Fatal("parallel NV12 output differed from the single-threaded reference")
	}
	if CodecFromSPS([]byte{0x67, 0x42, 0xe0, 0x29}) != "avc1.42e029" {
		t.Fatalf("codec=%s", CodecFromSPS([]byte{0x67, 0x42, 0xe0, 0x29}))
	}
}

func TestParallelScaleMatchesSerialReference(t *testing.T) {
	prev := runtime.GOMAXPROCS(4)
	defer runtime.GOMAXPROCS(prev)
	width, height := 3840, 1080
	bgra := make([]byte, width*height*4)
	for i := range bgra {
		bgra[i] = byte(i % 199)
	}
	dstW, dstH, parallel := ScaleForViewport(width, height, bgra, "all")
	if dstW != 1920 || dstH != 540 {
		t.Fatalf("scaled size %dx%d", dstW, dstH)
	}
	serial := make([]byte, dstW*dstH*4)
	scaleBGRASerial(serial, width, height, dstW, dstH, bgra)
	if string(parallel) != string(serial) {
		t.Fatal("parallel viewport scale differed from the single-threaded reference")
	}
}

func TestAnnexBFourByteStartCodesKeepExactNALBytes(t *testing.T) {
	sps := []byte{0x67, 0x42, 0xe0, 0x1f, 0xda, 0x01, 0x40}
	pps := []byte{0x68, 0xce, 0x3c, 0x80}
	idr := []byte{0x65, 0x88, 0x84, 0x21}
	annex := append([]byte{0, 0, 0, 1}, sps...)
	annex = append(annex, 0, 0, 0, 1)
	annex = append(annex, pps...)
	annex = append(annex, 0, 0, 0, 1)
	annex = append(annex, idr...)
	nals := annexBNALUnits(annex)
	if len(nals) != 3 {
		t.Fatalf("nal count=%d", len(nals))
	}
	if string(nals[0]) != string(sps) || string(nals[1]) != string(pps) || string(nals[2]) != string(idr) {
		t.Fatalf("4-byte start codes left trailing bytes: sps=%x pps=%x idr=%x", nals[0], nals[1], nals[2])
	}
	gotSPS, gotPPS := AnnexBParameterSets(annex)
	if string(gotSPS) != string(sps) || string(gotPPS) != string(pps) {
		t.Fatalf("parameter sets sps=%x pps=%x", gotSPS, gotPPS)
	}
	if !AnnexBHasIDRWithParameterSets(annex) {
		t.Fatal("expected SPS+PPS+IDR")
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
