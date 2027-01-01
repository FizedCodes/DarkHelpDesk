package main

import (
	"fmt"
	"os"
	"path/filepath"

	"dhd-connectivity-agent/internal/config"
	"dhd-connectivity-agent/internal/log"
	"dhd-connectivity-agent/internal/watchdog"
)

func watchdogStart() (bool, error) {
	return watchdog.EnsureService(watchdog.WindowsServices{}, watchdog.AgentService)
}

func main() {
	dir := dataDir()
	logger, err := log.Open(filepath.Join(dir, config.LogFileName))
	if err != nil {
		fmt.Fprintf(os.Stderr, "log: %v\n", err)
		os.Exit(1)
	}
	if len(os.Args) > 1 && os.Args[1] == "-watchdog" {
		started, err := watchdogStart()
		if err != nil {
			logger.Printf("watchdog: %v", err)
			os.Exit(1)
		}
		if started {
			logger.Printf("watchdog started %s", "DHDConnectivityAgent")
		}
		return
	}
	if err := run(dir, logger); err != nil {
		logger.Printf("fatal: %v", err)
		os.Exit(1)
	}
}

func dataDir() string {
	if override := os.Getenv("DHD_CONNECTIVITY_DIR"); override != "" {
		return override
	}
	if programData := os.Getenv("ProgramData"); programData != "" {
		return filepath.Join(programData, config.DataDirName, config.AgentDirName)
	}
	return filepath.Join(".", "ConnectivityAgent")
}
