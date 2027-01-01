package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"darkhelpdesk/companion/internal/agent"
	"darkhelpdesk/companion/internal/config"
	"darkhelpdesk/companion/internal/install"
	dclog "darkhelpdesk/companion/internal/log"
)

func main() {
	_ = dclog.Init()
	defer dclog.Close()

	cmd := "ui"
	if len(os.Args) > 1 {
		cmd = strings.ToLower(strings.TrimSpace(os.Args[1]))
	}

	switch cmd {
	case "run":
		if err := runServiceOrConsole(); err != nil {
			dclog.Error("run failed", map[string]any{"error": err.Error()})
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "install":
		if !confirmInstall() {
			fmt.Println("Install cancelled.")
			return
		}
		if err := doInstall(); err != nil {
			dclog.Error("install failed", map[string]any{"error": err.Error()})
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Println("DarkHelpDesk Companion (DC2) installed.")
	case "uninstall":
		if !confirmUninstall() {
			fmt.Println("Uninstall cancelled.")
			return
		}
		if err := install.Uninstall(); err != nil {
			dclog.Error("uninstall failed", map[string]any{"error": err.Error()})
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Println("DarkHelpDesk Companion (DC2) uninstalled.")
	case "watchdog":
		if err := install.EnsureServiceRunning(); err != nil {
			dclog.Error("watchdog failed", map[string]any{"error": err.Error()})
			os.Exit(1)
		}
	case "ui", "":
		if !confirmInstall() {
			fmt.Println("Install cancelled.")
			return
		}
		if err := doInstall(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	default:
		fmt.Fprintf(os.Stderr, "usage: dhd-dc2.exe [run|install|uninstall|watchdog]\n")
		os.Exit(2)
	}
}

func doInstall() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cfgPath := config.FindConfigPath()
	if _, err := os.Stat(cfgPath); err != nil {
		beside := filepath.Join(filepath.Dir(exe), config.ConfigFileName)
		if _, err2 := os.Stat(beside); err2 == nil {
			cfgPath = beside
		} else {
			return fmt.Errorf("dc2.json not found next to the installer")
		}
	}
	if _, err := config.Load(cfgPath); err != nil {
		return fmt.Errorf("invalid dc2.json: %w", err)
	}
	return install.Install(exe, cfgPath)
}

func runAgent() error {
	cfg, err := config.Load(config.FindConfigPath())
	if err != nil {
		return err
	}
	rt := agent.New(cfg)
	rt.Run()
	return nil
}
