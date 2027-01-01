package health

import (
	"fmt"
	"net"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

type ProbeResult struct {
	MeshUp     bool
	Via        string
	Tailscale  bool
	ZeroTier   bool
	ZeroTierPeer bool
	Errors     []string
}

type Prober struct {
	TailscaleHost string
	ZeroTierIP    string
	ProbePort     int
	Timeout       time.Duration
	Dial          func(network, address string, timeout time.Duration) (net.Conn, error)
	PeerCheck     func(labIP string) bool
}

func (p Prober) Probe() ProbeResult {
	timeout := p.Timeout
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	dial := p.Dial
	if dial == nil {
		dial = net.DialTimeout
	}
	port := p.ProbePort
	if port <= 0 {
		port = 3844
	}

	result := ProbeResult{}
	if host := strings.TrimSpace(p.TailscaleHost); host != "" {
		addr := net.JoinHostPort(host, fmt.Sprintf("%d", port))
		conn, err := dial("tcp", addr, timeout)
		if err == nil {
			_ = conn.Close()
			result.Tailscale = true
			result.MeshUp = true
			result.Via = "tailscale"
			return result
		}
		result.Errors = append(result.Errors, "tailscale "+addr+": "+err.Error())
	}

	if ip := strings.TrimSpace(p.ZeroTierIP); ip != "" {
		addr := net.JoinHostPort(ip, fmt.Sprintf("%d", port))
		conn, err := dial("tcp", addr, timeout)
		if err == nil {
			_ = conn.Close()
			result.ZeroTier = true
			result.MeshUp = true
			result.Via = "zerotier"
			return result
		}
		result.Errors = append(result.Errors, "zerotier "+addr+": "+err.Error())

		peerCheck := p.PeerCheck
		if peerCheck == nil {
			peerCheck = ZeroTierPeerOnline
		}
		if peerCheck(ip) {
			result.ZeroTierPeer = true
			result.MeshUp = true
			result.Via = "zerotier-peer"
			return result
		}
		result.Errors = append(result.Errors, "zerotier peer "+ip+" not listed as reachable")
	}

	return result
}

// ZeroTierPeerOnline treats a listed Lab peer as mesh-up. Lab currently blocks
// inbound ZeroTier connections, so a TCP probe to Lab can fail even when Lab
// can still SSH into this PC.
func ZeroTierPeerOnline(labIP string) bool {
	labIP = strings.TrimSpace(labIP)
	if labIP == "" {
		return false
	}
	candidates := [][]string{
		{"zerotier-cli", "peers"},
		{"zerotier-cli.bat", "peers"},
	}
	if runtime.GOOS == "windows" {
		candidates = append(candidates,
			[]string{`C:\ProgramData\ZeroTier\One\zerotier-cli.bat`, "peers"},
			[]string{`C:\Program Files (x86)\ZeroTier\One\zerotier-cli.bat`, "peers"},
		)
	}
	for _, args := range candidates {
		cmd := exec.Command(args[0], args[1:]...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			continue
		}
		if PeerOutputHasLab(string(out), labIP) {
			return true
		}
	}
	return false
}

func PeerOutputHasLab(output, labIP string) bool {
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		joined := strings.Join(fields, " ")
		if !strings.Contains(joined, labIP) {
			continue
		}
		upper := strings.ToUpper(joined)
		if strings.Contains(upper, "DIRECT") || strings.Contains(upper, "RELAY") {
			return true
		}
	}
	return false
}
