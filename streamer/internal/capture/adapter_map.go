package capture

// DesktopRect is a monitor rectangle in virtual-desktop coordinates.
type DesktopRect struct {
	Left, Top, Right, Bottom int
}

// DXGIOutputCandidate is one DXGI EnumOutputs listing. On Optimus the same
// monitor can appear under an adapter that does not scan it out.
type DXGIOutputCandidate struct {
	AdapterLUID   uint64
	AdapterName   string
	Vendor        uint32
	DeviceName    string
	MonitorHandle uint64
	Desktop       DesktopRect
	Attached      bool
}

// DisplayOwner is the DisplayConfig path for one GDI monitor.
type DisplayOwner struct {
	GDIName    string
	TargetLUID uint64
	SourceLUID uint64
}

// MonitorCaptureChoice is the adapter that must capture one monitor.
type MonitorCaptureChoice struct {
	GDIName         string
	DXGIAdapterLUID uint64
	DXGIAdapterName string
	DXGIVendor      uint32
	OwnerLUID       uint64
	CaptureLUID     uint64
	CaptureVendor   uint32
	MonitorHandle   uint64
	Desktop         DesktopRect
	EnumeratedLUID  uint64
	Reason          string
}

// OwnerAdapterLUID prefers the DisplayConfig target adapter, which is the GPU
// that scans the connector out. Source LUID is the fallback when target is 0.
func OwnerAdapterLUID(owner DisplayOwner) uint64 {
	if owner.TargetLUID != 0 {
		return owner.TargetLUID
	}
	return owner.SourceLUID
}

// OutputsMatch reports whether two DXGI listings describe the same monitor.
// Monitor handle wins, then GDI name, then DesktopCoordinates.
func OutputsMatch(a, b DXGIOutputCandidate) bool {
	if a.MonitorHandle != 0 && a.MonitorHandle == b.MonitorHandle {
		return true
	}
	if a.DeviceName != "" && a.DeviceName == b.DeviceName {
		return true
	}
	return a.Desktop == b.Desktop && a.Desktop.Right > a.Desktop.Left && a.Desktop.Bottom > a.Desktop.Top
}

func ownerForCandidate(cand DXGIOutputCandidate, owners []DisplayOwner) (DisplayOwner, bool) {
	for _, owner := range owners {
		if owner.GDIName != "" && owner.GDIName == cand.DeviceName {
			return owner, true
		}
	}
	return DisplayOwner{}, false
}

func vendorForLUID(luid uint64, cands []DXGIOutputCandidate) (uint32, string) {
	for _, cand := range cands {
		if cand.AdapterLUID == luid {
			return cand.Vendor, cand.AdapterName
		}
	}
	return 0, ""
}

func candidateOnAdapter(group []DXGIOutputCandidate, luid uint64) (DXGIOutputCandidate, bool) {
	for _, cand := range group {
		if cand.AdapterLUID == luid {
			return cand, true
		}
	}
	return DXGIOutputCandidate{}, false
}

