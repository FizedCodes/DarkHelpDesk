//go:build windows

package main

import (
	"dhd-connectivity-agent/internal/agent"
	"dhd-connectivity-agent/internal/config"
	"dhd-connectivity-agent/internal/log"

	"golang.org/x/sys/windows/svc"
)

type windowsService struct {
	dir    string
	logger *log.Logger
}

func (s *windowsService) Execute(_ []string, req <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}
	rt := agent.New(s.dir, s.logger)
	done := make(chan struct{})
	go func() {
		rt.Run()
		close(done)
	}()
	status <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for {
		select {
		case <-done:
			status <- svc.Status{State: svc.StopPending}
			return false, 0
		case c := <-req:
			switch c.Cmd {
			case svc.Interrogate:
				status <- c.CurrentStatus
			case svc.Stop, svc.Shutdown:
				status <- svc.Status{State: svc.StopPending}
				rt.Stop()
				<-done
				return false, 0
			}
		}
	}
}

func run(dir string, logger *log.Logger) error {
	isService, err := svc.IsWindowsService()
	if err != nil {
		return err
	}
	if isService {
		return svc.Run(config.ServiceName, &windowsService{dir: dir, logger: logger})
	}
	rt := agent.New(dir, logger)
	rt.Run()
	return nil
}
