package main

import (
	"fmt"
	"os"
	"path/filepath"

	"dhd-connectivity-agent/internal/config"
	"dhd-connectivity-agent/internal/log"
)

func main() {
	dir := dataDir()
	logger, err := log.Open(filepath.Join(dir, config.LogFileName))
	if err != nil {
		fmt.Fprintf(os.Stderr, "log: %v\n", err)
		os.Exit(1)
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
