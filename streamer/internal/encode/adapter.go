package encode

import "strings"

const (
	encoderVendorNVENC = "nvenc"
	encoderVendorAMF   = "amf"
	encoderVendorQSV   = "qsv"
	encoderVendorOther = "other"
)

// HWEncoderCandidate is one hardware H.264 MFT discovered on the host.
type HWEncoderCandidate struct {
	Name        string
	AdapterLUID uint64
	VendorID    uint32
	CLSID       string
	Driver      string
}

// EncoderVendor classifies a hardware MFT by friendly name.
func EncoderVendor(name string) string {
	n := strings.ToLower(name)
	switch {
	case strings.Contains(n, "nvidia") || strings.Contains(n, "nvenc"):
		return encoderVendorNVENC
	case strings.Contains(n, "amd") || strings.Contains(n, "amf") || strings.Contains(n, "vce"):
		return encoderVendorAMF
	case strings.Contains(n, "intel") || strings.Contains(n, "quick sync") || strings.Contains(n, "qsv"):
		return encoderVendorQSV
	default:
		return encoderVendorOther
	}
}

func vendorRank(vendor string) int {
	switch vendor {
	case encoderVendorNVENC:
		return 0
	case encoderVendorAMF:
		return 1
	case encoderVendorQSV:
		return 2
	default:
		return 3
	}
}

func vendorFromAdapter(vendorID uint32) string {
	switch vendorID {
	case 0x10DE:
		return encoderVendorNVENC
	case 0x1002:
		return encoderVendorAMF
	case 0x8086:
		return encoderVendorQSV
	default:
		return encoderVendorOther
	}
}

// SelectHardwareEncoder chooses a hardware H.264 MFT on the same adapter as the
// captured output. Cross-adapter hardware is refused when the capture LUID is known.
func SelectHardwareEncoder(cands []HWEncoderCandidate, captureLUID uint64, captureVendor uint32) (HWEncoderCandidate, string, bool) {
	if len(cands) == 0 {
		return HWEncoderCandidate{}, "no hardware H.264 MFT", false
	}
	matched := make([]HWEncoderCandidate, 0, len(cands))
	if captureLUID != 0 {
		for _, cand := range cands {
			if cand.AdapterLUID != 0 && cand.AdapterLUID == captureLUID {
				matched = append(matched, cand)
			}
		}
	}
	reasonPrefix := "adapter LUID match"
	pool := matched
	if len(pool) == 0 && captureVendor != 0 {
		want := vendorFromAdapter(captureVendor)
		for _, cand := range cands {
			vendor := EncoderVendor(cand.Name)
			if cand.VendorID != 0 && cand.VendorID == captureVendor {
				pool = append(pool, cand)
				continue
			}
			if vendor == want && want != encoderVendorOther {
				pool = append(pool, cand)
			}
		}
		reasonPrefix = "adapter vendor match"
	}
	if len(pool) == 0 {
		if captureLUID != 0 || captureVendor != 0 {
			return HWEncoderCandidate{}, "no adapter match; refuse cross-adapter hardware MFT", false
		}
		return cands[0], "no adapter match; fallback to first activatable hardware MFT", true
	}
	best := pool[0]
	bestRank := vendorRank(EncoderVendor(best.Name))
	for _, cand := range pool[1:] {
		rank := vendorRank(EncoderVendor(cand.Name))
		if rank < bestRank {
			best = cand
			bestRank = rank
		}
	}
	vendor := EncoderVendor(best.Name)
	reason := reasonPrefix + "; prefer " + vendor + " among matching adapters"
	return best, reason, true
}

// OtherHardwareEncoder picks a hardware MFT on a different adapter for CPU-side NV12 fallback.
func OtherHardwareEncoder(cands []HWEncoderCandidate, captureLUID uint64, matched HWEncoderCandidate) (HWEncoderCandidate, bool) {
	return OtherHardwareEncoderOnCapture(cands, captureLUID, 0, matched)
}

// OtherHardwareEncoderOnCapture picks a different adapter's encoder. When the
// MFT does not publish an adapter LUID, a different vendor is required so the
// Intel monitor cannot reselect QSV.
func OtherHardwareEncoderOnCapture(cands []HWEncoderCandidate, captureLUID uint64, captureVendor uint32, matched HWEncoderCandidate) (HWEncoderCandidate, bool) {
	if captureLUID == 0 && captureVendor == 0 {
		return HWEncoderCandidate{}, false
	}
	wantOther := vendorFromAdapter(captureVendor)
	var best HWEncoderCandidate
	found := false
	bestRank := 99
	for _, cand := range cands {
		if cand.AdapterLUID != 0 && captureLUID != 0 && cand.AdapterLUID == captureLUID {
			continue
		}
		if cand.Name == matched.Name && cand.AdapterLUID == matched.AdapterLUID && matched.Name != "" {
			continue
		}
		if cand.AdapterLUID == 0 || captureLUID == 0 {
			vendor := EncoderVendor(cand.Name)
			if wantOther != encoderVendorOther && vendor == wantOther {
				continue
			}
			if cand.AdapterLUID == 0 && captureLUID != 0 && wantOther == encoderVendorOther {
				continue
			}
		}
		rank := vendorRank(EncoderVendor(cand.Name))
		if !found || rank < bestRank {
			best = cand
			bestRank = rank
			found = true
		}
	}
	return best, found
}

// HasOtherAdapterHardware reports whether a second adapter exposes a hardware encoder.
func HasOtherAdapterHardware(cands []HWEncoderCandidate, captureLUID uint64) bool {
	_, ok := OtherHardwareEncoder(cands, captureLUID, HWEncoderCandidate{})
	return ok
}

// AssignMFTAdapterLUID prefers the LUID published on the MFT activate object.
// When that attribute is missing, the adapter used for MFTEnum2 is the match key.
func AssignMFTAdapterLUID(attrLUID, enumLUID uint64) uint64 {
	if attrLUID != 0 {
		return attrLUID
	}
	return enumLUID
}

// AdapterLUID packs a Windows LUID into a uint64.
func AdapterLUID(low uint32, high int32) uint64 {
	return uint64(low) | uint64(uint32(high))<<32
}
