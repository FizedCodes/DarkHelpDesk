//go:build windows

package audio

import (
	"unsafe"

	"github.com/go-ole/go-ole"
	"golang.org/x/sys/windows"
)

const audclntDeviceInvalidated = 0x88890004

func newCaptureEvent() (windows.Handle, error) {
	return windows.CreateEvent(nil, 0, 0, nil)
}

func isDeviceInvalidated(err error) bool {
	if err == nil {
		return false
	}
	if oleErr, ok := err.(*ole.OleError); ok {
		return uint32(oleErr.Code()) == audclntDeviceInvalidated
	}
	return false
}

func enableProAudioMMCSS() (uintptr, error) {
	avrt := windows.NewLazySystemDLL("avrt.dll")
	proc := avrt.NewProc("AvSetMmThreadCharacteristicsW")
	if err := proc.Find(); err != nil {
		return 0, err
	}
	name, err := windows.UTF16PtrFromString("Pro Audio")
	if err != nil {
		return 0, err
	}
	var index uint32
	handle, _, callErr := proc.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&index)))
	if handle == 0 {
		return 0, callErr
	}
	return handle, nil
}

func revertMMCSS(handle uintptr) {
	if handle == 0 {
		return
	}
	avrt := windows.NewLazySystemDLL("avrt.dll")
	proc := avrt.NewProc("AvRevertMmThreadCharacteristics")
	if proc.Find() == nil {
		_, _, _ = proc.Call(handle)
	}
}

func (c *wasapiCapturer) captureEventHandles(wake windows.Handle) []windows.Handle {
	handles := make([]windows.Handle, 0, 8)
	if wake != 0 {
		handles = append(handles, wake)
	}
	if c == nil {
		return handles
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.loopEvent != 0 {
		handles = append(handles, c.loopEvent)
	}
	if c.micEvent != 0 {
		handles = append(handles, c.micEvent)
	}
	for _, item := range c.autoMix {
		if item != nil && item.event != 0 {
			handles = append(handles, item.event)
		}
	}
	return handles
}

func waitCaptureEvents(handles []windows.Handle, timeoutMs uint32) {
	if len(handles) == 0 {
		return
	}
	if len(handles) > 64 {
		handles = handles[:64]
	}
	_, _ = windows.WaitForMultipleObjects(handles, false, timeoutMs)
}
