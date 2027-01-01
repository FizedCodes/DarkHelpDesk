package agent

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"dhd-connectivity-agent/internal/config"
	"dhd-connectivity-agent/internal/log"
	"dhd-connectivity-agent/internal/mesh"
	"dhd-connectivity-agent/internal/routes"
	"dhd-connectivity-agent/internal/tunnel"
)

// Status is written to status.json for Lab to read over SSH.
type Status struct {
	HostID       string `json:"hostId"`
	MeshUp       bool   `json:"meshUp"`
	MeshVia      string `json:"meshVia,omitempty"`
	IPv6Tunnel   string `json:"ipv6Tunnel"`
	SessionPath  string `json:"sessionPath"`
	LastSeen     string `json:"lastSeen"`
	LivePaths    int    `json:"livePaths"`
	RelayEnabled bool   `json:"relayEnabled"`
	LastError    string `json:"lastError,omitempty"`
}

// Runtime owns the warm IPv6 tunnel and mesh health checks.
type Runtime struct {
	Dir    string
	Logger *log.Logger
	SSHExe string

	mu           sync.Mutex
	cmd          *exec.Cmd
	failures     int
	nextRetry    time.Time
	lastNoIPv6Log time.Time
	stop         chan struct{}
}

func New(dir string, logger *log.Logger) *Runtime {
	sshExe := "ssh"
	if windir := os.Getenv("SystemRoot"); windir != "" {
		candidate := filepath.Join(windir, "System32", "OpenSSH", "ssh.exe")
		if _, err := os.Stat(candidate); err == nil {
			sshExe = candidate
		}
	}
	return &Runtime{Dir: dir, Logger: logger, SSHExe: sshExe, stop: make(chan struct{})}
}

func (r *Runtime) Stop() {
	select {
	case <-r.stop:
	default:
		close(r.stop)
	}
	r.killTunnel()
}

func (r *Runtime) Run() {
	cfg, err := config.Load(filepath.Join(r.Dir, config.ConfigFileName))
	if err != nil {
		r.Logger.Printf("config error: %v", err)
		return
	}
	r.Logger.Printf("DHD Connectivity Agent started for %s", cfg.HostID)
	ticker := time.NewTicker(time.Duration(cfg.HealthInterval()) * time.Second)
	defer ticker.Stop()
	r.tick(cfg)
	for {
		select {
		case <-r.stop:
			r.Logger.Printf("DHD Connectivity Agent stopping")
			return
		case <-ticker.C:
			loaded, err := config.Load(filepath.Join(r.Dir, config.ConfigFileName))
			if err != nil {
				r.Logger.Printf("config reload error: %v", err)
				continue
			}
			cfg = loaded
			r.tick(cfg)
		}
	}
}

func (r *Runtime) tick(cfg config.File) {
	r.handleReconnect()
	meshUp, meshVia := mesh.Probe(cfg, 3*time.Second)
	ipv6 := r.ensureTunnel(cfg)
	snap := routes.Decide(meshUp, ipv6)
	status := Status{
		HostID:       cfg.HostID,
		MeshUp:       meshUp,
		MeshVia:      meshVia,
		IPv6Tunnel:   string(snap.IPv6),
		SessionPath:  snap.Session,
		LastSeen:     time.Now().UTC().Format(time.RFC3339),
		LivePaths:    snap.LivePaths,
		RelayEnabled: false,
	}
	raw, _ := json.MarshalIndent(status, "", "  ")
	_ = os.WriteFile(filepath.Join(r.Dir, config.StatusFileName), append(raw, '\n'), 0o644)
}

