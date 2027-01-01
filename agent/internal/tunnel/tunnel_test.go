package tunnel

import (
	"strings"
	"testing"
	"time"

	"dhd-connectivity-agent/internal/config"
)

func TestReverseArgsPinAndForward(t *testing.T) {
	cfg := config.Default()
	cfg.HostID = "h1"
	cfg.ReverseSSHPort = 23000
	args := ReverseArgs(cfg, `C:\ProgramData\DarkHelpDesk\ConnectivityAgent\host_ed25519`, `C:\ProgramData\DarkHelpDesk\ConnectivityAgent\known_hosts`)
	joined := strings.Join(args, " ")
	for _, want := range []string{
		"-N",
		"127.0.0.1:23000:127.0.0.1:22",
		"ExitOnForwardFailure=yes",
		"ServerAliveInterval=30",
		"ServerAliveCountMax=3",
		"StrictHostKeyChecking=yes",
		"AddressFamily=inet6",
		"dhd-dc2@[2600:4040:7cd9:7100::110]",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing %s in %s", want, joined)
		}
	}
	if Backoff(1) != 5*time.Second {
		t.Fatalf("backoff %s", Backoff(1))
	}
	if Backoff(20) != BackoffMax {
		t.Fatalf("capped backoff %s", Backoff(20))
	}
}

func TestReverseArgsV4UsesDdnsAndSeparatePort(t *testing.T) {
	cfg := config.Default()
	cfg.HostID = "h1"
	cfg.ReverseSSHPort = 23000
	cfg.IPv4ReverseSSHPort = 23001
	args := ReverseArgsV4(cfg, `C:\key`, `C:\known_hosts`)
	joined := strings.Join(args, " ")
	for _, want := range []string{
		"127.0.0.1:23001:127.0.0.1:22",
		"AddressFamily=inet",
		"dhd-dc2@ho44746.glddns.com",
		"-p 47822",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing %s in %s", want, joined)
		}
	}
	if strings.Contains(joined, "AddressFamily=inet6") {
		t.Fatal("IPv4 tunnel must not force inet6")
	}
}
