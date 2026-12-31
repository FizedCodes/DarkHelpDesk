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
	RungMatchedHWGPU LadderRung = iota
	RungMatchedHWCPU
	RungOtherHWCPU
	RungSoftware
	RungJPEG
)

func (r LadderRung) String() string {
	switch r {
	case RungMatchedHWGPU:
		return "matched-hw-gpu"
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

// EncoderLadder tracks the active fallback rung for one monitor. A broken
// encoder is not retried on every frame; JPEG periodically retries H.264.
type EncoderLadder struct {
	Rung          LadderRung
	GPURejected   bool
	GPUTimeouts   int
	MatchedFailed bool
	OtherFailed   bool
	JPEGSince     time.Time
	LastAdvance   time.Time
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
	case RungMatchedHWGPU:
		return shortHWPath(hwName, true)
	case RungMatchedHWCPU, RungOtherHWCPU:
		return shortHWPath(hwName, false)
	default:
		return "SW"
	}
}

func shortHWPath(hwName string, gpu bool) string {
	codec := "HW"
	switch EncoderVendor(hwName) {
	case encoderVendorNVENC:
		codec = "NVENC"
	case encoderVendorAMF:
		codec = "AMF"
	case encoderVendorQSV:
		codec = "QSV"
	}
	if gpu {
		return codec + " GPU"
	}
	return codec + " CPU"
}

// NoteGPUReject moves from matched HW GPU-convert to the same encoder with CPU-convert.
func (l *EncoderLadder) NoteGPUReject() {
	if l == nil {
		return
	}
	l.GPURejected = true
	if l.Rung == RungMatchedHWGPU {
		l.Rung = RungMatchedHWCPU
	}
}

// NoteMatchedHWFailure advances past the matched hardware encoder.
func (l *EncoderLadder) NoteMatchedHWFailure(now time.Time) LadderRung {
	if l == nil {
		return RungSoftware
	}
	l.MatchedFailed = true
	l.LastAdvance = now
	if l.Rung <= RungMatchedHWCPU {
		l.Rung = RungOtherHWCPU
	}
	return l.Rung
}

// NoteOtherHWFailure advances to software H.264.
func (l *EncoderLadder) NoteOtherHWFailure(now time.Time) LadderRung {
	if l == nil {
		return RungSoftware
	}
	l.OtherFailed = true
	l.LastAdvance = now
	if l.Rung <= RungOtherHWCPU {
		l.Rung = RungSoftware
	}
	return l.Rung
}

// NoteSoftwareFailure advances to JPEG last resort.
func (l *EncoderLadder) NoteSoftwareFailure(now time.Time) LadderRung {
	if l == nil {
		return RungJPEG
	}
	l.LastAdvance = now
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
	case !l.MatchedFailed && !l.GPURejected:
		l.Rung = RungMatchedHWGPU
	case !l.MatchedFailed:
		l.Rung = RungMatchedHWCPU
	case !l.OtherFailed:
		l.Rung = RungOtherHWCPU
	default:
		l.Rung = RungSoftware
	}
}

// Reset returns the ladder to matched hardware GPU-convert.
func (l *EncoderLadder) Reset() {
	if l == nil {
		return
	}
	*l = EncoderLadder{}
}

// AllowGPUConvert is true only on the matched hardware GPU rung.
func (l *EncoderLadder) AllowGPUConvert() bool {
	return l == nil || l.Rung == RungMatchedHWGPU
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
