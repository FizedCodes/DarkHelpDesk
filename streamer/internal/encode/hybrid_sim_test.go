package encode

import (
	"testing"
	"time"
)

type fakeHybridEncoder struct {
	name       string
	luid       uint64
	rejectGPU  bool
	failCPU    bool
	gpuCalls   int
	cpuCalls   int
	crossCalls int
}

func (f *fakeHybridEncoder) encode(gpu bool, captureLUID uint64) error {
	if CrossAdapterFrame(captureLUID, f.luid) && gpu {
		f.crossCalls++
		return errString("SetOutputType 0xC00D6D76")
	}
	if gpu {
		f.gpuCalls++
		if f.rejectGPU {
			return errString("ProcessOutput 0x8000FFFF")
		}
		return nil
	}
	f.cpuCalls++
	if f.failCPU {
		return errString("timed out waiting for MFT event 601")
	}
	return nil
}

func TestHybridIntelQSVRejectsGPUThenCPUConvertSucceeds(t *testing.T) {
	qsv := &fakeHybridEncoder{name: "Intel Quick Sync Video H.264 Encoder MFT", luid: 0x13adb, rejectGPU: true}
	var ladder EncoderLadder
	captureLUID := uint64(0x13adb)
	if MustUseCPUConvert(captureLUID, qsv.luid, ladder.AllowGPUConvert()) {
		t.Fatal("matched Intel QSV may start on GPU convert")
	}
	err := qsv.encode(true, captureLUID)
	if err == nil {
		t.Fatal("QSV should reject GPU samples in this simulation")
	}
	ladder.NoteGPUReject()
	if !MustUseCPUConvert(captureLUID, qsv.luid, ladder.AllowGPUConvert()) {
		t.Fatal("after DXGI reject the same encoder must use CPU convert")
	}
	if err := qsv.encode(false, captureLUID); err != nil {
		t.Fatal(err)
	}
	if qsv.gpuCalls != 1 || qsv.cpuCalls != 1 {
		t.Fatalf("gpu=%d cpu=%d", qsv.gpuCalls, qsv.cpuCalls)
	}
	if ladder.PathLabel(qsv.name) != "QSV CPU" {
		t.Fatal(ladder.PathLabel(qsv.name))
	}
}

func TestNVENCRefusesCrossAdapterGPUFrames(t *testing.T) {
	nvenc := &fakeHybridEncoder{name: "NVIDIA H.264 Encoder MFT", luid: 0x147b0}
	intelLUID := uint64(0x13adb)
	if GPUConvertAllowed(intelLUID, nvenc.luid) {
		t.Fatal("must not hand Intel GPU textures to NVENC")
	}
	if err := nvenc.encode(true, intelLUID); err == nil {
		t.Fatal("cross-adapter GPU encode must fail in the simulation")
	}
	if nvenc.crossCalls != 1 {
		t.Fatal("NVENC must see the cross-adapter attempt")
	}
	if err := nvenc.encode(false, intelLUID); err != nil {
		t.Fatal("NVENC may accept system-memory samples from another adapter")
	}
}

func TestJPEGRetryRestoresH264WithoutPerFrameBrokenEncoder(t *testing.T) {
	enc := &fallbackEncoder{
		hardware:     failingEncoder{err: errString("ProcessInput 0x800401F0")},
		softwareH264: failingEncoder{err: errString("sw failed")},
		software:     jpegEncoder{},
	}
	bgra := make([]byte, 8*8*4)
	var out Encoded
	var err error
	for i := 0; i < jpegFallbackAfter+2; i++ {
		out, err = enc.Encode(8, 8, bgra, 6)
		if err != nil {
			t.Fatal(err)
		}
	}
	if !out.JPEG && enc.Codec() != "jpeg" {
		// software path may still be buffering; keep encoding until JPEG.
		for i := 0; i < 16 && enc.Codec() != "jpeg"; i++ {
			out, err = enc.Encode(8, 8, bgra, 6)
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	if enc.Codec() != "jpeg" && !enc.usingJPEG {
		t.Fatalf("expected JPEG last resort, codec=%s jpeg=%v out=%+v", enc.Codec(), enc.usingJPEG, out)
	}
	enc.jpegSince = time.Now().Add(-JPEGRetryAfter() - time.Second)
	enc.hardware = solidEncoder{}
	enc.softwareH264 = solidEncoder{}
	out, err = enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if out.JPEG || enc.usingJPEG {
		t.Fatalf("JPEG fallback must retry H.264 after the delay: %+v usingJPEG=%v", out, enc.usingJPEG)
	}
}
