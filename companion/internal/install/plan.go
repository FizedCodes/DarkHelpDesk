package install

import (
	"fmt"
	"path/filepath"
	"strings"

	"darkhelpdesk/companion/internal/config"
)

type Paths struct {
	InstallDir string
	ExePath    string
	ConfigPath string
	LogDir     string
}

func ResolvePaths(installDir string) Paths {
	if strings.TrimSpace(installDir) == "" {
		installDir = config.InstallDir()
	}
	return Paths{
		InstallDir: installDir,
		ExePath:    filepath.Join(installDir, "dhd-dc2.exe"),
		ConfigPath: filepath.Join(installDir, config.ConfigFileName),
		LogDir:     config.LogDir(),
	}
}

type Step struct {
	Name    string
	Command string
	Args    []string
}

func ServiceBinPath(exePath string) string {
	return fmt.Sprintf(`"%s" run`, exePath)
}

func InstallSteps(paths Paths) []Step {
	return []Step{
		{Name: "create-service", Command: "sc.exe", Args: []string{
			"create", config.ServiceName,
			"binPath=", ServiceBinPath(paths.ExePath),
			"start=", "auto",
			"DisplayName=", config.ServiceDisplayName,
		}},
		{Name: "describe-service", Command: "sc.exe", Args: []string{
			"description", config.ServiceName,
			"DarkHelpDesk Companion (DC2). Keeps Lab reachable with a DDNS reverse-SSH fallback when Tailscale and ZeroTier are down.",
		}},
		{Name: "failure-actions", Command: "sc.exe", Args: []string{
			"failure", config.ServiceName,
			"reset=", "86400",
			"actions=", "restart/5000/restart/15000/restart/60000",
		}},
		{Name: "start-service", Command: "sc.exe", Args: []string{"start", config.ServiceName}},
		{Name: "create-watchdog", Command: "schtasks.exe", Args: []string{
			"/Create", "/F",
			"/TN", config.WatchdogTaskName,
			"/SC", "MINUTE", "/MO", "5",
			"/RU", "SYSTEM",
			"/RL", "HIGHEST",
			"/TR", fmt.Sprintf(`"%s" watchdog`, paths.ExePath),
		}},
	}
}

func UninstallSteps(paths Paths) []Step {
	return []Step{
		{Name: "stop-service", Command: "sc.exe", Args: []string{"stop", config.ServiceName}},
		{Name: "delete-service", Command: "sc.exe", Args: []string{"delete", config.ServiceName}},
		{Name: "delete-watchdog", Command: "schtasks.exe", Args: []string{"/Delete", "/F", "/TN", config.WatchdogTaskName}},
	}
}

func ConfirmInstallText() string {
	return "Install DarkHelpDesk Companion (DC2) on this PC?\n\n" +
		"This installs a visible Windows service named DHDCompanionDC2 " +
		"(display name: DarkHelpDesk Companion (DC2)).\n" +
		"It starts at boot, checks Lab every 2 minutes, and opens a DDNS reverse-SSH tunnel only if Tailscale and ZeroTier cannot reach Lab.\n\n" +
		"The service stays visible in Task Manager and Services. You can uninstall it later with Uninstall-DarkHelpDesk-Companion-DC2.bat."
}

func ConfirmUninstallText() string {
	return "Uninstall DarkHelpDesk Companion (DC2) from this PC?\n\n" +
		"This stops and removes the DHDCompanionDC2 service, the watchdog scheduled task, local keys, and installed files."
}
