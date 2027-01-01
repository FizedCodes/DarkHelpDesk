//go:build !windows

package session

import "runtime"

func processWorkingSet() uint64 {
	var stats runtime.MemStats
	runtime.ReadMemStats(&stats)
	return stats.Sys
}
