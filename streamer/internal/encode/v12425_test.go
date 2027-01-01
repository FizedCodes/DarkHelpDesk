package encode

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCrossAdapterFailureDoesNotBanMatchedNVENC(t *testing.T) {
	isolateBlacklist(t)
	nvenc := EncoderIdentity{LUID: 0x14729, CLSID: "{60F44560-5A20-4857-BFEF-D29773CB8040}", Driver: "32.0.15", Vendor: 0x10DE, Name: "NVIDIA H.264 Encoder MFT"}
	RememberCrossAdapter(0x137e0, nvenc)
	if Blacklisted(0x14729, nvenc.CLSID, nvenc.Driver) {
		t.Fatal("a cross-adapter failure must not ban matched NVENC")
	}
	if BlacklistedLUID(0x14729, nvenc.Driver) {
		t.Fatal("matched NVIDIA adapter must stay eligible")
	}
	if !CrossAdapterBlacklisted(0x137e0, 0x14729, nvenc.CLSID, nvenc.Driver) {
		t.Fatal("the failed cross-adapter combination must be recorded")
	}
	if CrossAdapterBlacklisted(0x14729, 0x14729, nvenc.CLSID, nvenc.Driver) {
		t.Fatal("matched capture must not inherit the cross-adapter ban")
	}
}

func TestOldBlacklistFileIsDiscarded(t *testing.T) {
	isolateBlacklist(t)
	path := currentBlacklistPath()
	payload := `[{"luid":83753,"clsid":"{60F44560-5A20-4857-BFEF-D29773CB8040}","driver":"32.0.15","at":"` + time.Now().UTC().Format(time.RFC3339Nano) + `","vendor":4318,"name":"NVIDIA H.264 Encoder MFT"}]`
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(payload), 0o644); err != nil {
		t.Fatal(err)
	}
	ReloadBlacklistForTest()
	if Blacklisted(83753, "{60F44560-5A20-4857-BFEF-D29773CB8040}", "32.0.15") {
		t.Fatal("NVIDIA entry written by the old cross-adapter ladder must be discarded")
	}
	if BlacklistedLUID(0x14729, "32.0.15") {
		t.Fatal("discarded blacklist must not skip matched NVENC")
	}
}

func TestClearBlacklistRemovesMatchedBan(t *testing.T) {
	isolateBlacklist(t)
	RememberBlacklist(0x14729, EncoderIdentity{LUID: 0x14729, CLSID: "nvenc", Driver: "1"})
	if !Blacklisted(0x14729, "nvenc", "1") {
		t.Fatal("matched ban missing")
	}
	ClearBlacklist()
	if Blacklisted(0x14729, "nvenc", "1") {
		t.Fatal("reset must clear the blacklist")
	}
}
