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
	"dhd-connectivity-agent/internal/watchdog"
)

// Status is written to status.json for Lab to read over SSH.
type Status struct {
	HostID       string `json:"hostId"`
	MeshUp       bool   `json:"meshUp"`
	MeshVia      string `json:"meshVia,omitempty"`
	IPv6Tunnel   string `json:"ipv6Tunnel"`
	IPv4Tunnel   string `json:"ipv4Tunnel"`
	SessionPath  string `json:"sessionPath"`
	LastSeen     string `json:"lastSeen"`
	LivePaths    int    `json:"livePaths"`
	RelayEnabled bool   `json:"relayEnabled"`
	LastError    string `json:"lastError,omitempty"`
}

// Runtime owns independent reverse tunnels, mesh health checks, and watchdogs.
type Runtime struct {
	Dir    string
	Logger *log.Logger
	SSHExe string

	ipv6 tunnel.Leg
	ipv4 tunnel.Leg

	mu            sync.Mutex
	lastNoIPv6Log time.Time
	stop          chan struct{}
}

func New(dir string, logger *log.Logger) *Runtime {
	sshExe := "ssh"
	if windir := os.Getenv("SystemRoot"); windir != "" {
		candidate := filepath.Join(windir, "System32", "OpenSSH", "ssh.exe")
		if _, err := os.Stat(candidate); err == nil {
			sshExe = candidate
		}
	}
	return &Runtime{
		Dir:    dir,
		Logger: logger,
		SSHExe: sshExe,
		ipv6:   tunnel.Leg{Name: "ipv6"},
		ipv4:   tunnel.Leg{Name: "ipv4"},
		stop:   make(chan struct{}),
	}
}

func (r *Runtime) Stop() {
	select {
	case <-r.stop:
	default:
		close(r.stop)
	}
	r.ipv6.Kill()
	r.ipv4.Kill()
}

