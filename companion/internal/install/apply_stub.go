//go:build !windows

package install

import "fmt"

func CopySelfAndConfig(srcExe, srcConfig, installDir string) error {
	return fmt.Errorf("DC2 install is supported on Windows only")
}

func RunSteps(steps []Step) error {
	return fmt.Errorf("DC2 install is supported on Windows only")
}

func Install(srcExe, srcConfig string) error {
	return fmt.Errorf("DC2 install is supported on Windows only")
}

func Uninstall() error {
	return fmt.Errorf("DC2 uninstall is supported on Windows only")
}

func EnsureServiceRunning() error {
	return fmt.Errorf("DC2 watchdog is supported on Windows only")
}
