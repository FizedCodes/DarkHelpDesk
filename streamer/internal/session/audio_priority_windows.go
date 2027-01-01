//go:build windows

package session

import "golang.org/x/sys/windows"

const threadPriorityHighest = 2

func raiseAudioThreadPriority() {
	kernel32 := windows.NewLazySystemDLL("kernel32.dll")
	setThreadPriority := kernel32.NewProc("SetThreadPriority")
	if setThreadPriority.Find() != nil {
		return
	}
	_, _, _ = setThreadPriority.Call(uintptr(windows.CurrentThread()), uintptr(threadPriorityHighest))
}
