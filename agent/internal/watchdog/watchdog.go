package watchdog

import "fmt"

const (
	AgentService = "DHDConnectivityAgent"
	SshdService  = "sshd"
	TaskName     = "DHD Connectivity Agent Watchdog"
)

// ServiceControl starts a stopped service. Tests supply a fake.
type ServiceControl interface {
	Running(name string) (bool, error)
	Start(name string) error
}

// EnsureService starts name when it is not running. It returns true when it started the service.
func EnsureService(ctl ServiceControl, name string) (bool, error) {
	running, err := ctl.Running(name)
	if err != nil {
		return false, err
	}
	if running {
		return false, nil
	}
	if err := ctl.Start(name); err != nil {
		return false, fmt.Errorf("start %s: %w", name, err)
	}
	return true, nil
}

// TaskControl recreates the mutual watchdog task.
type TaskControl interface {
	Exists(name string) (bool, error)
	Create(name string) error
}

func EnsureTask(ctl TaskControl, name string) (bool, error) {
	exists, err := ctl.Exists(name)
	if err != nil {
		return false, err
	}
	if exists {
		return false, nil
	}
	if err := ctl.Create(name); err != nil {
		return false, err
	}
	return true, nil
}
