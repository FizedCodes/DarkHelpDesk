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
