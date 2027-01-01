//go:build !windows

package main

func runServiceOrConsole() error {
	return runAgent()
}
