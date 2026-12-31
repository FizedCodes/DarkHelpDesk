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

func TestSelectHardwareEncoderRefusesCrossAdapterWhenLUIDKnown(t *testing.T) {
	cands := []HWEncoderCandidate{
		{Name: "NVIDIA H.264 Encoder MFT", AdapterLUID: 9},
	}
	if _, _, ok := SelectHardwareEncoder(cands, 1, 0x8086); ok {
		t.Fatal("Intel capture LUID must not select NVENC")
	}
}

func TestSelectHardwareEncoderFallsBackOnceWithoutLUID(t *testing.T) {
	cands := []HWEncoderCandidate{
		{Name: "NVIDIA H.264 Encoder MFT"},
		{Name: "Intel Quick Sync Video H.264 Encoder MFT"},
	}
	var cache EncoderSelection
	got, reason, ok := SelectHardwareEncoderOnce(&cache, cands, 0, 0)
	if !ok || got.Name != "NVIDIA H.264 Encoder MFT" {
		t.Fatalf("missing LUID must fall back to the first activatable MFT, got %+v", got)
	}
	if reason == "" || !cache.Ready {
		t.Fatal("fallback choice must be cached")
	}
	again, _, _ := SelectHardwareEncoderOnce(&cache, []HWEncoderCandidate{{Name: "Intel Quick Sync Video H.264 Encoder MFT"}}, 0, 0)
	if again.Name != got.Name {
		t.Fatal("encoder selection must not change after the first decision")
	}
}

func TestAdapterLUIDPacksHighAndLow(t *testing.T) {
	if AdapterLUID(0x11, 0x22) != 0x2200000011 {
		t.Fatalf("packed LUID = %#x", AdapterLUID(0x11, 0x22))
	}
}
