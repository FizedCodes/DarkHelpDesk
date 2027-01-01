//go:build windows

package encode

import (
	"unsafe"

	"golang.org/x/sys/windows"

	"darkhelpdesk/streamer/internal/winptr"
)

func platformAdapterVendor(luid uint64) uint32 {
	adapter, err := dxgiAdapterByLUID(luid)
	if err != nil || adapter == 0 {
		return 0
	}
	defer release(adapter)
	type adapterDesc1 struct {
		Description           [128]uint16
		VendorID              uint32
		DeviceID              uint32
		SubSysID              uint32
		Revision              uint32
		DedicatedVideoMemory  uintptr
		DedicatedSystemMemory uintptr
		SharedSystemMemory    uintptr
		AdapterLuidLow        uint32
		AdapterLuidHigh       int32
		Flags                 uint32
	}
	var desc adapterDesc1
	comCall(adapter, 10, uintptr(unsafe.Pointer(&desc)))
	return desc.VendorID
}

func platformCLSIDVendor(clsid string) uint32 {
	if clsid == "" {
		return 0
	}
	mfplat := windows.NewLazySystemDLL("mfplat.dll")
	enum := mfplat.NewProc("MFTEnumEx")
	if err := enum.Find(); err != nil {
		return 0
	}
	category := guidMFTCategoryVideoEncoder
	outInfo := mftRegisterTypeInfo{Major: guidMFMediaTypeVideo, Sub: guidMFVideoFormatH264}
	var activates uintptr
	var count uint32
	hr, _, _ := enum.Call(
		uintptr(unsafe.Pointer(&category)),
		mftEnumFlagHardware|mftEnumFlagSortAndFilter,
		0,
		uintptr(unsafe.Pointer(&outInfo)),
		uintptr(unsafe.Pointer(&activates)),
		uintptr(unsafe.Pointer(&count)),
	)
	if hr != 0 || count == 0 || activates == 0 {
		return 0
	}
	defer coTaskMemFree(activates)
	ptrs := unsafe.Slice((*uintptr)(winptr.FromUintptr(activates)), count)
	for i := uint32(0); i < count; i++ {
		act := ptrs[i]
		if act == 0 {
			continue
		}
		id := activateCLSID(act)
		name := activateFriendlyName(act)
		luid := activateAdapterLUID(act)
		release(act)
		if id != clsid {
			continue
		}
		if vendor := platformAdapterVendor(luid); vendor != 0 {
			return vendor
		}
		switch EncoderVendor(name) {
		case encoderVendorNVENC:
			return 0x10DE
		case encoderVendorAMF:
			return 0x1002
		case encoderVendorQSV:
			return 0x8086
		}
	}
	return 0
}
