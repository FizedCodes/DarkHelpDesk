package encode

// COMInitOK reports whether CoInitializeEx succeeded (S_OK or S_FALSE).
func COMInitOK(hr uintptr) bool {
	return hr == 0 || hr == 1
}

// ConsecutiveJPEGFallback reports whether H.264 should yield to JPEG.
func ConsecutiveJPEGFallback(fails, threshold int) bool {
	if threshold <= 0 {
		threshold = jpegFallbackAfter
	}
	return fails >= threshold
}
