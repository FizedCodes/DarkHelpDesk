package encode

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSelectCrossAdapterShareOnlyWhenLUIDsDiffer(t *testing.T) {
	if SelectCrossAdapterShare(ShareInput{FlagOn: true, CaptureLUID: 0x147b0, EncoderLUID: 0x147b0}) {
		t.Fatal("single-GPU machines must stay on the existing path")
	}
	if !SelectCrossAdapterShare(ShareInput{FlagOn: true, CaptureLUID: 0x13adb, EncoderLUID: 0x147b0}) {
		t.Fatal("hybrid Intel capture encoded on NVIDIA must select the shared path")
	}
	if !SelectCrossAdapterShare(ShareInput{FlagOn: true, CaptureLUID: 0x147b0, EncoderLUID: 0x13adb}) {
		t.Fatal("the reverse NVIDIA-to-Intel pair must also be eligible")
	}
	if SelectCrossAdapterShare(ShareInput{FlagOn: false, CaptureLUID: 0x13adb, EncoderLUID: 0x147b0}) {
		t.Fatal("kill switch must disable sharing")
	}
}

func TestShareProbeFailureFallsBackAndPersistsPair(t *testing.T) {
	dir := t.TempDir()
	SetBlacklistPathForTest(filepath.Join(dir, "mft-blacklist.json"))
	ResetShareProbesForTest()
	pair := SharePair{CaptureLUID: 0x13adb, EncoderLUID: 0x147b0, CaptureDriver: "31.0.1", EncoderDriver: "32.0.1", CaptureVendor: 0x8086, EncoderVendor: 0x10DE}
	backend := &fakeShareBackend{fail: errString("OpenSharedResource1 0x80070057")}
	if _, err := ProbeCrossAdapterShare(pair, backend); err == nil {
		t.Fatal("probe failure must be reported")
	}
	if backend.probes != 1 {
		t.Fatalf("probe count=%d", backend.probes)
	}
	if !SharePairBlacklisted(pair) {
		t.Fatal("failed adapter pair must be persisted")
	}
	if BlacklistedLUID(pair.CaptureLUID, pair.CaptureDriver) {
		t.Fatal("a share-pair entry must not blacklist the capture adapter MFT")
	}
	data, err := os.ReadFile(filepath.Join(dir, "mft-blacklist.json"))
	if err != nil || len(data) == 0 {
		t.Fatalf("blacklist file missing: %v", err)
	}
}

func TestLaterSessionSkipsBlacklistedSharePair(t *testing.T) {
	dir := t.TempDir()
	SetBlacklistPathForTest(filepath.Join(dir, "mft-blacklist.json"))
	ResetShareProbesForTest()
	pair := SharePair{CaptureLUID: 0x13adb, EncoderLUID: 0x147b0, CaptureDriver: "31.0.1", EncoderDriver: "32.0.1"}
	RememberSharePair(pair)
	ReloadBlacklistForTest()
	ResetShareProbesForTest()
	backend := &fakeShareBackend{method: "d3d12"}
	if _, err := ProbeCrossAdapterShare(pair, backend); err == nil {
		t.Fatal("blacklisted pair must skip the shared path")
	}
	if backend.probes != 0 {
		t.Fatal("a later session must not probe a blacklisted pair again")
	}
	if SelectCrossAdapterShare(ShareInput{FlagOn: true, CaptureLUID: pair.CaptureLUID, EncoderLUID: pair.EncoderLUID, Blacklisted: true}) {
		t.Fatal("blacklisted pair must fall back to readback")
	}
}

func TestShareLabelAndKillSwitch(t *testing.T) {
	got := ShareConvertLabel(0x8086, 0x10DE)
	if got != "GPU shared (Intel→NVIDIA)" {
		t.Fatalf("label=%q", got)
	}
	if TilePathLabel("NVENC CPU", got) != "NVENC · GPU shared (Intel→NVIDIA)" {
		t.Fatalf("tile=%q", TilePathLabel("NVENC CPU", got))
	}
	if ShareConvertLabel(0x1002, 0x10DE) != "GPU shared (AMD→NVIDIA)" {
		t.Fatal("AMD iGPU to NVIDIA must stay vendor-neutral")
	}
	if ShareConvertLabel(0x8086, 0x1002) != "GPU shared (Intel→AMD)" {
		t.Fatal("Intel to AMD must stay vendor-neutral")
	}
	if SelectCrossAdapterShare(ShareInput{FlagOn: false, CaptureLUID: 1, EncoderLUID: 2}) {
		t.Fatal("kill switch")
	}
}
