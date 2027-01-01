//go:build !windows

package main

func confirmInstall() bool   { return true }
func confirmUninstall() bool { return true }
