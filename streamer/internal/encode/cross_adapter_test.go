package encode

import "testing"

func TestGPUConvertRequiresMatchingAdapterLUID(t *testing.T) {
	if GPUConvertAllowed(0x147b0, 0x13adb) {
		t.Fatal("Intel capture must not GPU-convert on NVENC")
	}
	if GPUConvertAllowed(0, 0x147b0) {
		t.Fatal("capture LUID 0x0 must never enable GPU convert")
	}
	if !GPUConvertAllowed(0x147b0, 0x147b0) {
		t.Fatal("same-adapter NVENC may GPU-convert")
	}
	if !MustUseCPUConvert(0x13adb, 0x147b0, true) {
		t.Fatal("cross-adapter frames must use CPU convert")
	}
	if CrossAdapterFrame(0, 0x147b0) != true {
		t.Fatal("missing capture LUID is treated as cross-adapter")
	}
	if !GPUConvertAllowed(0x147b0, 0) {
		t.Fatal("unknown encoder LUID may GPU-convert after adapter-matched selection")
	}
}

func TestRejectCrossAdapterNVENCForIntelCapture(t *testing.T) {
	if !RejectCrossAdapterNVENC("NVIDIA H.264 Encoder MFT", 0x8086, 0x13adb, 0x147b0) {
		t.Fatal("NVENC must reject Intel-captured frames")
	}
	if RejectCrossAdapterNVENC("NVIDIA H.264 Encoder MFT", 0x10DE, 0x147b0, 0x147b0) {
		t.Fatal("NVENC on the NVIDIA capture adapter is allowed")
	}
	if EncoderDeviceLUID(0x13adb, 0x147b0) != 0x147b0 {
		t.Fatal("encoder D3D device must open on the encoder adapter")
	}
}

func TestSelectHardwareEncoderDoesNotPickUnmatchedNVENC(t *testing.T) {
	cands := []HWEncoderCandidate{
		{Name: "NVIDIA H.264 Encoder MFT", AdapterLUID: 0x147b0, VendorID: 0x10DE},
		{Name: "Intel Quick Sync Video H.264 Encoder MFT", AdapterLUID: 0x13adb, VendorID: 0x8086},
	}
	got, reason, ok := SelectHardwareEncoder(cands, 0x13adb, 0x8086)
	if !ok || EncoderVendor(got.Name) != "qsv" {
		t.Fatalf("Intel output must pick QSV, got %+v reason=%s ok=%v", got, reason, ok)
	}
	_, _, ok = SelectHardwareEncoder(cands, 0x1fce4, 0x8086)
	if !ok {
		t.Fatal("vendor match should still find QSV when LUID differs")
	}
	none := []HWEncoderCandidate{
		{Name: "NVIDIA H.264 Encoder MFT", AdapterLUID: 0x147b0, VendorID: 0x10DE},
	}
	if _, _, ok := SelectHardwareEncoder(none, 0x13adb, 0x8086); ok {
		t.Fatal("known Intel LUID must not fall back to NVENC")
	}
}
