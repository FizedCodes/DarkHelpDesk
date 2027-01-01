//go:build windows

package encode

import (
	"sync"
	"time"
	"unsafe"

	"darkhelpdesk/streamer/internal/winptr"
	"golang.org/x/sys/windows"
)

var (
	adapterCacheAt time.Time
	adapterCache   []PhysicalAdapter
	adapterCacheMu sync.Mutex
)

// ListPhysicalAdapters enumerates DXGI adapters and hardware encoder MFTs.
func ListPhysicalAdapters() []PhysicalAdapter {
	adapterCacheMu.Lock()
	defer adapterCacheMu.Unlock()
	if time.Since(adapterCacheAt) < 5*time.Second && adapterCache != nil {
		return adapterCache
	}
	var out []PhysicalAdapter
	seen := map[uint32]bool{}
	for _, adapter := range listDXGIAdapters() {
		out = append(out, adapter)
		if !adapter.Software && !adapter.Virtual {
			seen[adapter.Vendor] = true
		}
	}
	for _, vendor := range listHardwareEncoderVendors() {
		if seen[vendor] {
			continue
		}
		name := "hardware encoder"
		switch vendor {
		case 0x10DE:
			name = "NVIDIA encoder"
		case 0x8086:
			name = "Intel encoder"
		case 0x1002:
			name = "AMD encoder"
		}
		out = append(out, PhysicalAdapter{Name: name, Vendor: vendor})
		seen[vendor] = true
	}
	adapterCache = out
	adapterCacheAt = time.Now()
	return out
}

type dxgiAdapterDesc1 struct {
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

func listDXGIAdapters() []PhysicalAdapter {
	dxgi := windows.NewLazySystemDLL("dxgi.dll")
	create := dxgi.NewProc("CreateDXGIFactory1")
	iid := windows.GUID{Data1: 0x770aae78, Data2: 0xf26f, Data3: 0x4dba, Data4: [8]byte{0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87}}
	var factory uintptr
	hr, _, _ := create.Call(uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&factory)))
	if hr != 0 || factory == 0 {
		return nil
	}
	defer comCall(factory, 2)
	var out []PhysicalAdapter
	for index := 0; ; index++ {
		var adapter uintptr
		hr := comCall(factory, 12, uintptr(index), uintptr(unsafe.Pointer(&adapter)))
		if adapter == 0 || uint32(hr) == 0x887A0002 {
			break
		}
		if hr != 0 {
			break
		}
		var desc dxgiAdapterDesc1
		comCall(adapter, 10, uintptr(unsafe.Pointer(&desc)))
		comCall(adapter, 2)
		name := windows.UTF16ToString(desc.Description[:])
		software := desc.Flags&2 != 0
		out = append(out, PhysicalAdapter{
			Name:     name,
			Vendor:   desc.VendorID,
			LUID:     uint64(desc.AdapterLuidLow) | uint64(uint32(desc.AdapterLuidHigh))<<32,
			Software: software,
			Virtual:  VirtualAdapterName(name),
		})
	}
	return out
}

func listHardwareEncoderVendors() []uint32 {
	// DXGI vendors already cover the usual hybrid case. An MFT name scan adds a
	// vendor when the adapter list missed it.
	var vendors []uint32
	for _, name := range hardwareEncoderNames() {
		switch {
		case contains(lowerASCII(name), "nvidia") || contains(lowerASCII(name), "nvenc"):
			vendors = append(vendors, 0x10DE)
		case contains(lowerASCII(name), "intel") || contains(lowerASCII(name), "quick sync"):
			vendors = append(vendors, 0x8086)
		case contains(lowerASCII(name), "amd") || contains(lowerASCII(name), "amf"):
			vendors = append(vendors, 0x1002)
		}
	}
	return vendors
}

func lowerASCII(value string) string {
	out := make([]byte, len(value))
	for i := 0; i < len(value); i++ {
		c := value[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		out[i] = c
	}
	return string(out)
}

func hardwareEncoderNames() []string {
	mfplat := windows.NewLazySystemDLL("mfplat.dll")
	enum := mfplat.NewProc("MFTEnumEx")
	if err := enum.Find(); err != nil {
		return nil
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
		return nil
	}
	defer coTaskMemFree(activates)
	ptrs := unsafe.Slice((*uintptr)(winptr.FromUintptr(activates)), count)
	names := make([]string, 0, count)
	for i := uint32(0); i < count; i++ {
		if ptrs[i] == 0 {
			continue
		}
		if name := activateFriendlyName(ptrs[i]); name != "" {
			names = append(names, name)
		}
		comCall(ptrs[i], 2)
	}
	return names
}
