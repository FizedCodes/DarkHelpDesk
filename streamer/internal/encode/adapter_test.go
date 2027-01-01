package encode

import "testing"

func TestSelectHardwareEncoderMatchesCaptureLUID(t *testing.T) {
	cands := []HWEncoderCandidate{
		{Name: "Intel Quick Sync Video H.264 Encoder MFT", AdapterLUID: 1, VendorID: 0x8086},
		{Name: "NVIDIA H.264 Encoder MFT", AdapterLUID: 2, VendorID: 0x10DE},
	}
	got, reason, ok := SelectHardwareEncoder(cands, 1, 0x8086)
	if !ok {
		t.Fatalf("Intel capture must match QSV: %s", reason)
	}
	if got.AdapterLUID != 1 || EncoderVendor(got.Name) != encoderVendorQSV {
		t.Fatalf("got %+v", got)
	}
	got, reason, ok = SelectHardwareEncoder(cands, 2, 0x10DE)
	if !ok {
		t.Fatalf("NVIDIA capture must match NVENC: %s", reason)
	}
	if got.AdapterLUID != 2 || EncoderVendor(got.Name) != encoderVendorNVENC {
		t.Fatalf("got %+v", got)
	}
}

func TestSelectHardwareEncoderRefusesCrossAdapterWhenLUIDKnown(t *testing.T) {
	cands := []HWEncoderCandidate{
		{Name: "NVIDIA H.264 Encoder MFT", AdapterLUID: 9, VendorID: 0x10DE},
	}
	if _, _, ok := SelectHardwareEncoder(cands, 7, 0x8086); ok {
		t.Fatal("Intel capture LUID must not select NVENC")
	}
}

func TestOtherHardwareEncoderOnlyOnHybridHosts(t *testing.T) {
	single := []HWEncoderCandidate{
		{Name: "NVIDIA H.264 Encoder MFT", AdapterLUID: 2, VendorID: 0x10DE},
	}
	if HasOtherAdapterHardware(single, 2) {
		t.Fatal("single-adapter host must not expose another hardware encoder")
	}
	hybrid := []HWEncoderCandidate{
		{Name: "NVIDIA H.264 Encoder MFT", AdapterLUID: 2, VendorID: 0x10DE},
		{Name: "Intel Quick Sync Video H.264 Encoder MFT", AdapterLUID: 1, VendorID: 0x8086},
	}
	other, ok := OtherHardwareEncoder(hybrid, 1, HWEncoderCandidate{Name: "Intel Quick Sync Video H.264 Encoder MFT", AdapterLUID: 1})
	if !ok || other.AdapterLUID != 2 {
		t.Fatalf("hybrid Intel capture should fall back to NVENC CPU NV12, got %+v ok=%v", other, ok)
	}
}

func TestOtherAdapterLevelPicksDifferentLUID(t *testing.T) {
	const intel = 0x13adb
	const nvidia = 0x147b0
	cands := []HWEncoderCandidate{
		{Name: "Intel Quick Sync Video H.264 Encoder MFT", AdapterLUID: intel, VendorID: 0x8086},
		{Name: "NVIDIA H.264 Encoder MFT", AdapterLUID: nvidia, VendorID: 0x10DE},
	}
	other, ok := OtherHardwareEncoderOnCapture(cands, intel, 0x8086, HWEncoderCandidate{})
	if !ok || other.AdapterLUID != nvidia || EncoderVendor(other.Name) != encoderVendorNVENC {
		t.Fatalf("Intel monitor other-adapter level must pick NVENC luid %#x, got %+v ok=%v", nvidia, other, ok)
	}
	missingLUID := []HWEncoderCandidate{
		{Name: "Intel Quick Sync Video H.264 Encoder MFT", VendorID: 0x8086},
		{Name: "NVIDIA H.264 Encoder MFT", VendorID: 0x10DE},
	}
	other, ok = OtherHardwareEncoderOnCapture(missingLUID, intel, 0x8086, HWEncoderCandidate{})
	if !ok || EncoderVendor(other.Name) != encoderVendorNVENC {
		t.Fatalf("missing MFT LUID must still pick the other vendor, got %+v ok=%v", other, ok)
	}
}

func TestSelectHardwareEncoderUsesLUIDWhenVendorOrderDisagrees(t *testing.T) {
	// Fake two-adapter enumeration lists NVENC first. Capture LUIDs disagree
	// with that vendor order, so selection must follow the adapter LUID.
	const intel = 0x137e0
	const nvidia = 0x14729
	enumerated := []HWEncoderCandidate{
		{Name: "NVIDIA H.264 Encoder MFT", AdapterLUID: AssignMFTAdapterLUID(0, nvidia), VendorID: 0x10DE},
		{Name: "Intel Quick Sync Video H.264 Encoder MFT", AdapterLUID: AssignMFTAdapterLUID(0, intel), VendorID: 0x8086},
	}
	got, reason, ok := SelectHardwareEncoder(enumerated, intel, 0x8086)
	if !ok || got.AdapterLUID != intel || EncoderVendor(got.Name) != encoderVendorQSV {
		t.Fatalf("Intel capture 0x%x must select QSV, got %+v ok=%v reason=%s", intel, got, ok, reason)
	}
	got, reason, ok = SelectHardwareEncoder(enumerated, nvidia, 0x10DE)
	if !ok || got.AdapterLUID != nvidia || EncoderVendor(got.Name) != encoderVendorNVENC {
		t.Fatalf("NVIDIA capture 0x%x must select NVENC, got %+v ok=%v reason=%s", nvidia, got, ok, reason)
	}
	other, found := OtherHardwareEncoderOnCapture(enumerated, intel, 0x8086, HWEncoderCandidate{})
	if !found || other.AdapterLUID != nvidia {
		t.Fatalf("cross-adapter rung must stay later and pick the other LUID, got %+v found=%v", other, found)
	}
}

func TestAdapterLUIDPacksHighAndLow(t *testing.T) {
	if AdapterLUID(0x11, 0x22) != 0x2200000011 {
		t.Fatalf("packed LUID = %#x", AdapterLUID(0x11, 0x22))
	}
}
