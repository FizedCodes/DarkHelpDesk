//go:build windows

package main

import (
	"os"
	"strings"
	"syscall"
	"unsafe"

	"darkhelpdesk/companion/internal/install"
)

var (
	user32          = syscall.NewLazyDLL("user32.dll")
	procMessageBoxW = user32.NewProc("MessageBoxW")
)

const (
	mbYesNo         = 0x00000004
	mbIconQuestion  = 0x00000020
	mbSetForeground = 0x00010000
	idYes           = 6
)

func confirmInstall() bool {
	if skipConfirm() {
		return true
	}
	return messageBox(install.ConfirmInstallText(), "DarkHelpDesk Companion (DC2)")
}

func confirmUninstall() bool {
	if skipConfirm() {
		return true
	}
	return messageBox(install.ConfirmUninstallText(), "DarkHelpDesk Companion (DC2)")
}

func skipConfirm() bool {
	for _, arg := range os.Args[1:] {
		if strings.EqualFold(arg, "/quiet") || strings.EqualFold(arg, "--quiet") {
			return true
		}
	}
	return false
}

func messageBox(text, title string) bool {
	t, _ := syscall.UTF16PtrFromString(text)
	c, _ := syscall.UTF16PtrFromString(title)
	ret, _, _ := procMessageBoxW.Call(0, uintptr(unsafe.Pointer(t)), uintptr(unsafe.Pointer(c)), uintptr(mbYesNo|mbIconQuestion|mbSetForeground))
	return ret == idYes
}
