package tunnel

import (
	"fmt"
	"strings"
	"time"

	"dhd-connectivity-agent/internal/config"
)

const (
	AliveInterval = 30
	AliveCountMax = 3
	BackoffBase   = 5 * time.Second
	BackoffMax    = 10 * time.Minute
)

// ReverseArgs builds the outbound IPv6 reverse-SSH command.
func ReverseArgs(cfg config.File, keyPath, knownHostsPath string) []string {
	return []string{
		"-N",
		"-R",
		fmt.Sprintf("127.0.0.1:%d:127.0.0.1:%d", cfg.ReverseSSHPort, cfg.HostSSHPort),
		"-i", keyPath,
		"-o", "IdentitiesOnly=yes",
		"-o", "BatchMode=yes",
		"-o", "PasswordAuthentication=no",
		"-o", "KbdInteractiveAuthentication=no",
		"-o", "StrictHostKeyChecking=yes",
		"-o", "UserKnownHostsFile=" + knownHostsPath,
		"-o", "GlobalKnownHostsFile=NUL",
		"-o", fmt.Sprintf("ServerAliveInterval=%d", AliveInterval),
		"-o", fmt.Sprintf("ServerAliveCountMax=%d", AliveCountMax),
		"-o", "ExitOnForwardFailure=yes",
		"-o", "AddressFamily=inet6",
		"-p", fmt.Sprintf("%d", cfg.LabIPv6Port),
		config.SSHDestination(cfg.SSHUser, cfg.LabIPv6Host),
	}
}

// ReverseArgsV4 builds the outbound IPv4 DDNS reverse-SSH command.
func ReverseArgsV4(cfg config.File, keyPath, knownHostsPath string) []string {
	return []string{
		"-N",
		"-R",
		fmt.Sprintf("127.0.0.1:%d:127.0.0.1:%d", cfg.IPv4ReverseSSHPort, cfg.HostSSHPort),
		"-i", keyPath,
		"-o", "IdentitiesOnly=yes",
		"-o", "BatchMode=yes",
		"-o", "PasswordAuthentication=no",
		"-o", "KbdInteractiveAuthentication=no",
		"-o", "StrictHostKeyChecking=yes",
		"-o", "UserKnownHostsFile=" + knownHostsPath,
		"-o", "GlobalKnownHostsFile=NUL",
		"-o", fmt.Sprintf("ServerAliveInterval=%d", AliveInterval),
		"-o", fmt.Sprintf("ServerAliveCountMax=%d", AliveCountMax),
		"-o", "ExitOnForwardFailure=yes",
		"-o", "AddressFamily=inet",
		"-p", fmt.Sprintf("%d", cfg.LabDdnsPort),
		config.SSHDestination(cfg.SSHUser, cfg.LabDdnsHost),
	}
}

func Backoff(failures int) time.Duration {
	if failures < 1 {
		failures = 1
	}
	delay := BackoffBase
	for i := 1; i < failures; i++ {
		delay *= 2
		if delay >= BackoffMax {
			return BackoffMax
		}
	}
	if delay > BackoffMax {
		return BackoffMax
	}
	return delay
}

func CommandLine(sshExe string, args []string) string {
	return sshExe + " " + strings.Join(args, " ")
}
