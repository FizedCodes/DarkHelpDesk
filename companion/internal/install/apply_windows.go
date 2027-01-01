//go:build windows

package install

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"darkhelpdesk/companion/internal/config"
	dclog "darkhelpdesk/companion/internal/log"
)

func CopySelfAndConfig(srcExe, srcConfig, installDir string) error {
	if err := os.MkdirAll(installDir, 0o755); err != nil {
		return err
	}
	if err := copyFile(srcExe, filepath.Join(installDir, "dhd-dc2.exe")); err != nil {
		return err
	}
	if srcConfig != "" {
		if err := copyFile(srcConfig, filepath.Join(installDir, config.ConfigFileName)); err != nil {
			return err
		}
		_ = os.Chmod(filepath.Join(installDir, config.ConfigFileName), 0o600)
	}
	return nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	defer out.Close()
	_, err = io.Copy(out, in)
	return err
}

func RunSteps(steps []Step) error {
	for _, step := range steps {
		cmd := exec.Command(step.Command, step.Args...)
		out, err := cmd.CombinedOutput()
		dclog.Info("install step", map[string]any{"step": step.Name, "output": string(out), "error": errString(err)})
		if err != nil && step.Name != "stop-service" && step.Name != "delete-service" && step.Name != "delete-watchdog" {
			return fmt.Errorf("%s failed: %v (%s)", step.Name, err, string(out))
		}
	}
	return nil
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func Install(srcExe, srcConfig string) error {
	paths := ResolvePaths("")
	if err := CopySelfAndConfig(srcExe, srcConfig, paths.InstallDir); err != nil {
		return err
	}
	_ = RunSteps([]Step{{Name: "stop-service", Command: "sc.exe", Args: []string{"stop", config.ServiceName}}})
	_ = RunSteps([]Step{{Name: "delete-service", Command: "sc.exe", Args: []string{"delete", config.ServiceName}}})
	time.Sleep(500 * time.Millisecond)
	return RunSteps(InstallSteps(paths))
}

func Uninstall() error {
	paths := ResolvePaths("")
	_ = RunSteps(UninstallSteps(paths))
	time.Sleep(500 * time.Millisecond)
	_ = os.RemoveAll(paths.InstallDir)
	_ = os.RemoveAll(paths.LogDir)
	return nil
}

func EnsureServiceRunning() error {
	cmd := exec.Command("sc.exe", "query", config.ServiceName)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("service query failed: %v (%s)", err, string(out))
	}
	if containsRunning(string(out)) {
		return nil
	}
	start := exec.Command("sc.exe", "start", config.ServiceName)
	startOut, startErr := start.CombinedOutput()
	if startErr != nil {
		return fmt.Errorf("service start failed: %v (%s)", startErr, string(startOut))
	}
	return nil
}

func containsRunning(query string) bool {
	return len(query) > 0 && (stringContains(query, "RUNNING") || stringContains(query, "START_PENDING"))
}

func stringContains(haystack, needle string) bool {
	return len(haystack) >= len(needle) && (haystack == needle || len(needle) == 0 || (func() bool {
		for i := 0; i+len(needle) <= len(haystack); i++ {
			if haystack[i:i+len(needle)] == needle {
				return true
			}
		}
		return false
	})())
}
