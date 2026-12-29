package session

// SessionLocked reports whether the interactive Windows session is actually locked.
func SessionLocked() bool {
	return sessionLocked()
}
