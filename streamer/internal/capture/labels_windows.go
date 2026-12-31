//go:build windows

package capture

import (
	"unsafe"

	"golang.org/x/sys/windows"

	"darkhelpdesk/streamer/internal/protocol"
)

const (
	qdcOnlyActivePaths                          = 2
	displayConfigDeviceInfoGetTargetName        = 2
	displayConfigOutputTechnologyInternal       = 0x80000000
	displayConfigOutputTechnologyLVDS           = 6
	displayConfigOutputTechnologyDisplayPortEmb = 11
	displayConfigOutputTechnologyUDIEmbedded    = 13
)

type luid struct {
	LowPart  uint32
	HighPart int32
}

type displayConfigPathSourceInfo struct {
	AdapterID   luid
	ID          uint32
	ModeInfoIdx uint32
	StatusFlags uint32
}

type displayConfigPathTargetInfo struct {
	AdapterID        luid
	ID               uint32
	ModeInfoIdx      uint32
	OutputTechnology uint32
	Rotation         uint32
	Scaling          uint32
	RefreshRate      struct{ Numerator, Denominator uint32 }
	ScanLineOrdering uint32
	TargetAvailable  int32
	StatusFlags      uint32
}

type displayConfigPathInfo struct {
	SourceInfo displayConfigPathSourceInfo
	TargetInfo displayConfigPathTargetInfo
	Flags      uint32
}

type displayConfigModeInfo struct {
	InfoType  uint32
	ID        uint32
	AdapterID luid
	Mode      [64]byte
}

type displayConfigTargetDeviceName struct {
	Header struct {
		Type      uint32
		Size      uint32
		AdapterID luid
		ID        uint32
	}
	Flags                     uint32
	OutputTechnology          uint32
	EDIDManufactureID         uint16
	EDIDProductCodeID         uint16
	ConnectorInstance         uint32
	MonitorFriendlyDeviceName [64]uint16
	MonitorDevicePath         [128]uint16
}

func enrichMonitorLabels(mons []protocol.Monitor) []protocol.Monitor {
	if len(mons) == 0 {
		return mons
	}
	internal := internalMonitorNames()
	vendors := monitorAdapterVendors()
	out := append([]protocol.Monitor(nil), mons...)
	for i := range out {
		if vendor, ok := vendors[out[i].Name]; ok {
			out[i].AdapterVendor = vendor
		}
		if internal[out[i].Name] {
			out[i].Internal = true
		}
	}
	return out
}

// outputOwnerLUIDs maps a GDI device name to the adapter Windows is using to
// drive that path. Optimus can list the laptop panel on the NVIDIA adapter even
// when the Intel adapter owns it; capture must follow the owner.
func outputOwnerLUIDs() map[string]uint64 {
	out := map[string]uint64{}
	user32 := windows.NewLazySystemDLL("user32.dll")
	getSizes := user32.NewProc("GetDisplayConfigBufferSizes")
	query := user32.NewProc("QueryDisplayConfig")
	if getSizes.Find() != nil || query.Find() != nil {
		return out
	}
	var pathCount, modeCount uint32
	if hr, _, _ := getSizes.Call(qdcOnlyActivePaths, uintptr(unsafe.Pointer(&pathCount)), uintptr(unsafe.Pointer(&modeCount))); hr != 0 || pathCount == 0 {
		return out
	}
	paths := make([]displayConfigPathInfo, pathCount)
	modes := make([]displayConfigModeInfo, modeCount)
	if hr, _, _ := query.Call(qdcOnlyActivePaths, uintptr(unsafe.Pointer(&pathCount)), uintptr(unsafe.Pointer(&paths[0])), uintptr(unsafe.Pointer(&modeCount)), uintptr(unsafe.Pointer(&modes[0])), 0); hr != 0 {
		return out
	}
	for i := uint32(0); i < pathCount; i++ {
		gdiName := gdiNameForTarget(paths[i])
		if gdiName == "" {
			continue
		}
		id := paths[i].SourceInfo.AdapterID
		out[gdiName] = uint64(id.LowPart) | uint64(uint32(id.HighPart))<<32
	}
	return out
}

func internalOutputTechnology(tech uint32) bool {
	switch tech {
	case displayConfigOutputTechnologyInternal, displayConfigOutputTechnologyLVDS, displayConfigOutputTechnologyDisplayPortEmb, displayConfigOutputTechnologyUDIEmbedded:
		return true
	default:
		return false
	}
}

