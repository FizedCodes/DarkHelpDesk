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

func packLUID(id luid) uint64 {
	return uint64(id.LowPart) | uint64(uint32(id.HighPart))<<32
}

// outputOwners maps a GDI device name to the DisplayConfig source and target
// adapters. Capture follows the target LUID: that is the GPU scanning the
// connector out. Optimus can list the laptop panel on NVIDIA even when Intel
// owns the target, and Source LUID can name the compositor instead of scanout.
func outputOwners() []DisplayOwner {
	user32 := windows.NewLazySystemDLL("user32.dll")
	getSizes := user32.NewProc("GetDisplayConfigBufferSizes")
	query := user32.NewProc("QueryDisplayConfig")
	if getSizes.Find() != nil || query.Find() != nil {
		return nil
	}
	var pathCount, modeCount uint32
	if hr, _, _ := getSizes.Call(qdcOnlyActivePaths, uintptr(unsafe.Pointer(&pathCount)), uintptr(unsafe.Pointer(&modeCount))); hr != 0 || pathCount == 0 {
		return nil
	}
	paths := make([]displayConfigPathInfo, pathCount)
	modes := make([]displayConfigModeInfo, modeCount)
	if hr, _, _ := query.Call(qdcOnlyActivePaths, uintptr(unsafe.Pointer(&pathCount)), uintptr(unsafe.Pointer(&paths[0])), uintptr(unsafe.Pointer(&modeCount)), uintptr(unsafe.Pointer(&modes[0])), 0); hr != 0 {
		return nil
	}
	out := make([]DisplayOwner, 0, pathCount)
	for i := uint32(0); i < pathCount; i++ {
		gdiName := gdiNameForTarget(paths[i])
		if gdiName == "" {
			continue
		}
		out = append(out, DisplayOwner{
			GDIName:    gdiName,
			TargetLUID: packLUID(paths[i].TargetInfo.AdapterID),
			SourceLUID: packLUID(paths[i].SourceInfo.AdapterID),
		})
	}
	return out
}

// outputOwnerLUIDs maps a GDI device name to the adapter Windows is using to
// scan that path out. Prefer the DisplayConfig target LUID.
func outputOwnerLUIDs() map[string]uint64 {
	out := map[string]uint64{}
	for _, owner := range outputOwners() {
		if luid := OwnerAdapterLUID(owner); luid != 0 {
			out[owner.GDIName] = luid
		}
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
	cands := enumerateDXGIOutputCandidates()
	for _, choice := range AssignMonitorAdapters(cands, outputOwners()) {
		if choice.GDIName != "" && choice.CaptureVendor != 0 {
			out[choice.GDIName] = choice.CaptureVendor
		}
	}
	return out
}
