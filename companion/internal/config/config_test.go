package config

import (
	"os"
	"path/filepath"
	"testing"
)

func validFile() File {
	cfg := Default()
	cfg.HostID = "host-1"
	cfg.LabHostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly000000000000 lab"
	cfg.PrivateKeyPEM = "-----BEGIN TEST KEY-----\nMIIB\n-----END TEST KEY-----"
	cfg.ReverseSSHPort = 23000
	cfg.LabZeroTierIP = "10.241.0.2"
	return cfg
}

func TestValidateAcceptsCompleteConfig(t *testing.T) {
	if err := validFile().Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestValidateRejectsMissingPinAndKey(t *testing.T) {
	cfg := validFile()
	cfg.LabHostKey = ""
	if err := cfg.Validate(); err == nil {
		t.Fatal("expected missing host key pin to fail")
	}
	cfg = validFile()
	cfg.PrivateKeyPEM = ""
	if err := cfg.Validate(); err == nil {
		t.Fatal("expected missing private key to fail")
	}
}

func TestLoadRoundTrip(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, ConfigFileName)
	cfg := validFile()
	raw := []byte(`{
  "hostId": "host-1",
  "labHostKey": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly000000000000 lab",
  "privateKeyPem": "-----BEGIN TEST KEY-----\nMIIB\n-----END TEST KEY-----",
  "reverseSshPort": 23000,
  "labZeroTierIp": "10.241.0.2"
}`)
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.HostID != cfg.HostID || loaded.DDNSHost != DefaultDDNSHost || loaded.HealthIntervalSec != DefaultHealthSec {
		t.Fatalf("unexpected loaded config: %+v", loaded)
	}
}
