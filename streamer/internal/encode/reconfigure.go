package encode

// EncoderReconfigureNeeded reports whether the Media Foundation transform must
// be rebuilt. A bitrate-only change uses live ICodecAPI rate control instead.
func EncoderReconfigureNeeded(transformReady bool, widthChanged, heightChanged, qualityChanged, fpsChanged bool) bool {
	if !transformReady {
		return true
	}
	return widthChanged || heightChanged || qualityChanged || fpsChanged
}

// BitrateChangeNeedsReconfigure is false: mean bitrate is applied live.
func BitrateChangeNeedsReconfigure() bool { return false }
