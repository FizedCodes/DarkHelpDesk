//go:build windows

package main

import (
	"darkhelpdesk/companion/internal/agent"
	"darkhelpdesk/companion/internal/config"
	dclog "darkhelpdesk/companion/internal/log"

	"golang.org/x/sys/windows/svc"
)

type dc2Service struct{}

func (m *dc2Service) Execute(args []string, r <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	changes <- svc.Status{State: svc.StartPending}
	cfg, err := config.Load(config.FindConfigPath())
	if err != nil {
		dclog.Error("service config", map[string]any{"error": err.Error()})
		return false, 1
	}
	rt := agent.New(cfg)
	done := make(chan struct{})
	go func() {
		rt.Run()
		close(done)
	}()
	changes <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for {
		select {
		case <-done:
			changes <- svc.Status{State: svc.StopPending}
			return false, 0
		case req := <-r:
			switch req.Cmd {
			case svc.Interrogate:
				changes <- req.CurrentStatus
			case svc.Stop, svc.Shutdown:
				changes <- svc.Status{State: svc.StopPending}
				rt.Stop()
				<-done
				return false, 0
			}
		}
	}
}

func runServiceOrConsole() error {
	isService, err := svc.IsWindowsService()
	if err != nil {
		return err
	}
	if isService {
		return svc.Run(config.ServiceName, &dc2Service{})
	}
	return runAgent()
}