// AssignMonitorAdapters maps each physical monitor onto the adapter that owns
// it. Enumeration order must not let the first adapter that lists an output
// steal a display whose DisplayConfig target LUID names a different GPU.
func AssignMonitorAdapters(cands []DXGIOutputCandidate, owners []DisplayOwner) []MonitorCaptureChoice {
	used := make([]bool, len(cands))
	out := make([]MonitorCaptureChoice, 0, len(cands))
	for i, cand := range cands {
		if used[i] || !cand.Attached {
			continue
		}
		group := []DXGIOutputCandidate{cand}
		used[i] = true
		for j := i + 1; j < len(cands); j++ {
			if used[j] || !cands[j].Attached {
				continue
			}
			if OutputsMatch(cand, cands[j]) {
				group = append(group, cands[j])
				used[j] = true
			}
		}
		listed := group[0]
		owner, hasOwner := ownerForCandidate(listed, owners)
		if !hasOwner {
			for _, item := range group[1:] {
				if found, ok := ownerForCandidate(item, owners); ok {
					owner, hasOwner = found, true
					listed = item
					break
				}
			}
		}
		ownerLUID := uint64(0)
		if hasOwner {
			ownerLUID = OwnerAdapterLUID(owner)
		}
		choice := MonitorCaptureChoice{
			GDIName:         listed.DeviceName,
			DXGIAdapterLUID: listed.AdapterLUID,
			DXGIAdapterName: listed.AdapterName,
			DXGIVendor:      listed.Vendor,
			OwnerLUID:       ownerLUID,
			MonitorHandle:   listed.MonitorHandle,
			Desktop:         listed.Desktop,
			EnumeratedLUID:  listed.AdapterLUID,
		}
		if ownerLUID != 0 {
			if match, ok := candidateOnAdapter(group, ownerLUID); ok {
				choice.DXGIAdapterLUID = match.AdapterLUID
				choice.DXGIAdapterName = match.AdapterName
				choice.DXGIVendor = match.Vendor
				choice.CaptureLUID = match.AdapterLUID
				choice.CaptureVendor = match.Vendor
				choice.MonitorHandle = match.MonitorHandle
				choice.Desktop = match.Desktop
				if match.DeviceName != "" {
					choice.GDIName = match.DeviceName
				}
				if listed.AdapterLUID != ownerLUID {
					choice.Reason = "DisplayConfig target LUID matches DXGI output; ignored listing on another adapter"
				} else {
					choice.Reason = "DisplayConfig target LUID matches DXGI output DesktopCoordinates/monitor handle"
				}
			} else {
				vendor, name := vendorForLUID(ownerLUID, cands)
				choice.CaptureLUID = ownerLUID
				choice.CaptureVendor = vendor
				if name != "" {
					choice.DXGIAdapterName = name
				}
				if vendor != 0 {
					choice.DXGIVendor = vendor
				}
				choice.Reason = "DXGI enumerated this output under another adapter; capture on DisplayConfig target LUID"
			}
		} else {
			choice.CaptureLUID = listed.AdapterLUID
			choice.CaptureVendor = listed.Vendor
			choice.Reason = "no DisplayConfig owner LUID; using DXGI adapter that listed the output"
		}
		out = append(out, choice)
	}
	return out
}

// PlannedCaptureEncoder is the first hardware encoder for a capture vendor.
func PlannedCaptureEncoder(vendor uint32) string {
	switch vendor {
	case 0x10DE:
		return "NVENC"
	case 0x8086:
		return "QSV"
	case 0x1002:
		return "AMF"
	default:
		if vendor == 0 {
			return "unknown"
		}
		return "HW"
	}
}

// FormatMonitorAdapterDiag is the Lab log line for one monitor at capture start.
func FormatMonitorAdapterDiag(choice MonitorCaptureChoice, encoder, reason string) string {
	if reason == "" {
		reason = choice.Reason
	}
	if encoder == "" {
		encoder = PlannedCaptureEncoder(choice.CaptureVendor)
	}
	return "monitor adapter gdi=" + choice.GDIName +
		" dxgiAdapter=" + choice.DXGIAdapterName +
		" dxgiLUID=" + formatLUID(choice.DXGIAdapterLUID) +
		" ownerLUID=" + formatLUID(choice.OwnerLUID) +
		" captureLUID=" + formatLUID(choice.CaptureLUID) +
		" encoder=" + encoder +
		" reason=" + reason
}

func formatLUID(luid uint64) string {
	const hexdigits = "0123456789abcdef"
	if luid == 0 {
		return "0x0"
	}
	var buf [18]byte
	buf[0], buf[1] = '0', 'x'
	started := false
	n := 2
	for shift := 60; shift >= 0; shift -= 4 {
		d := byte((luid >> uint(shift)) & 0xf)
		if d != 0 || started || shift == 0 {
			started = true
			buf[n] = hexdigits[d]
			n++
		}
	}
	return string(buf[:n])
}
