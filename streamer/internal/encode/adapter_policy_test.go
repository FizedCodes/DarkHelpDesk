package encode

import "testing"

func TestNullQueryInterfaceIsFailure(t *testing.T) {
	if !QueryInterfaceFailed(0, 0) {
		t.Fatal("S_OK with a null interface must be a failure")
	}
	if QueryInterfaceFailed(0, 1) {
		t.Fatal("a live interface is not a failure")
	}
	if DuplicateRetryLimit() != 3 {
		t.Fatal("adapter duplication should retry three times")
	}
}

func TestVirtualAdaptersAreSkipped(t *testing.T) {
	if !SkipCaptureAdapter("Parsec Virtual Display Adapter", false) {
		t.Fatal("Parsec must be ignored")
	}
	if !SkipCaptureAdapter("Microsoft Basic Render Driver", true) {
		t.Fatal("software adapters must be ignored")
	}
	if SkipCaptureAdapter("NVIDIA GeForce GTX 1070", false) {
		t.Fatal("a physical NVIDIA adapter must stay eligible")
	}
}

func TestSingleIntelOutputStillTriesNVENCWhenNVIDIAIsPresent(t *testing.T) {
	present := []PhysicalAdapter{
		{Name: "Intel(R) UHD Graphics", Vendor: 0x8086, LUID: 0x13adb},
		{Name: "NVIDIA GeForce GTX 1070", Vendor: 0x10DE, LUID: 0x147b0},
		{Name: "Parsec Virtual Display Adapter", Vendor: 0x1414, Virtual: true},
	}
	if !OtherAdapterEncodeAvailable(present) {
		t.Fatal("a present NVIDIA adapter must enable other-adapter encode for a single Intel output")
	}
	ladder := EncoderLadder{AllowOtherHW: OtherAdapterEncodeAvailable(present)}
	if got := ladder.NoteMatchedHWFailure(); got != RungOtherHWCPU {
		t.Fatalf("matched Intel failure must try NVENC, got %s", got)
	}
	onlyIntel := []PhysicalAdapter{{Name: "Intel(R) UHD Graphics", Vendor: 0x8086}, {Name: "Intel(R) UHD Graphics #2", Vendor: 0x8086}}
	if OtherAdapterEncodeAvailable(onlyIntel) {
		t.Fatal("two Intel adapters are not an other-vendor encoder")
	}
}

func TestHybridEncodePolicyKeepsNVIDIAOnNVENC(t *testing.T) {
	if AllowCrossAdapterEncode(0x10DE, true) {
		t.Fatal("an NVIDIA display must stay on NVENC")
	}
	if !AllowCrossAdapterEncode(0x8086, true) {
		t.Fatal("an Intel display may fall back to NVENC")
	}
	if AllowCrossAdapterEncode(0x8086, false) {
		t.Fatal("a single-adapter host has no cross-adapter fallback")
	}
}
