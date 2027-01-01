//go:build !windows

package watchdog

type WindowsServices struct{}

func (WindowsServices) Running(string) (bool, error) { return true, nil }
func (WindowsServices) Start(string) error           { return nil }

type WindowsTasks struct{ ExePath string }

func (WindowsTasks) Exists(string) (bool, error) { return true, nil }
func (WindowsTasks) Create(string) error         { return nil }

func AgentExe() string { return "dhd-connectivity-agent" }
