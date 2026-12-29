package encode

const mfENoEventsAvailableHR = 0xC00D3E80

// COMInitOK reports whether CoInitializeEx succeeded (S_OK or S_FALSE).
func COMInitOK(hr uintptr) bool {
	return hr == 0 || hr == 1
}

// MfNoEventsAvailable reports the normal async MFT poll result MF_E_NO_EVENTS_AVAILABLE.
// COM HRESULTs may arrive zero-extended or sign-extended, so compare the low 32 bits.
func MfNoEventsAvailable(hr uintptr) bool {
	return uint32(hr) == mfENoEventsAvailableHR
}

// ConsecutiveJPEGFallback reports whether H.264 should yield to JPEG.
func ConsecutiveJPEGFallback(fails, threshold int) bool {
	if threshold <= 0 {
		threshold = jpegFallbackAfter
	}
	return fails >= threshold
}

// ConsecutiveHardwareFallback reports whether hardware H.264 should yield to software H.264.
func ConsecutiveHardwareFallback(fails, threshold int) bool {
	if threshold <= 0 {
		threshold = hardwareFallbackAfter
	}
	return fails >= threshold
}
