package config

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strings"
)

const (
	ServiceName        = "DHDConnectivityAgent"
	ServiceDisplayName = "DHD Connectivity Agent"
	ServiceDescription = "Keeps this PC reachable by DarkHelpDesk over the mesh and a warm IPv6 reverse SSH tunnel to Lab."
	InstallDirName     = "DHD Connectivity Agent"
	DataDirName        = "DarkHelpDesk"
	AgentDirName       = "ConnectivityAgent"
	ConfigFileName     = "agent.json"
	StatusFileName     = "status.json"
	LogFileName        = "agent.log"
	KeyFileName        = "host_ed25519"
	KnownHostsFileName = "known_hosts"
	ReconnectReqName   = "reconnect.request"
	ReconnectResName   = "reconnect.result"
	DefaultIPv6Host    = "2600:4040:7cd9:7100::110"
	DefaultIPv6Port    = 47822
	DefaultDdnsHost    = "ho44746.glddns.com"
	DefaultDdnsPort    = 47822
	DefaultSSHUser     = "dhd-dc2"
	DefaultHostSSH     = 22
	DefaultProbePort   = 3844
	DefaultHealthSec   = 30
	NoIPv6RetrySec     = 120
)

// LabHostKeyPins are the required Lab OpenSSH host-key fingerprints.
var LabHostKeyPins = []string{
	"SHA256:R7NVDCKGmr3pBspbzfL2jCpAFGV1iCLCC5HGFxA/7BE",
	"SHA256:ddsF1OcRHzhtMRlin8TDAhZM/lITTLFL0l+eHgMUp1Q",
}

// RelaySlot is a disabled, config-only placeholder for a future VPS relay.
type RelaySlot struct {
	Enabled bool   `json:"enabled"`
	Host    string `json:"host"`
	Port    int    `json:"port"`
}

// File is the per-PC agent config written by the Lab installer bundle.
type File struct {
	HostID              string    `json:"hostId"`
	HostName            string    `json:"hostName"`
	Hostname            string    `json:"hostname"`
	LabIPv6Host         string    `json:"labIpv6Host"`
	LabIPv6Port         int       `json:"labIpv6Port"`
	SSHUser             string    `json:"sshUser"`
	ReverseSSHPort      int       `json:"reverseSshPort"`
	IPv4ReverseSSHPort  int       `json:"ipv4ReverseSshPort"`
	LabDdnsHost         string    `json:"labDdnsHost"`
	LabDdnsPort         int       `json:"labDdnsPort"`
	DdnsEnabled         bool      `json:"ddnsEnabled"`
	HostSSHPort         int       `json:"hostSshPort"`
	LabTailscaleHost    string    `json:"labTailscaleHost"`
	LabZeroTierIP       string    `json:"labZeroTierIp"`
	LabProbePort        int       `json:"labProbePort"`
	HealthIntervalSec   int       `json:"healthIntervalSec"`
	HostKeyFingerprints []string  `json:"hostKeyFingerprints"`
	Relay               RelaySlot `json:"relay"`
}

func Default() File {
	return File{
		LabIPv6Host:         DefaultIPv6Host,
		LabIPv6Port:         DefaultIPv6Port,
		LabDdnsHost:         DefaultDdnsHost,
		LabDdnsPort:         DefaultDdnsPort,
		DdnsEnabled:         true,
		SSHUser:             DefaultSSHUser,
		HostSSHPort:         DefaultHostSSH,
		LabTailscaleHost:    "lab.mouse-rudd.ts.net",
		LabProbePort:        DefaultProbePort,
		HealthIntervalSec:   DefaultHealthSec,
		HostKeyFingerprints: append([]string{}, LabHostKeyPins...),
		Relay:               RelaySlot{Enabled: false},
	}
}

func Load(path string) (File, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return File{}, err
	}
	cfg := Default()
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return File{}, err
	}
	if err := cfg.Validate(); err != nil {
		return File{}, err
	}
	return cfg, nil
}

func (c File) Validate() error {
	if strings.TrimSpace(c.HostID) == "" {
		return fmt.Errorf("hostId is required")
	}
	if strings.TrimSpace(c.LabIPv6Host) == "" {
		return fmt.Errorf("labIpv6Host is required")
	}
	if c.LabIPv6Port < 1 || c.LabIPv6Port > 65535 {
		return fmt.Errorf("labIpv6Port is invalid")
	}
	if strings.TrimSpace(c.SSHUser) == "" {
		return fmt.Errorf("sshUser is required")
	}
	if c.ReverseSSHPort < 1 || c.ReverseSSHPort > 65535 {
		return fmt.Errorf("reverseSshPort is invalid")
	}
	if c.DdnsEnabled {
		if strings.TrimSpace(c.LabDdnsHost) == "" {
			return fmt.Errorf("labDdnsHost is required")
		}
		if c.LabDdnsPort < 1 || c.LabDdnsPort > 65535 {
			return fmt.Errorf("labDdnsPort is invalid")
		}
		if c.IPv4ReverseSSHPort != 0 && (c.IPv4ReverseSSHPort < 1 || c.IPv4ReverseSSHPort > 65535 || c.IPv4ReverseSSHPort == c.ReverseSSHPort) {
			return fmt.Errorf("ipv4ReverseSshPort is invalid")
		}
	}
	if c.HostSSHPort < 1 || c.HostSSHPort > 65535 {
		return fmt.Errorf("hostSshPort is invalid")
	}
	if c.Relay.Enabled {
		return fmt.Errorf("relay route is reserved and must stay disabled")
	}
	return nil
}

func (c File) HealthInterval() int {
	if c.HealthIntervalSec < 10 {
		return DefaultHealthSec
	}
	return c.HealthIntervalSec
}

// SSHDestination formats user@host, wrapping IPv6 literals in brackets.
func SSHDestination(user, host string) string {
	host = strings.TrimSpace(host)
	host = strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")
	if ip := net.ParseIP(host); ip != nil && ip.To4() == nil {
		return user + "@[" + host + "]"
	}
	return user + "@" + host
}

// KnownHostsHost formats the OpenSSH known_hosts host field.
func KnownHostsHost(host string, port int) string {
	host = strings.TrimSpace(host)
	host = strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")
	return fmt.Sprintf("[%s]:%d", host, port)
}
