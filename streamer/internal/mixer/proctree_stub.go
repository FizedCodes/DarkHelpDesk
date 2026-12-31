//go:build !windows

package mixer

func snapshotProcesses() map[int]ProcessNode {
	return map[int]ProcessNode{}
}
