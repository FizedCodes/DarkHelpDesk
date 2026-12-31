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

// EncoderConvertNs is the last BGRA→NV12 convert duration when the encoder reports it.
func EncoderConvertNs(enc Encoder) int64 {
	if reporter, ok := enc.(interface{ LastConvertNs() int64 }); ok {
		return reporter.LastConvertNs()
	}
	return 0
}
