//go:build !windows

package session

func sessionLocked() bool { return false }
