package encode

import (
	"testing"
	"time"
)

func TestConvertHysteresisWaitsForSustainedPressure(t *testing.T) {
	h := NewConvertHysteresis(true)
	now := time.Unix(1_700_000_000, 0)
	if h.Observe(now, int64(12*time.Millisecond), 3, false) != ConvertGPU {
		t.Fatal("first pressure sample must stay on GPU")
	}
	if h.Observe(now.Add(3*time.Second), int64(12*time.Millisecond), 3, false) != ConvertGPU {
		t.Fatal("GPU must hold until 4s of sustained pressure")
	}
	if h.Observe(now.Add(4*time.Second), int64(12*time.Millisecond), 3, false) != ConvertCPU {
		t.Fatal("GPU must switch to CPU after sustained pressure")
	}
	if h.Observe(now.Add(10*time.Second), int64(time.Millisecond), 0, false) != ConvertCPU {
		t.Fatal("CPU mode must hold for 30s")
	}
	if h.Observe(now.Add(34*time.Second), int64(time.Millisecond), 0, false) != ConvertCPU {
		t.Fatal("recovery still needs a quiet hold")
	}
	if h.Observe(now.Add(38*time.Second), int64(time.Millisecond), 0, false) != ConvertGPU {
		t.Fatal("quiet conversion may return to GPU after the hold")
	}
}

func TestConvertHysteresisNeedInputDoesNotFlipMode(t *testing.T) {
	h := NewConvertHysteresis(true)
	h.NoteNeedInputTimeout()
	if h.Path() != ConvertGPU {
		t.Fatal("event 601 must drop a frame without leaving GPU convert")
	}
}

func TestConvertHysteresisDisabledGPUStaysCPU(t *testing.T) {
	h := NewConvertHysteresis(false)
	if h.Observe(time.Now(), 0, 0, false) != ConvertCPU {
		t.Fatal("flag-off / unavailable GPU convert must stay on the CPU path")
	}
}
