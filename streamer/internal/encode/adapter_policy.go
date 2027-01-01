package encode

import "time"

// PhysicalAdapter is one DXGI or MFT hardware adapter used for encode selection.
type PhysicalAdapter struct {
	Name     string
	Vendor   uint32
	LUID     uint64
	Software bool
	Virtual  bool
}

// QueryInterfaceFailed treats S_OK with a null interface as a failure.
func QueryInterfaceFailed(hr uintptr, out uintptr) bool {
	return hr != 0 || out == 0
}

// DuplicateRetryLimit is how many fresh D3D11 devices to try on one adapter.
func DuplicateRetryLimit() int { return 3 }

// DuplicateBackoff spaces adapter retries after a null interface or device failure.
func DuplicateBackoff(attempt int) time.Duration {
	switch attempt {
	case 0:
		return 40 * time.Millisecond
	case 1:
		return 120 * time.Millisecond
	default:
		return 250 * time.Millisecond
	}
}

// SkipCaptureAdapter ignores software and virtual/indirect display adapters.
func SkipCaptureAdapter(name string, software bool) bool {
	if software {
		return true
	}
	return VirtualAdapterName(name)
}

// VirtualAdapterName reports Parsec, Basic Render, and other indirect displays.
func VirtualAdapterName(name string) bool {
	lower := ""
	for _, r := range name {
		if r >= 'A' && r <= 'Z' {
			lower += string(r + ('a' - 'A'))
			continue
		}
		lower += string(r)
	}
	for _, token := range []string{"parsec", "basic render", "indirect", "idd", "virtual display", "virtual adapter", "microsoft remote", "spacedesk"} {
		if contains(lower, token) {
			return true
		}
	}
	return false
}

func contains(value, token string) bool {
	return len(token) > 0 && len(value) >= len(token) && indexOf(value, token) >= 0
}

func indexOf(value, token string) int {
	for i := 0; i+len(token) <= len(value); i++ {
		if value[i:i+len(token)] == token {
			return i
		}
	}
	return -1
}

// CaptureAdapterHasHardware is true when the adapter that owns the captured
// output is a real GPU that can host a hardware H.264 encoder.
func CaptureAdapterHasHardware(luid uint64, vendor uint32) bool {
	if luid == 0 && vendor == 0 {
		return false
	}
	switch vendor {
	case 0x10DE, 0x8086, 0x1002:
		return true
	default:
		return luid != 0 && vendor != 0
	}
}

// AllowCrossAdapterEncode is true when this capture adapter should keep a
// different GPU's encoder as the fallback. Intel and AMD displays try their
// own encoder first, then NVENC. An NVIDIA-owned display stays on NVENC and
// falls back to software only after that encoder fails.
func AllowCrossAdapterEncode(vendor uint32, hybrid bool) bool {
	if !hybrid {
		return false
	}
	switch vendor {
	case 0x10DE:
		return false
	case 0x8086, 0x1002:
		return true
	default:
		return true
	}
}

// AdapterVendorLabel is the short name logged with the chosen encoder.
func AdapterVendorLabel(vendor uint32) string {
	switch vendor {
	case 0x10DE:
		return "NVIDIA"
	case 0x8086:
		return "Intel"
	case 0x1002:
		return "AMD"
	default:
		if vendor == 0 {
			return "unknown"
		}
		return "GPU"
	}
}

// OtherAdapterEncodeAvailable is true when a physical hardware encoder exists
// besides the adapter that owns the captured output.
func OtherAdapterEncodeAvailable(adapters []PhysicalAdapter) bool {
	vendors := map[uint32]bool{}
	for _, adapter := range adapters {
		if adapter.Software || adapter.Virtual || VirtualAdapterName(adapter.Name) {
			continue
		}
		switch adapter.Vendor {
		case 0x8086, 0x10DE, 0x1002:
			vendors[adapter.Vendor] = true
		}
	}
	return len(vendors) > 1
}
