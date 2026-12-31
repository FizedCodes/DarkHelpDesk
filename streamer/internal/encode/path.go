package encode

import "strings"

// PathReporter is implemented by encoders that can describe the active path.
type PathReporter interface {
	Path() string
}

// PendingPath is reported until the hardware encoder has opened.
const PendingPath = "pending"

// ConvertPathLabel names the color-conversion path used by the encoder.
func ConvertPathLabel(gpu bool) string {
	if gpu {
		return "GPU-convert"
	}
	return "CPU-convert"
}

// EncoderPathLabel builds the stats token, e.g. "NVENC GPU".
func EncoderPathLabel(hwName string, hardware, gpuConvert bool) string {
	if !hardware {
		return "SW"
	}
	codec := "HW"
	switch EncoderVendor(hwName) {
	case encoderVendorNVENC:
		codec = "NVENC"
	case encoderVendorAMF:
		codec = "AMF"
	case encoderVendorQSV:
		codec = "QSV"
	default:
		if strings.TrimSpace(hwName) != "" {
			codec = "HW"
		}
	}
	if gpuConvert {
		return codec + " GPU"
	}
	return codec + " CPU"
}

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
