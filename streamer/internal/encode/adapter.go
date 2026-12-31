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
// captured output. NVENC, then AMF, then QSV is used only among matching adapters.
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
		// Unknown capture adapter: first activatable hardware MFT, chosen once.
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

// EncoderSelection caches the hardware MFT chosen at encoder start.
type EncoderSelection struct {
	Chosen HWEncoderCandidate
	Reason string
	Ready  bool
}

// SelectHardwareEncoderOnce returns the cached choice after the first decision.
func SelectHardwareEncoderOnce(cache *EncoderSelection, cands []HWEncoderCandidate, captureLUID uint64, captureVendor uint32) (HWEncoderCandidate, string, bool) {
	if cache != nil && cache.Ready {
		return cache.Chosen, cache.Reason, true
	}
	chosen, reason, ok := SelectHardwareEncoder(cands, captureLUID, captureVendor)
	if ok && cache != nil {
		cache.Chosen = chosen
		cache.Reason = reason
		cache.Ready = true
	}
	return chosen, reason, ok
}

// AdapterLUID packs a Windows LUID into a uint64.
func AdapterLUID(low uint32, high int32) uint64 {
	return uint64(low) | uint64(uint32(high))<<32
}
