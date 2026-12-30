package encode

import "testing"

func TestSelectHardwareEncoderMatchesCaptureAdapter(t *testing.T) {
	cands := []HWEncoderCandidate{
		{Name: "Intel Quick Sync Video H.264 Encoder MFT", AdapterLUID: 1, VendorID: 0x8086},
		{Name: "NVIDIA H.264 Encoder MFT", AdapterLUID: 2, VendorID: 0x10DE},
		{Name: "AMD AMF H.264 Encoder", AdapterLUID: 3, VendorID: 0x1002},
	}
	got, reason, ok := SelectHardwareEncoder(cands, 2, 0x10DE)
	if !ok || got.Name != "NVIDIA H.264 Encoder MFT" {
		t.Fatalf("expected NVENC on the capture adapter, got %+v ok=%v", got, ok)
	}
	if reason == "" {
		t.Fatal("selection must log a reason")
	}
	intel, _, ok := SelectHardwareEncoder(cands, 1, 0x8086)
	if !ok || EncoderVendor(intel.Name) != "qsv" {
		t.Fatalf("Intel output must pick QSV on that adapter, got %+v", intel)
	}
}

func TestSelectHardwareEncoderPrefersNVENCAmongMatchingAdapter(t *testing.T) {
	cands := []HWEncoderCandidate{
		{Name: "Intel Quick Sync Video H.264 Encoder MFT", AdapterLUID: 7, VendorID: 0x8086},
		{Name: "NVIDIA H.264 Encoder MFT", AdapterLUID: 7, VendorID: 0x10DE},
	}
	got, reason, ok := SelectHardwareEncoder(cands, 7, 0x10DE)
	if !ok || EncoderVendor(got.Name) != "nvenc" {
		t.Fatalf("same-adapter preference should pick NVENC, got %+v", got)
	}
	if reason == "" {
		t.Fatal("expected a selection reason")
	}
}

func TestAdapterLUIDPacksHighAndLow(t *testing.T) {
	if AdapterLUID(0x11, 0x22) != 0x2200000011 {
		t.Fatalf("packed LUID = %#x", AdapterLUID(0x11, 0x22))
	}
}