func (r *Runtime) Run() {
	cfg, err := config.Load(filepath.Join(r.Dir, config.ConfigFileName))
	if err != nil {
		r.Logger.Printf("config error: %v", err)
		return
	}
	r.Logger.Printf("DHD Connectivity Agent started for %s", cfg.HostID)
	health := time.NewTicker(time.Duration(cfg.HealthInterval()) * time.Second)
	watch := time.NewTicker(2 * time.Second)
	defer health.Stop()
	defer watch.Stop()
	r.watch()
	go r.keepTunnels()
	r.tick(cfg)
	for {
		select {
		case <-r.stop:
			r.Logger.Printf("DHD Connectivity Agent stopping")
			return
		case <-watch.C:
			r.watch()
		case <-health.C:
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

func (r *Runtime) keepTunnels() {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	r.maintainTunnels()
	for {
		select {
		case <-r.stop:
			return
		case <-ticker.C:
			r.maintainTunnels()
		}
	}
}

func (r *Runtime) maintainTunnels() {
	cfg, err := config.Load(filepath.Join(r.Dir, config.ConfigFileName))
	if err != nil {
		r.Logger.Printf("config reload error: %v", err)
		return
	}
	r.ensureIPv6(cfg)
	r.ensureIPv4(cfg)
}

func (r *Runtime) watch() {
	started, err := watchdog.EnsureService(watchdog.WindowsServices{}, watchdog.SshdService)
	if err != nil {
		r.Logger.Printf("sshd watchdog: %v", err)
	} else if started {
		r.Logger.Printf("sshd was stopped; started it")
	}
	created, err := watchdog.EnsureTask(watchdog.WindowsTasks{ExePath: watchdog.AgentExe()}, watchdog.TaskName)
	if err != nil {
		r.Logger.Printf("watchdog task: %v", err)
	} else if created {
		r.Logger.Printf("recreated watchdog task %s", watchdog.TaskName)
	}
}

func (r *Runtime) tick(cfg config.File) {
	r.handleReconnect()
	meshUp, meshVia := mesh.Probe(cfg, 3*time.Second)
	ipv6 := routes.IPv6Down
	if r.ipv6.Alive() {
		ipv6 = routes.IPv6Up
	} else if r.lastIPv6Unavailable() {
		ipv6 = routes.IPv6Unavailable
	}
	ipv4 := routes.IPv6Down
	if r.ipv4.Alive() {
		ipv4 = routes.IPv6Up
	}
	snap := routes.Decide(meshUp, ipv6, ipv4 == routes.IPv6Up)
	status := Status{
		HostID:       cfg.HostID,
		MeshUp:       meshUp,
		MeshVia:      meshVia,
		IPv6Tunnel:   string(snap.IPv6),
		IPv4Tunnel:   string(ipv4),
		SessionPath:  snap.Session,
		LastSeen:     time.Now().UTC().Format(time.RFC3339),
		LivePaths:    snap.LivePaths,
		RelayEnabled: false,
	}
	raw, _ := json.MarshalIndent(status, "", "  ")
	_ = os.WriteFile(filepath.Join(r.Dir, config.StatusFileName), append(raw, '\n'), 0o644)
}

func (r *Runtime) ensureIPv6(cfg config.File) routes.IPv6State {
	if r.ipv6.Alive() {
		return routes.IPv6Up
	}
	now := time.Now()
	if now.Before(r.ipv6.NextRetry) {
		if r.ipv6.Failures > 0 && r.lastIPv6Unavailable() {
			return routes.IPv6Unavailable
		}
		return routes.IPv6Down
	}
	reachable, noIPv6, err := probeIPv6(cfg)
	if !reachable {
		r.ipv6.NoteFailure(now)
		if noIPv6 {
			r.ipv6.NextRetry = now.Add(time.Duration(config.NoIPv6RetrySec) * time.Second)
			r.mu.Lock()
			if r.lastNoIPv6Log.IsZero() || now.Sub(r.lastNoIPv6Log) > 10*time.Minute {
				r.Logger.Printf("IPv6 unavailable")
				r.lastNoIPv6Log = now
			}
			r.mu.Unlock()
			return routes.IPv6Unavailable
		}
		if err != nil {
			r.Logger.Printf("IPv6 tunnel target unreachable: %v", err)
		}
		return routes.IPv6Down
	}
	return r.startLeg(&r.ipv6, cfg, tunnel.ReverseArgs(cfg, r.keyPath(), r.knownPath()), "IPv6")
}

func (r *Runtime) ensureIPv4(cfg config.File) routes.IPv6State {
	if !cfg.DdnsEnabled || cfg.IPv4ReverseSSHPort == 0 {
		return routes.IPv6Down
	}
	if r.ipv4.Alive() {
		return routes.IPv6Up
	}
	now := time.Now()
	if now.Before(r.ipv4.NextRetry) {
		return routes.IPv6Down
	}
	if err := probeIPv4(cfg); err != nil {
		r.ipv4.NoteFailure(now)
		r.Logger.Printf("IPv4 tunnel target unreachable: %v", err)
		return routes.IPv6Down
	}
	return r.startLeg(&r.ipv4, cfg, tunnel.ReverseArgsV4(cfg, r.keyPath(), r.knownPath()), "IPv4")
}

func (r *Runtime) startLeg(leg *tunnel.Leg, cfg config.File, args []string, label string) routes.IPv6State {
	cmd := exec.Command(r.SSHExe, args...)
	hideWindow(cmd)
	if err := leg.Start(cmd); err != nil {
		leg.NoteFailure(time.Now())
		r.Logger.Printf("%s tunnel start failed: %v", label, err)
		return routes.IPv6Down
	}
	time.Sleep(1500 * time.Millisecond)
	if leg.Alive() {
		leg.NoteUp()
		r.Logger.Printf("%s reverse tunnel is up", label)
		return routes.IPv6Up
	}
	leg.NoteFailure(time.Now())
	r.Logger.Printf("%s reverse tunnel exited immediately", label)
	return routes.IPv6Down
}

func (r *Runtime) keyPath() string   { return filepath.Join(r.Dir, config.KeyFileName) }
func (r *Runtime) knownPath() string { return filepath.Join(r.Dir, config.KnownHostsFileName) }

func (r *Runtime) lastIPv6Unavailable() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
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
	if !hasGlobalIPv6() {
		return false, true, dialErr
	}
	return false, false, dialErr
}

func probeIPv4(cfg config.File) error {
	addr := net.JoinHostPort(strings.TrimSpace(cfg.LabDdnsHost), fmt.Sprintf("%d", cfg.LabDdnsPort))
	conn, err := net.DialTimeout("tcp4", addr, 4*time.Second)
	if err != nil {
		return err
	}
	return conn.Close()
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

// KillLegForTest stops one tunnel without touching the other.
func (r *Runtime) KillLegForTest(name string) {
	if name == "ipv4" {
		r.ipv4.Kill()
		return
	}
	r.ipv6.Kill()
}

func (r *Runtime) LegAliveForTest(name string) bool {
	if name == "ipv4" {
		return r.ipv4.Alive()
	}
	return r.ipv6.Alive()
}
