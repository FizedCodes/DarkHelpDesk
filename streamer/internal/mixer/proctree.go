package mixer

// SnapshotProcesses returns a PID→process map. Off Windows this is empty and
// grouping falls back to executable names from the WASAPI session.
func SnapshotProcesses() map[int]ProcessNode {
	return snapshotProcesses()
}
