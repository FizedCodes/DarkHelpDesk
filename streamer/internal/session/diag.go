package session

import (
	"sort"
	"time"
)

const diagWindow = 3 * time.Second

// StageSample is one captured/encoded/sent observation for a monitor.
type StageSample struct {
	CaptureNs     int64
	CaptureWaitNs int64
	ConvertNs     int64
	ShareNs       int64
	EncodeNs      int64
	SendWaitNs    int64
	Convert       string
	Encoder       string
	Captured      bool
	Encoded       bool
	Sent          bool
	Dropped       bool
	Bytes         int
	QueueDepth    int
}

type rollingStage struct {
	samples []timedStage
}

type timedStage struct {
	at time.Time
	StageSample
}

func (r *rollingStage) add(at time.Time, sample StageSample) {
	r.samples = append(r.samples, timedStage{at: at, StageSample: sample})
	r.trim(at)
}

func (r *rollingStage) trim(now time.Time) {
	cut := now.Add(-diagWindow)
	i := 0
	for i < len(r.samples) && r.samples[i].at.Before(cut) {
		i++
	}
	if i > 0 {
		r.samples = append([]timedStage(nil), r.samples[i:]...)
	}
}

// StageWindow is the 2–5 s diagnostic summary for one monitor.
type StageWindow struct {
	CaptureMs     float64 `json:"captureMs"`
	CaptureWaitMs float64 `json:"captureWaitMs,omitempty"`
	ConvertMs     float64 `json:"convertMs"`
	ShareMs       float64 `json:"shareMs"`
	ConvertPath   string  `json:"convertPath"`
	EncodeMs      float64 `json:"encodeMs"`
	Encoder       string  `json:"encoder"`
	SendWaitMs    float64 `json:"sendWaitMs"`
	QueueDepth    int     `json:"queueDepth"`
	Captured      int     `json:"captured"`
	Encoded       int     `json:"encoded"`
	Sent          int     `json:"sent"`
	Dropped       int     `json:"dropped"`
	FPS           float64 `json:"fps"`
	BitrateKbps   float64 `json:"bitrateKbps"`
	Idle          bool    `json:"idle"`
}

func (r *rollingStage) snapshot(now time.Time) StageWindow {
	r.trim(now)
	var out StageWindow
	if len(r.samples) == 0 {
		out.Idle = true
		return out
	}
	var capture, captureWait, convert, share, encode, wait []float64
	var bytes int
	for _, sample := range r.samples {
		if sample.Captured {
			out.Captured++
			capture = append(capture, float64(sample.CaptureNs)/1e6)
			captureWait = append(captureWait, float64(sample.CaptureWaitNs)/1e6)
		}
		if sample.Encoded {
			out.Encoded++
			convert = append(convert, float64(sample.ConvertNs)/1e6)
			share = append(share, float64(sample.ShareNs)/1e6)
			encode = append(encode, float64(sample.EncodeNs)/1e6)
		}
		if sample.Sent {
			out.Sent++
			wait = append(wait, float64(sample.SendWaitNs)/1e6)
			bytes += sample.Bytes
		}
		if sample.Dropped {
			out.Dropped++
		}
		if sample.Convert != "" {
			out.ConvertPath = sample.Convert
		}
		if sample.Encoder != "" {
			out.Encoder = sample.Encoder
		}
		if sample.QueueDepth > out.QueueDepth {
			out.QueueDepth = sample.QueueDepth
		}
	}
	if out.Captured > 0 {
		out.CaptureMs = medianMs(capture)
		out.CaptureWaitMs = medianMs(captureWait)
	}
	if out.Encoded > 0 {
		out.ConvertMs = medianMs(convert)
		out.ShareMs = medianMs(share)
		out.EncodeMs = medianMs(ignoreResetOutliers(encode))
	}
	if out.Sent > 0 {
		out.SendWaitMs = medianMs(wait)
	}
	elapsed := diagWindow.Seconds()
	if elapsed <= 0 {
		elapsed = 1
	}
	out.FPS = float64(out.Sent) / elapsed
	out.BitrateKbps = float64(bytes*8) / elapsed / 1000
	out.Idle = out.Sent == 0
	return out
}

