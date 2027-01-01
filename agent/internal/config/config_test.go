package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestValidateAndIPv6Destination(t *testing.T) {
	cfg := Default()
	cfg.HostID = "host-a"
	cfg.ReverseSSHPort = 23000
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	if got := SSHDestination("dhd-dc2", "2600:4040:7cd9:7100::110"); got != "dhd-dc2@[2600:4040:7cd9:7100::110]" {
		t.Fatalf("destination %s", got)
	}
	if got := KnownHostsHost("[2600:4040:7cd9:7100::110]", 47822); got != "[2600:4040:7cd9:7100::110]:47822" {
		t.Fatalf("known_hosts host %s", got)
	}
	cfg.Relay.Enabled = true
	if err := cfg.Validate(); err == nil {
		t.Fatal("enabled relay must be rejected")
	}
}

func TestLoadRejectsMissingHost(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "agent.json")
	if err := os.WriteFile(path, []byte(`{"labIpv6Host":"2600:4040:7cd9:7100::110","labIpv6Port":47822,"sshUser":"dhd-dc2","reverseSshPort":23000,"hostSshPort":22}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(path); err == nil {
		t.Fatal("expected hostId validation error")
	}
}
