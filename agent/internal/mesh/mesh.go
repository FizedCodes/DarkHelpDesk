package mesh

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"dhd-connectivity-agent/internal/config"
)

// Probe reports whether Lab is reachable over Tailscale or ZeroTier.
// It never restarts those services.
func Probe(cfg config.File, timeout time.Duration) (bool, string) {
	targets := []struct {
		host string
		port int
		name string
	}{}
	if host := strings.TrimSpace(cfg.LabTailscaleHost); host != "" {
		targets = append(targets, struct {
			host string
			port int
			name string
		}{host, cfg.LabProbePort, "tailscale"})
	}
	if host := strings.TrimSpace(cfg.LabZeroTierIP); host != "" {
		targets = append(targets, struct {
			host string
			port int
			name string
		}{host, cfg.LabProbePort, "zerotier"})
	}
	for _, target := range targets {
		conn, err := net.DialTimeout("tcp", net.JoinHostPort(target.host, itoa(target.port)), timeout)
		if err == nil {
			_ = conn.Close()
			return true, target.name
		}
	}
	return false, ""
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [12]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

// ReconnectRequest is written by Lab over whichever path is up.
type ReconnectRequest struct {
	ID       string   `json:"id"`
	Services []string `json:"services"`
}

// ReconnectResult is written after a manual mesh restart.
type ReconnectResult struct {
	ID        string   `json:"id"`
	OK        bool     `json:"ok"`
	Restarted []string `json:"restarted"`
	Error     string   `json:"error,omitempty"`
	At        string   `json:"at"`
}

// RestartServices restarts ZeroTier One and/or Tailscale. Manual path only.
func RestartServices(names []string) ReconnectResult {
	wanted := names
	if len(wanted) == 0 {
		wanted = []string{"zerotier", "tailscale"}
	}
	result := ReconnectResult{OK: true, At: time.Now().UTC().Format(time.RFC3339)}
	for _, name := range wanted {
		svc := serviceName(name)
		if svc == "" {
			result.OK = false
			result.Error = "unknown mesh service " + name
			continue
		}
		if err := restartService(svc); err != nil {
			result.OK = false
			result.Error = err.Error()
			continue
		}
		result.Restarted = append(result.Restarted, svc)
	}
	return result
}

func serviceName(name string) string {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "zerotier", "zerotierone", "zerotier one":
		return "ZeroTierOneService"
	case "tailscale":
		return "Tailscale"
	default:
		return ""
	}
}

func restartService(name string) error {
	stop := exec.Command("sc.exe", "stop", name)
	_ = stop.Run()
	time.Sleep(2 * time.Second)
	start := exec.Command("sc.exe", "start", name)
	out, err := start.CombinedOutput()
	if err != nil {
		return errWithOutput(name, err, out)
	}
	return nil
}

func errWithOutput(name string, err error, out []byte) error {
	msg := strings.TrimSpace(string(out))
	if msg == "" {
		return err
	}
	return &restartError{name: name, detail: msg}
}

type restartError struct {
	name   string
	detail string
}

func (e *restartError) Error() string {
	return e.name + ": " + e.detail
}

func RequestPath(dir string) string { return filepath.Join(dir, config.ReconnectReqName) }
func ResultPath(dir string) string  { return filepath.Join(dir, config.ReconnectResName) }

func RequestExists(dir string) bool {
	_, err := os.Stat(RequestPath(dir))
	return err == nil
}
