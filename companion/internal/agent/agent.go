package agent

import (
	"fmt"
	"math/rand"
	"sync"
	"time"

	"darkhelpdesk/companion/internal/backoff"
	"darkhelpdesk/companion/internal/config"
	"darkhelpdesk/companion/internal/health"
	dclog "darkhelpdesk/companion/internal/log"
	"darkhelpdesk/companion/internal/tunnel"
)

type Runtime struct {
	cfg     config.File
	machine *health.Machine
	prober  health.Prober
	mu      sync.Mutex
	session *tunnel.Session
	fails   int
	nextTry time.Time
	stop    chan struct{}
}

func New(cfg config.File) *Runtime {
	return &Runtime{
		cfg:     cfg,
		machine: health.NewMachine(),
		prober: health.Prober{
			TailscaleHost: cfg.LabTailscaleHost,
			ZeroTierIP:    cfg.LabZeroTierIP,
			ProbePort:     cfg.LabProbePort,
			Timeout:       3 * time.Second,
		},
		stop: make(chan struct{}),
	}
}

func (r *Runtime) Stop() {
	select {
	case <-r.stop:
	default:
		close(r.stop)
	}
	r.closeTunnel("shutdown")
}

func (r *Runtime) Run() {
	interval := time.Duration(r.cfg.HealthIntervalSec) * time.Second
	if interval < 30*time.Second {
		interval = 2 * time.Minute
	}
	r.tick()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-r.stop:
			return
		case <-ticker.C:
			r.tick()
		}
	}
}

func (r *Runtime) tick() {
	probe := r.prober.Probe()
	decision := r.machine.Step(health.Observation{MeshUp: probe.MeshUp})
	dclog.Info("health check", map[string]any{
		"meshUp":          probe.MeshUp,
		"via":             probe.Via,
		"wantTunnel":      decision.WantTunnel,
		"tearDown":        decision.TearDownTunnel,
		"consecutiveUp":   decision.ConsecutiveUp,
		"consecutiveDown": decision.ConsecutiveDown,
		"reason":          decision.Reason,
		"errors":          probe.Errors,
	})
	if decision.TearDownTunnel || (!decision.WantTunnel && r.tunnelAlive()) {
		if decision.TearDownTunnel || probe.MeshUp && decision.ConsecutiveUp >= health.DebounceCount {
			r.closeTunnel("mesh recovered")
		}
	}
	if decision.WantTunnel {
		r.ensureTunnel()
	}
}

func (r *Runtime) tunnelAlive() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.session != nil && r.session.Alive()
}

func (r *Runtime) ensureTunnel() {
	r.mu.Lock()
	if r.session != nil && r.session.Alive() {
		r.mu.Unlock()
		return
	}
	if time.Now().Before(r.nextTry) {
		wait := time.Until(r.nextTry)
		r.mu.Unlock()
		dclog.Info("tunnel backoff", map[string]any{"waitMs": wait.Milliseconds()})
		return
	}
	r.mu.Unlock()

	session, err := tunnel.Dial(tunnel.Options{
		Host:       r.cfg.DDNSHost,
		Port:       r.cfg.DDNSPort,
		User:       r.cfg.SSHUser,
		PrivatePEM: r.cfg.PrivateKeyPEM,
		HostKeyPin: r.cfg.LabHostKey,
		Timeout:    20 * time.Second,
		Forwards: []tunnel.Forward{
			{RemotePort: r.cfg.ReverseSSHPort, LocalHost: "127.0.0.1", LocalPort: r.cfg.FriendSSHPort},
			{RemotePort: r.cfg.ReverseWebRTCPort, LocalHost: "127.0.0.1", LocalPort: 5910},
			{RemotePort: r.cfg.ReverseVNCPort, LocalHost: "127.0.0.1", LocalPort: 5900},
		},
	})
	r.mu.Lock()
	defer r.mu.Unlock()
	if err != nil {
		r.fails++
		delay := backoff.Next(r.fails, backoff.DefaultBase, backoff.DefaultMax, backoff.DefaultJitter, rand.New(rand.NewSource(time.Now().UnixNano())))
		r.nextTry = time.Now().Add(delay)
		dclog.Error("reverse tunnel failed", map[string]any{"error": err.Error(), "failures": r.fails, "retryMs": delay.Milliseconds()})
		return
	}
	r.session = session
	r.fails = 0
	r.nextTry = time.Time{}
	dclog.Info("reverse tunnel established", map[string]any{
		"ddns":            fmt.Sprintf("%s:%d", r.cfg.DDNSHost, r.cfg.DDNSPort),
		"reverseSshPort":  r.cfg.ReverseSSHPort,
		"reverseWebrtc":   r.cfg.ReverseWebRTCPort,
		"reverseVncPort":  r.cfg.ReverseVNCPort,
		"friendSshPort":   r.cfg.FriendSSHPort,
	})
	go func() {
		session.Wait()
		r.mu.Lock()
		if r.session == session {
			r.session = nil
		}
		r.mu.Unlock()
		dclog.Warn("reverse tunnel closed", nil)
	}()
}

func (r *Runtime) closeTunnel(reason string) {
	r.mu.Lock()
	session := r.session
	r.session = nil
	r.mu.Unlock()
	if session != nil {
		session.Close()
		dclog.Info("reverse tunnel torn down", map[string]any{"reason": reason})
	}
}
