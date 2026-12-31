package encode

// PathReporter is implemented by encoders that can describe the active path.
type PathReporter interface {
	Path() string
}

// PendingPath is reported until the hardware encoder has opened.
const PendingPath = "pending"

// EncoderPath returns the active encoder path when the encoder reports one.
func EncoderPath(enc Encoder) string {
	if reporter, ok := enc.(PathReporter); ok {
		if path := reporter.Path(); path != "" {
			return path
		}
	}
	if enc == nil {
		return PendingPath
	}
	if enc.Codec() == "jpeg" {
		return "JPEG"
	}
	return PendingPath
}

// SetGPUConvert enables or disables the GPU BGRA→NV12 stage on hardware encoders.
func SetGPUConvert(enc Encoder, enabled bool) {
	if setter, ok := enc.(interface{ SetGPUConvert(bool) }); ok {
		setter.SetGPUConvert(enabled)
	}
}

// SetZeroCopy enables or disables the GPU-resident capture→NV12→MFT path.
func SetZeroCopy(enc Encoder, enabled bool) {
	if setter, ok := enc.(interface{ SetZeroCopy(bool) }); ok {
		setter.SetZeroCopy(enabled)
	}
}

// EncoderConvertPath reports GPU or CPU conversion for the current encoder.
func EncoderConvertPath(enc Encoder) string {
	if reporter, ok := enc.(interface{ ConvertPath() string }); ok {
		if path := reporter.ConvertPath(); path != "" {
			return path
		}
	}
	return "CPU"
}

// FallbackReason is the short tooltip text for the last per-monitor fallback.
func FallbackReason(enc Encoder) string {
	if reporter, ok := enc.(interface{ FallbackReason() string }); ok {
		return reporter.FallbackReason()
	}
	return ""
}

// TilePath is the per-monitor viewer label, e.g. "QSV · readback".
func TilePath(enc Encoder) string {
	if reporter, ok := enc.(interface{ TilePath() string }); ok {
		if path := reporter.TilePath(); path != "" {
			return path
		}
	}
	return TilePathLabel(EncoderPath(enc), EncoderConvertPath(enc))
}

// NoteCapture records that a monitor produced a captured frame.
func NoteCapture(enc Encoder) {
	if noter, ok := enc.(interface{ NoteCapture() }); ok {
		noter.NoteCapture()
	}
}

// Watchdog steps the encoder down when capture advances without output.
func Watchdog(enc Encoder) bool {
	if watcher, ok := enc.(interface{ Watchdog() bool }); ok {
		return watcher.Watchdog()
	}
	return false
}

// ResetEncoder rebuilds a stalled monitor encoder and requests an IDR.
func ResetEncoder(enc Encoder) {
	if resetter, ok := enc.(interface{ ResetEncoder() }); ok {
		resetter.ResetEncoder()
		return
	}
	if enc != nil {
		enc.RequestKeyframe()
	}
}

// RecoveryBusy reports whether a watchdog or keyframe reset is already running.
func RecoveryBusy(enc Encoder) bool {
	if reporter, ok := enc.(interface{ RecoveryBusy() bool }); ok {
		return reporter.RecoveryBusy()
	}
	return false
}

// ZeroCopyFailed reports whether this monitor already left the GPU zero-copy path.
func ZeroCopyFailed(enc Encoder) bool {
	if reporter, ok := enc.(interface{ ZeroCopyFailed() bool }); ok {
		return reporter.ZeroCopyFailed()
	}
	return false
}

// EncoderConvertNs is the last BGRA→NV12 convert duration when the encoder reports it.
func EncoderConvertNs(enc Encoder) int64 {
	if reporter, ok := enc.(interface{ LastConvertNs() int64 }); ok {
		return reporter.LastConvertNs()
	}
	return 0
}

// SetCrossAdapterShare enables or disables GPU-to-GPU sharing onto another adapter.
func SetCrossAdapterShare(enc Encoder, enabled bool) {
	if setter, ok := enc.(interface{ SetCrossAdapterShare(bool) }); ok {
		setter.SetCrossAdapterShare(enabled)
	}
}

// EncoderShareNs is the last cross-adapter GPU copy duration when the encoder reports it.
func EncoderShareNs(enc Encoder) int64 {
	if reporter, ok := enc.(interface{ LastShareNs() int64 }); ok {
		return reporter.LastShareNs()
	}
	return 0
}
