//go:build !windows

package main

import (
	"dhd-connectivity-agent/internal/agent"
	"dhd-connectivity-agent/internal/log"
)

func run(dir string, logger *log.Logger) error {
	rt := agent.New(dir, logger)
	rt.Run()
	return nil
}
