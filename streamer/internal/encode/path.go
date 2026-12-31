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