func internalMonitorNames() map[string]bool {
	out := map[string]bool{}
	user32 := windows.NewLazySystemDLL("user32.dll")
	getSizes := user32.NewProc("GetDisplayConfigBufferSizes")
	query := user32.NewProc("QueryDisplayConfig")
	getInfo := user32.NewProc("DisplayConfigGetDeviceInfo")
	if getSizes.Find() != nil || query.Find() != nil || getInfo.Find() != nil {
		return out
	}
	var pathCount, modeCount uint32
	if hr, _, _ := getSizes.Call(qdcOnlyActivePaths, uintptr(unsafe.Pointer(&pathCount)), uintptr(unsafe.Pointer(&modeCount))); hr != 0 || pathCount == 0 {
		return out
	}
	paths := make([]displayConfigPathInfo, pathCount)
	modes := make([]displayConfigModeInfo, modeCount)
	if hr, _, _ := query.Call(qdcOnlyActivePaths, uintptr(unsafe.Pointer(&pathCount)), uintptr(unsafe.Pointer(&paths[0])), uintptr(unsafe.Pointer(&modeCount)), uintptr(unsafe.Pointer(&modes[0])), 0); hr != 0 {
		return out
	}
	for i := uint32(0); i < pathCount; i++ {
		name := displayConfigTargetDeviceName{}
		name.Header.Type = displayConfigDeviceInfoGetTargetName
		name.Header.Size = uint32(unsafe.Sizeof(name))
		name.Header.AdapterID = paths[i].TargetInfo.AdapterID
		name.Header.ID = paths[i].TargetInfo.ID
		if hr, _, _ := getInfo.Call(uintptr(unsafe.Pointer(&name))); hr != 0 {
			continue
		}
		tech := name.OutputTechnology
		if tech == 0 {
			tech = paths[i].TargetInfo.OutputTechnology
		}
		if !internalOutputTechnology(tech) {
			continue
		}
		gdiName := gdiNameForTarget(paths[i])
		if gdiName != "" {
			out[gdiName] = true
		}
	}
	return out
}

func gdiNameForTarget(path displayConfigPathInfo) string {
	user32 := windows.NewLazySystemDLL("user32.dll")
	getInfo := user32.NewProc("DisplayConfigGetDeviceInfo")
	if getInfo.Find() != nil {
		return ""
	}
	type sourceName struct {
		Header struct {
			Type      uint32
			Size      uint32
			AdapterID luid
			ID        uint32
		}
		ViewGdiDeviceName [32]uint16
	}
	name := sourceName{}
	name.Header.Type = 1 // DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME
	name.Header.Size = uint32(unsafe.Sizeof(name))
	name.Header.AdapterID = path.SourceInfo.AdapterID
	name.Header.ID = path.SourceInfo.ID
	if hr, _, _ := getInfo.Call(uintptr(unsafe.Pointer(&name))); hr != 0 {
		return ""
	}
	return windows.UTF16ToString(name.ViewGdiDeviceName[:])
}

func monitorAdapterVendors() map[string]uint32 {
	out := map[string]uint32{}
	factory, err := createDXGIFactory1()
	if err != nil {
		return out
	}
	defer release(factory)
	vendorByLUID := map[uint64]uint32{}
	for index := 0; ; index++ {
		var adapter uintptr
		hr := comCall(factory, 12, uintptr(index), uintptr(unsafe.Pointer(&adapter)))
		if hr != 0 || adapter == 0 {
			break
		}
		var desc dxgiAdapterDesc1
		comCall(adapter, 10, uintptr(unsafe.Pointer(&desc)))
		luid := uint64(desc.AdapterLuidLow) | uint64(uint32(desc.AdapterLuidHigh))<<32
		vendorByLUID[luid] = desc.VendorID
		for outputIndex := 0; ; outputIndex++ {
			var output uintptr
			ohr := comCall(adapter, 7, uintptr(outputIndex), uintptr(unsafe.Pointer(&output)))
			if ohr != 0 || output == 0 {
				break
			}
			var odesc dxgiOutputDesc
			comCall(output, 7, uintptr(unsafe.Pointer(&odesc)))
			name := windows.UTF16ToString(odesc.DeviceName[:])
			if name != "" {
				if _, exists := out[name]; !exists {
					out[name] = desc.VendorID
				}
			}
			release(output)
		}
		release(adapter)
	}
	for name, luid := range outputOwnerLUIDs() {
		if vendor, ok := vendorByLUID[luid]; ok && vendor != 0 {
			out[name] = vendor
		}
	}
	return out
}
