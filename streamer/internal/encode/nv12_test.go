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
	if BitrateForQuality(9, false, 1920) <= BitrateForQuality(1, false, 1920) {
		t.Fatal("quality slider should raise bitrate")
	}
}

func TestBitrateRampMultiMonitorAndLowData(t *testing.T) {
	want := []int{800_000, 1_200_000, 2_000_000, 3_000_000, 4_500_000, 6_000_000, 8_500_000, 12_000_000, 16_000_000}
	prev := 0
	for slider := 1; slider <= 9; slider++ {
		got := BitrateForQuality(slider, false, 1920)
		if got != want[slider-1] {
			t.Fatalf("Q%d bitrate=%d want %d", slider, got, want[slider-1])
		}
		if got <= prev {
			t.Fatalf("Q%d bitrate %d did not rise above %d", slider, got, prev)
		}
		prev = got
		wide := BitrateForQuality(slider, false, 2560)
		expectWide := want[slider-1] * 3 / 2
		if expectWide > 24_000_000 {
			expectWide = 24_000_000
		}
		if wide != expectWide {
			t.Fatalf("Q%d wide bitrate=%d want %d", slider, wide, expectWide)
		}
		low := BitrateForQuality(slider, true, 1920)
		if low > 1_800_000 {
			t.Fatalf("Q%d lowData bitrate=%d", slider, low)
		}
		lowWide := BitrateForQuality(slider, true, 3840)
		if lowWide > 2_400_000 {
			t.Fatalf("Q%d lowData wide bitrate=%d", slider, lowWide)
		}
	}
	if BitrateForQuality(9, false, 3840) != 24_000_000 {
		t.Fatalf("Q9 dual-monitor bitrate=%d", BitrateForQuality(9, false, 3840))
	}
}

func TestQualityVsSpeedAndViewportRamp(t *testing.T) {
	if QualityVsSpeed(1) != 20 || QualityVsSpeed(3) != 20 {
		t.Fatal("Q1-3 should prefer speed")
	}
	if QualityVsSpeed(4) != 40 || QualityVsSpeed(6) != 40 {
		t.Fatal("Q4-6 QualityVsSpeed")
	}
	if QualityVsSpeed(7) != 65 || QualityVsSpeed(8) != 65 {
		t.Fatal("Q7-8 QualityVsSpeed")
	}
	if QualityVsSpeed(9) != 80 {
		t.Fatal("Q9 QualityVsSpeed")
	}
	if ViewportMaxWidth(2, false) != 1920 || ViewportMaxWidth(6, false) != 2560 || ViewportMaxWidth(9, false) != 3840 {
		t.Fatal("viewport max width should rise with quality")
	}
	if ViewportMaxWidth(9, true) != 1920 {
		t.Fatal("lowData should keep All at 1920")
	}
	if MaxBitRateForTarget(16_000_000) != 32_000_000 || MaxBitRateForTarget(20_000_000) != 32_000_000 {
		t.Fatal("peak bitrate cap")
	}
	if H264LevelForFrame(1920, 1080) != 42 || H264LevelForFrame(3840, 1080) < 50 {
		t.Fatal("H.264 level must rise for dual-monitor frames")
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
	if dstW != 2560 || dstH != 720 {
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
