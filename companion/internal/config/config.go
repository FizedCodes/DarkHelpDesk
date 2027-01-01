package config

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	ServiceName        = "DHDCompanionDC2"
	ServiceDisplayName = "DarkHelpDesk Companion (DC2)"
	WatchdogTaskName   = "DarkHelpDesk Companion DC2 Watchdog"
	InstallDirName     = "DarkHelpDesk Companion DC2"
	LogDirName         = "DarkHelpDesk-DC2"
	ConfigFileName     = "dc2.json"
	DefaultHealthSec   = 120
	DefaultProbePort   = 3844
	DefaultDDNSHost    = "ho44746.glddns.com"
	DefaultDDNSPort    = 47822
	DefaultSSHUser     = "dhd-dc2"
	DefaultFriendSSH   = 22
)

// File is the per-PC companion config written by the Lab installer bundle.
type File struct {
	HostID            string `json:"hostId"`
	HostName          string `json:"hostName"`
	Hostname          string `json:"hostname"`
	LabTailscaleHost  string `json:"labTailscaleHost"`
	LabZeroTierIP     string `json:"labZeroTierIp"`
	LabProbePort      int    `json:"labProbePort"`
	DDNSHost          string `json:"ddnsHost"`
	DDNSPort          int    `json:"ddnsPort"`
	SSHUser           string `json:"sshUser"`
	LabHostKey        string `json:"labHostKey"`
	PrivateKeyPEM     string `json:"privateKeyPem"`
	ReverseSSHPort    int    `json:"reverseSshPort"`
	ReverseWebRTCPort int    `json:"reverseWebrtcPort"`
	ReverseVNCPort    int    `json:"reverseVncPort"`
	FriendSSHPort     int    `json:"friendSshPort"`
	HealthIntervalSec int    `json:"healthIntervalSec"`
	ProvisionToken    string `json:"provisionToken"`
}

func Default() File {
	return File{
		LabTailscaleHost:  "lab.mouse-rudd.ts.net",
		LabProbePort:      DefaultProbePort,
		DDNSHost:          DefaultDDNSHost,
		DDNSPort:          DefaultDDNSPort,
		SSHUser:           DefaultSSHUser,
		FriendSSHPort:     DefaultFriendSSH,
		HealthIntervalSec: DefaultHealthSec,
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
	if strings.TrimSpace(c.DDNSHost) == "" {
		return fmt.Errorf("ddnsHost is required")
	}
	if c.DDNSPort < 1 || c.DDNSPort > 65535 {
		return fmt.Errorf("ddnsPort must be 1-65535")
	}
	if strings.TrimSpace(c.SSHUser) == "" {
		return fmt.Errorf("sshUser is required")
	}
	if strings.TrimSpace(c.LabHostKey) == "" {
		return fmt.Errorf("labHostKey pin is required")
	}
	if strings.TrimSpace(c.PrivateKeyPEM) == "" {
		return fmt.Errorf("privateKeyPem is required")
	}
	if c.ReverseSSHPort < 1 || c.ReverseSSHPort > 65535 {
		return fmt.Errorf("reverseSshPort must be 1-65535")
	}
	if c.FriendSSHPort < 1 || c.FriendSSHPort > 65535 {
		return fmt.Errorf("friendSshPort must be 1-65535")
	}
	if c.LabProbePort < 1 || c.LabProbePort > 65535 {
		return fmt.Errorf("labProbePort must be 1-65535")
	}
	if c.HealthIntervalSec < 30 {
		return fmt.Errorf("healthIntervalSec must be at least 30")
	}
	if strings.TrimSpace(c.LabTailscaleHost) == "" && strings.TrimSpace(c.LabZeroTierIP) == "" {
		return fmt.Errorf("labTailscaleHost or labZeroTierIp is required")
	}
	return nil
}

func FindConfigPath() string {
	if env := strings.TrimSpace(os.Getenv("DHD_DC2_CONFIG")); env != "" {
		return env
	}
	exe, err := os.Executable()
	if err == nil {
		candidate := filepath.Join(filepath.Dir(exe), ConfigFileName)
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return ConfigFileName
}

func InstallDir() string {
	if dir := strings.TrimSpace(os.Getenv("DHD_DC2_INSTALL_DIR")); dir != "" {
		return dir
	}
	programFiles := os.Getenv("ProgramFiles")
	if programFiles == "" {
		programFiles = `C:\Program Files`
	}
	return filepath.Join(programFiles, InstallDirName)
}

func LogDir() string {
	return filepath.Join(os.TempDir(), LogDirName)
}
