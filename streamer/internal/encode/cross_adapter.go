package encode

// GPUConvertAllowed reports whether a captured GPU texture may be converted on
// the encoder's D3D device. Cross-adapter frames must use CPU convert and
// system-memory samples.
func GPUConvertAllowed(captureLUID, encoderLUID uint64) bool {
	if captureLUID == 0 {
		return false
	}
	if encoderLUID == 0 {
		return true
	}
	return captureLUID == encoderLUID
}

// CrossAdapterFrame reports a capture/encoder adapter mismatch, including a
// missing capture LUID. A zero LUID is never treated as a match.
func CrossAdapterFrame(captureLUID, encoderLUID uint64) bool {
	if captureLUID == 0 {
		return true
	}
	if encoderLUID == 0 {
		return false
	}
	return captureLUID != encoderLUID
}

// MustUseCPUConvert is true when GPU convert would hand a texture to a
// different adapter's encoder, or when either LUID is unknown.
func MustUseCPUConvert(captureLUID, encoderLUID uint64, gpuConvert bool) bool {
	if !gpuConvert {
		return true
	}
	return !GPUConvertAllowed(captureLUID, encoderLUID)
}

// EncoderDeviceLUID chooses the D3D adapter for a hardware MFT. The encoder
// must open on its own adapter. Capture LUID is used only when it matches.
func EncoderDeviceLUID(captureLUID, encoderLUID uint64) uint64 {
	if encoderLUID != 0 {
		return encoderLUID
	}
	return captureLUID
}

// RejectCrossAdapterNVENC reports the hybrid-GPU case where NVENC would be
// opened for an Intel (or other non-NVIDIA) capture adapter.
func RejectCrossAdapterNVENC(encoderName string, captureVendor uint32, captureLUID, encoderLUID uint64) bool {
	if EncoderVendor(encoderName) != encoderVendorNVENC {
		return false
	}
	if captureVendor == 0x10DE && (captureLUID == 0 || encoderLUID == 0 || captureLUID == encoderLUID) {
		return false
	}
	if captureLUID != 0 && encoderLUID != 0 && captureLUID == encoderLUID {
		return false
	}
	return captureVendor != 0x10DE || CrossAdapterFrame(captureLUID, encoderLUID)
}
