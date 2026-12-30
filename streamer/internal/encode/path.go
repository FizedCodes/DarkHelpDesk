package encode

import "strings"

// PathReporter is implemented by encoders that can describe the active path.
type PathReporter interface {
	Path() string
}

// ConvertPathLabel names the color-conversion path used by the encoder.
func ConvertPathLabel(gpu bool) string {
	if gpu {
		return "GPU-convert"
	}
	return "CPU-convert"
}

// EncoderPathLabel builds the stats token, e.g. "NVENC GPU-convert".
func EncoderPathLabel(hwName string, hardware, gpuConvert bool) string {
	codec := "SW"
	if hardware {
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
			} else {
				codec = "HW"
			}
		}
	}
	return codec + " " + ConvertPathLabel(gpuConvert)
}

// EncoderPath returns the active encoder path when the encoder reports one.
func EncoderPath(enc Encoder) string {
	if reporter, ok := enc.(PathReporter); ok {
		if path := reporter.Path(); path != "" {
			return path
		}
	}
	if enc == nil {
		return ""
	}
	if enc.Codec() == "jpeg" {
		return "JPEG CPU-convert"
	}
	return EncoderPathLabel("", false, false)
}
