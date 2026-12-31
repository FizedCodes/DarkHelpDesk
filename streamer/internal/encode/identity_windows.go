//go:build windows

package encode

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

func (e *mfEncoder) Identity() EncoderIdentity {
	e.mu.Lock()
	defer e.mu.Unlock()
	luid := e.encoderLUID
	driver := e.driverVersion
	if driver == "" && luid != 0 {
		driver = adapterDriverVersion(luid)
		e.driverVersion = driver
	}
	vendor := adapterVendorID(luid)
	if vendor == 0 {
		switch EncoderVendor(e.hwName) {
		case encoderVendorNVENC:
			vendor = 0x10DE
		case encoderVendorAMF:
			vendor = 0x1002
		case encoderVendorQSV:
			vendor = 0x8086
		}
	}
	return EncoderIdentity{LUID: luid, CLSID: e.mftCLSID, Driver: driver, Vendor: vendor, Name: e.hwName}
}

func activateCLSID(act uintptr) string {
	if act == 0 {
		return ""
	}
	key := guidMFTTransformCLSID
	var id windows.GUID
	if hr := comCall(act, 10, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&id))); hr != 0 {
		return ""
	}
	return id.String()
}

func adapterDriverVersion(luid uint64) string {
	adapter, err := dxgiAdapterByLUID(luid)
	if err != nil || adapter == 0 {
		return ""
	}
	defer release(adapter)
	iid := guid(0x54ec77fa, 0x1377, 0x44e6, 0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c)
	var version int64
	if hr := comCall(adapter, 9, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&version))); hr != 0 || version == 0 {
		return ""
	}
	return fmt.Sprintf("%d.%d.%d.%d", uint16(version>>48), uint16(version>>32), uint16(version>>16), uint16(version))
}
