package encode

import "time"

const (
	jpegRetryAfter     = 45 * time.Second
	jpegFallbackMaxFPS = 12
	jpegFallbackMaxW   = 1280
	jpegFallbackQual   = 4
)

// LadderRung is one step of the per-monitor encoder fallback ladder.
type LadderRung int

const (
	RungMatchedHWCPU LadderRung = iota
	RungOtherHWCPU
	RungSoftware
	RungJPEG
)

func (r LadderRung) String() string {
	switch r {
	case RungMatchedHWCPU:
		return "matched-hw-cpu"
	case RungOtherHWCPU:
		return "other-hw-cpu"
	case RungSoftware:
		return "sw-h264"
	case RungJPEG:
		return "jpeg"
	default:
		return "unknown"
	}
}

// EncoderLadder tracks the active fallback rung for one monitor. Other-adapter
// hardware, software, and JPEG engage only after the adapter-matched encoder fails.
type EncoderLadder struct {
	Rung          LadderRung
	MatchedFailed bool
	OtherFailed   bool
	AllowOtherHW  bool
	JPEGSince     time.Time
}

// JPEGRetryAfter is how long JPEG fallback waits before retrying H.264.
func JPEGRetryAfter() time.Duration { return jpegRetryAfter }

// JPEGFallbackMaxFPS caps JPEG fallback so one monitor cannot flood the link.
func JPEGFallbackMaxFPS() int { return jpegFallbackMaxFPS }

// JPEGFallbackMaxWidth caps JPEG fallback frame width.
func JPEGFallbackMaxWidth() int { return jpegFallbackMaxW }

// JPEGFallbackQualityCap is the highest quality slider used for JPEG fallback.
func JPEGFallbackQualityCap() int { return jpegFallbackQual }

// PathLabel is the viewer token for the current rung, e.g. "QSV CPU".
func (l *EncoderLadder) PathLabel(hwName string) string {
	if l == nil {
		return "SW"
	}
	switch l.Rung {
	case RungJPEG:
		return "JPEG"
	case RungSoftware:
		return "SW"
	case RungMatchedHWCPU, RungOtherHWCPU:
		return shortHWPath(hwName)
	default:
		return "SW"
	}
}

func shortHWPath(hwName string) string {
	codec := "HW"
	switch EncoderVendor(hwName) {
	case encoderVendorNVENC:
		codec = "NVENC"
	case encoderVendorAMF:
		codec = "AMF"
	case encoderVendorQSV:
		codec = "QSV"
	}
	return codec + " CPU"
}

// TileEncoderName is the short viewer token: NVENC, QSV, AMF, SW, or JPEG.
func TileEncoderName(path string) string {
	switch {
	case path == "" || path == PendingPath:
		return "pending"
	case path == "JPEG":
		return "JPEG"
	case path == "SW" || path == "software":
		return "SW"
	case len(path) >= 5 && path[:5] == "NVENC":
		return "NVENC"
	case len(path) >= 3 && path[:3] == "QSV":
		return "QSV"
	case len(path) >= 3 && path[:3] == "AMF":
		return "AMF"
	default:
		return path
	}
}

// TileConvertName maps the convert path onto the tile suffix.
func TileConvertName(convert string) string {
	switch convert {
	case ConvertGPUZeroCopy:
		return "GPU zero-copy"
	case ConvertGPUShared:
		return ConvertGPUShared
	case "GPU", "readback":
		return "readback"
	case "CPU", "":
		return "CPU"
	default:
		if len(convert) >= len(ConvertGPUShared) && convert[:len(ConvertGPUShared)] == ConvertGPUShared {
			return convert
		}
		return convert
	}
}

// TilePathLabel is the per-monitor tile text, e.g. "QSV · readback".
func TilePathLabel(encoder, convert string) string {
	name := TileEncoderName(encoder)
	if name == "SW" || name == "JPEG" || name == "pending" {
		return name
	}
	return name + " · " + TileConvertName(convert)
}

// NoteMatchedHWFailure advances past the matched hardware encoder.
func (l *EncoderLadder) NoteMatchedHWFailure() LadderRung {
	if l == nil {
		return RungSoftware
	}
	l.MatchedFailed = true
	if l.AllowOtherHW {
		l.Rung = RungOtherHWCPU
		return l.Rung
	}
	l.Rung = RungSoftware
	return l.Rung
}

// NoteOtherHWFailure advances to software H.264.
func (l *EncoderLadder) NoteOtherHWFailure() LadderRung {
	if l == nil {
		return RungSoftware
	}
	l.OtherFailed = true
	l.Rung = RungSoftware
	return l.Rung
}

// NoteSoftwareFailure advances to JPEG last resort.
func (l *EncoderLadder) NoteSoftwareFailure(now time.Time) LadderRung {
	if l == nil {
		return RungJPEG
	}
	l.Rung = RungJPEG
	l.JPEGSince = now
	return l.Rung
}

// ShouldRetryH264 reports whether JPEG fallback should try H.264 again.
func (l *EncoderLadder) ShouldRetryH264(now time.Time) bool {
	if l == nil || l.Rung != RungJPEG || l.JPEGSince.IsZero() {
		return false
	}
	return now.Sub(l.JPEGSince) >= jpegRetryAfter
}

// BeginH264Retry leaves JPEG and restarts at the best remaining H.264 rung.
func (l *EncoderLadder) BeginH264Retry() {
	if l == nil {
		return
	}
	l.JPEGSince = time.Time{}
	switch {
	case !l.MatchedFailed:
		l.Rung = RungMatchedHWCPU
	case l.AllowOtherHW && !l.OtherFailed:
		l.Rung = RungOtherHWCPU
	default:
		l.Rung = RungSoftware
	}
}

// Reset returns the ladder to the adapter-matched hardware encoder.
func (l *EncoderLadder) Reset() {
	if l == nil {
		return
	}
	allow := l.AllowOtherHW
	*l = EncoderLadder{AllowOtherHW: allow}
}

// CapJPEGQuality lowers the quality slider while JPEG fallback is active.
func CapJPEGQuality(quality int) int {
	if quality <= 0 {
		quality = 6
	}
	if quality > jpegFallbackQual {
		return jpegFallbackQual
	}
	return quality
}

// NextLadderRung is the ordered fallback used by tests and the live encoder.
func NextLadderRung(current LadderRung, allowOtherHW bool) LadderRung {
	switch current {
	case RungMatchedHWCPU:
		if allowOtherHW {
			return RungOtherHWCPU
		}
		return RungSoftware
	case RungOtherHWCPU:
		return RungSoftware
	case RungSoftware:
		return RungJPEG
	default:
		return RungJPEG
	}
}