// SlowedByVerdict is the documented connection diagnosis.
// Thresholds:
//   - their network: RTT >= 180 ms or send-queue wait >= 80 ms with low viewer FPS
//   - our streamer: capture+convert+encode >= 20 ms or streamer drops while host CPU/GPU is high
//   - their GPU: viewer decode >= 16 ms or viewer dropped/late frames with healthy send
//   - their CPU: host CPU >= 90% and encode is software
//   - viewer device: viewer decode+render >= 20 ms
//   - none: otherwise
type SlowedByInput struct {
	RTTMs          float64
	NetworkRTTMs   float64
	StreamRTTMs    float64
	SendWaitMs     float64
	StreamerMs     float64
	HostCPU        float64
	HostGPU        float64
	ViewerDecodeMs float64
	ViewerDropped  int
	ViewerFPS      float64
	TargetFPS      float64
	SoftwareEncode bool
	Idle           bool
}

func StreamerStageMs(captureMs, convertMs, encodeMs float64) float64 {
	if captureMs < 0 {
		captureMs = 0
	}
	if convertMs < 0 {
		convertMs = 0
	}
	if encodeMs < 0 {
		encodeMs = 0
	}
	return captureMs + convertMs + encodeMs
}

// StreamerWorkMs is the streamer verdict input after DXGI wait time is removed.
func StreamerWorkMs(captureMs, waitMs, convertMs, encodeMs float64) float64 {
	active := captureMs
	if waitMs > 0 {
		if waitMs >= active {
			active = 0
		} else {
			active -= waitMs
		}
	}
	return StreamerStageMs(active, convertMs, encodeMs)
}

func medianMs(values []float64) float64 {
	if len(values) == 0 {
		return 0
	}
	sorted := append([]float64(nil), values...)
	sort.Float64s(sorted)
	mid := len(sorted) / 2
	if len(sorted)%2 == 1 {
		return sorted[mid]
	}
	return (sorted[mid-1] + sorted[mid]) / 2
}

func ignoreResetOutliers(values []float64) []float64 {
	kept := make([]float64, 0, len(values))
	for _, value := range values {
		if value <= 40 {
			kept = append(kept, value)
		}
	}
	if len(kept) == 0 {
		return values
	}
	return kept
}

// VerdictForMonitors excludes idle monitors and reports idle when nothing changed.
func VerdictForMonitors(snaps []StageWindow, in SlowedByInput) string {
	active := 0
	var streamer, wait float64
	for _, snap := range snaps {
		if snap.Idle {
			continue
		}
		active++
		streamer += StreamerWorkMs(snap.CaptureMs, snap.CaptureWaitMs, snap.ConvertMs, snap.EncodeMs)
		wait += snap.SendWaitMs
	}
	if active == 0 {
		return "idle"
	}
	in.StreamerMs = streamer / float64(active)
	in.SendWaitMs = wait / float64(active)
	in.Idle = false
	return SlowedByVerdict(in)
}

func SlowedByVerdict(in SlowedByInput) string {
	if in.Idle {
		return "idle"
	}
	target := in.TargetFPS
	if target <= 0 {
		target = 60
	}
	lowFPS := in.ViewerFPS > 0 && in.ViewerFPS < target*0.7
	networkRTT := in.NetworkRTTMs
	if networkRTT <= 0 {
		networkRTT = in.RTTMs
	}
	streamRTT := in.StreamRTTMs
	if streamRTT <= 0 {
		streamRTT = in.RTTMs
	}
	if networkRTT >= 180 {
		return "their network"
	}
	if streamRTT >= 180 && networkRTT > 0 && networkRTT < 120 {
		return "pipeline"
	}
	if in.SendWaitMs >= 80 && lowFPS && networkRTT >= 120 {
		return "their network"
	}
	if (streamRTT >= 180 || in.SendWaitMs >= 80) && lowFPS {
		return "pipeline"
	}
	if in.HostCPU >= 90 && in.SoftwareEncode {
		return "their CPU"
	}
	if in.StreamerMs >= 20 || (in.HostGPU >= 95 && in.SendWaitMs >= 40) {
		return "our streamer"
	}
	if in.ViewerDecodeMs >= 16 && (lowFPS || in.ViewerDropped >= 3) {
		return "their GPU"
	}
	if in.ViewerDecodeMs >= 20 {
		return "viewer device"
	}
	return "none"
}