func (r *Runtime) ensureTunnel(cfg config.File) routes.IPv6State {
	if r.tunnelAlive() {
		return routes.IPv6Up
	}
	now := time.Now()
	if now.Before(r.nextRetry) {
		if r.failures > 0 && r.lastIPv6Unavailable() {
			return routes.IPv6Unavailable
		}
		return routes.IPv6Down
	}
	reachable, noIPv6, err := probeIPv6(cfg)
	if !reachable {
		r.failures++
		if noIPv6 {
			r.nextRetry = now.Add(time.Duration(config.NoIPv6RetrySec) * time.Second)
			if r.lastNoIPv6Log.IsZero() || now.Sub(r.lastNoIPv6Log) > 10*time.Minute {
				r.Logger.Printf("IPv6 unavailable")
				r.lastNoIPv6Log = now
			}
			return routes.IPv6Unavailable
		}
		r.nextRetry = now.Add(tunnel.Backoff(r.failures))
		if err != nil {
			r.Logger.Printf("IPv6 tunnel target unreachable: %v", err)
		}
		return routes.IPv6Down
	}
	if err := r.startTunnel(cfg); err != nil {
		r.failures++
		r.nextRetry = now.Add(tunnel.Backoff(r.failures))
		r.Logger.Printf("IPv6 tunnel start failed: %v", err)
		return routes.IPv6Down
	}
	time.Sleep(1500 * time.Millisecond)
	if r.tunnelAlive() {
		r.failures = 0
		r.nextRetry = time.Time{}
		r.Logger.Printf("IPv6 reverse tunnel is up")
		return routes.IPv6Up
	}
	r.failures++
	r.nextRetry = now.Add(tunnel.Backoff(r.failures))
	r.Logger.Printf("IPv6 reverse tunnel exited immediately")
	return routes.IPv6Down
}

func (r *Runtime) lastIPv6Unavailable() bool {
	return !r.lastNoIPv6Log.IsZero() && time.Since(r.lastNoIPv6Log) < time.Duration(config.NoIPv6RetrySec)*time.Second
}

func probeIPv6(cfg config.File) (reachable bool, noIPv6 bool, err error) {
	host := strings.TrimPrefix(strings.TrimSuffix(strings.TrimSpace(cfg.LabIPv6Host), "]"), "[")
	addr := net.JoinHostPort(host, fmt.Sprintf("%d", cfg.LabIPv6Port))
	conn, dialErr := net.DialTimeout("tcp6", addr, 4*time.Second)
	if dialErr == nil {
		_ = conn.Close()
		return true, false, nil
	}
	msg := strings.ToLower(dialErr.Error())
	if strings.Contains(msg, "network is unreachable") ||
		strings.Contains(msg, "no route") ||
		strings.Contains(msg, "address family") ||
		strings.Contains(msg, "cannot assign") {
		return false, true, dialErr
	}
	// If the host has no global IPv6 address, treat as unavailable.
	if !hasGlobalIPv6() {
		return false, true, dialErr
	}
	return false, false, dialErr
}

func hasGlobalIPv6() bool {
	ifaces, err := net.Interfaces()
	if err != nil {
		return false
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, addr := range addrs {
			ipnet, ok := addr.(*net.IPNet)
			if !ok || ipnet.IP.To4() != nil {
				continue
			}
			if ipnet.IP.IsGlobalUnicast() && !ipnet.IP.IsPrivate() {
				return true
			}
		}
	}
	return false
}

func (r *Runtime) startTunnel(cfg config.File) error {
	r.killTunnel()
	keyPath := filepath.Join(r.Dir, config.KeyFileName)
	known := filepath.Join(r.Dir, config.KnownHostsFileName)
	args := tunnel.ReverseArgs(cfg, keyPath, known)
	cmd := exec.Command(r.SSHExe, args...)
	cmd.Stdout = nil
	cmd.Stderr = nil
	hideWindow(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	r.mu.Lock()
	r.cmd = cmd
	r.mu.Unlock()
	go func() {
		_ = cmd.Wait()
		r.mu.Lock()
		if r.cmd == cmd {
			r.cmd = nil
		}
		r.mu.Unlock()
	}()
	return nil
}

func (r *Runtime) tunnelAlive() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.cmd != nil && r.cmd.Process != nil && r.cmd.ProcessState == nil
}

func (r *Runtime) killTunnel() {
	r.mu.Lock()
	cmd := r.cmd
	r.cmd = nil
	r.mu.Unlock()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

func (r *Runtime) handleReconnect() {
	reqPath := mesh.RequestPath(r.Dir)
	raw, err := os.ReadFile(reqPath)
	if err != nil {
		return
	}
	_ = os.Remove(reqPath)
	var req mesh.ReconnectRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		r.writeReconnect(mesh.ReconnectResult{OK: false, Error: "invalid reconnect request", At: time.Now().UTC().Format(time.RFC3339)})
		return
	}
	r.Logger.Printf("manual mesh reconnect requested")
	result := mesh.RestartServices(req.Services)
	result.ID = req.ID
	r.writeReconnect(result)
}

func (r *Runtime) writeReconnect(result mesh.ReconnectResult) {
	raw, _ := json.MarshalIndent(result, "", "  ")
	_ = os.WriteFile(mesh.ResultPath(r.Dir), append(raw, '\n'), 0o644)
}
