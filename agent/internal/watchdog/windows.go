//go:build windows

package watchdog

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

type WindowsServices struct{}

func (WindowsServices) Running(name string) (bool, error) {
	m, err := mgr.Connect()
	if err != nil {
		return false, err
	}
	defer m.Disconnect()
	s, err := m.OpenService(name)
	if err != nil {
		return false, err
	}
	defer s.Close()
	status, err := s.Query()
	if err != nil {
		return false, err
	}
	return status.State == svc.Running || status.State == svc.StartPending, nil
}

func (WindowsServices) Start(name string) error {
	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	s, err := m.OpenService(name)
	if err != nil {
		return err
	}
	defer s.Close()
	return s.Start()
}

type WindowsTasks struct {
	ExePath string
}

func (WindowsTasks) Exists(name string) (bool, error) {
	cmd := exec.Command("schtasks.exe", "/Query", "/TN", name)
	cmd.SysProcAttr = hiddenProcAttr()
	err := cmd.Run()
	return err == nil, nil
}

func (t WindowsTasks) Create(name string) error {
	exe := t.ExePath
	if exe == "" {
		var err error
		exe, err = os.Executable()
		if err != nil {
			return err
		}
	}
	script := fmt.Sprintf(
		`$action = New-ScheduledTaskAction -Execute '%s' -Argument '-watchdog'; `+
			`$boot = New-ScheduledTaskTrigger -AtStartup; `+
			`$minute = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650); `+
			`$settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries; `+
			`Register-ScheduledTask -TaskName '%s' -Action $action -Trigger @($boot,$minute) -Settings $settings -User SYSTEM -RunLevel Highest -Force | Out-Null`,
		strings.ReplaceAll(exe, "'", "''"),
		strings.ReplaceAll(name, "'", "''"),
	)
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", script)
	cmd.SysProcAttr = hiddenProcAttr()
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("create watchdog task: %v %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func AgentExe() string {
	exe, err := os.Executable()
	if err != nil {
		return filepath.Join(os.Getenv("ProgramFiles"), "DHD Connectivity Agent", "dhd-connectivity-agent.exe")
	}
	return exe
}
