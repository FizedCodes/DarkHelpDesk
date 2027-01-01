//go:build windows

package mixer

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

func snapshotProcesses() map[int]ProcessNode {
	out := map[int]ProcessNode{}
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return out
	}
	defer windows.CloseHandle(snap)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snap, &entry); err != nil {
		return out
	}
	for {
		pid := int(entry.ProcessID)
		out[pid] = ProcessNode{
			PID:       pid,
			ParentPID: int(entry.ParentProcessID),
			Exe:       windows.UTF16ToString(entry.ExeFile[:]),
		}
		if err := windows.Process32Next(snap, &entry); err != nil {
			break
		}
	}
	return out
}
