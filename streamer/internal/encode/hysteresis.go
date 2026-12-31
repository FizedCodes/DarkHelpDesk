package encode

import "time"

const (
	ConvertPressureHold   = 4 * time.Second
	ConvertModeHold       = 30 * time.Second
	ConvertPressureBudget = 8 * time.Millisecond
)

// ConvertPath is the BGRA→NV12 conversion stage.
type ConvertPath string

const (
	ConvertCPU ConvertPath = "CPU"
	ConvertGPU ConvertPath = "GPU"
)

// ConvertHysteresis switches GPU→CPU only after sustained pressure and holds
// the new mode before reconsidering. It never rebuilds the encoder.
type ConvertHysteresis struct {
	path          ConvertPath
	pressureSince time.Time
	heldUntil     time.Time
	gpuOK         bool
}

func NewConvertHysteresis(gpuOK bool) *ConvertHysteresis {
	path := ConvertCPU
	if gpuOK {
		path = ConvertGPU
	}
	return &ConvertHysteresis{path: path, gpuOK: gpuOK}
}

func (h *ConvertHysteresis) Path() ConvertPath {
	if h == nil {
		return ConvertCPU
	}
	return h.path
}

// Observe records one conversion sample. pressure is true when GPU convert
// time or queue depth stayed high. now is the sample timestamp.
func (h *ConvertHysteresis) Observe(now time.Time, gpuConvertNs int64, queued int, gpuFailed bool) ConvertPath {
	if h == nil {
		return ConvertCPU
	}
	if !h.gpuOK {
		h.path = ConvertCPU
		return h.path
	}
	if !h.heldUntil.IsZero() && now.Before(h.heldUntil) {
		return h.path
	}
	pressure := gpuFailed || queued >= 2 || time.Duration(gpuConvertNs) >= ConvertPressureBudget
	if h.path == ConvertGPU {
		if !pressure {
			h.pressureSince = time.Time{}
			return h.path
		}
		if h.pressureSince.IsZero() {
			h.pressureSince = now
			return h.path
		}
		if now.Sub(h.pressureSince) >= ConvertPressureHold {
			h.path = ConvertCPU
			h.heldUntil = now.Add(ConvertModeHold)
			h.pressureSince = time.Time{}
		}
		return h.path
	}
	if pressure {
		h.pressureSince = time.Time{}
		return h.path
	}
	if h.pressureSince.IsZero() {
		h.pressureSince = now
		return h.path
	}
	if now.Sub(h.pressureSince) >= ConvertPressureHold {
		h.path = ConvertGPU
		h.heldUntil = now.Add(ConvertModeHold)
		h.pressureSince = time.Time{}
	}
	return h.path
}

// NoteNeedInputTimeout drops one GPU-convert frame without leaving GPU mode
// and without rebuilding the encoder.
func (h *ConvertHysteresis) NoteNeedInputTimeout() {
	if h == nil {
		return
	}
}
