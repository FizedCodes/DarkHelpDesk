package session

import "time"

const (
	pipelineShowAfter = 3 * time.Second
	inactiveTileCap   = 10
)

// PipelineHold shows the streamer/pipeline pill only after a sustained FPS
// shortfall against the priority tile's own cap, and hides it on the first
// recovered sample.
type PipelineHold struct {
	shortSince time.Time
	showing    bool
}

// TileFPSShortfall is true when the tile is below 70% of its own cap.
func TileFPSShortfall(fps, cap float64) bool {
	if cap <= 0 {
		cap = 60
	}
	return fps > 0 && fps < cap*0.7
}

// PriorityTileRate picks the pinned/priority monitor FPS and cap.
// Background tiles capped at the inactive rate are ignored unless they are
// the priority tile.
func PriorityTileRate(snaps map[int]StageWindow, caps map[int]int, priority int, sessionFPS int) (fps float64, cap float64, ok bool) {
	if sessionFPS <= 0 {
		sessionFPS = 60
	}
	if snap, found := snaps[priority]; found {
		tileCap := caps[priority]
		if tileCap <= 0 {
			tileCap = sessionFPS
		}
		return snap.FPS, float64(tileCap), true
	}
	for index, snap := range snaps {
		tileCap := caps[index]
		if tileCap > 0 && tileCap <= inactiveTileCap && index != priority {
			continue
		}
		if snap.Idle {
			continue
		}
		if tileCap <= 0 {
			tileCap = sessionFPS
		}
		return snap.FPS, float64(tileCap), true
	}
	return 0, float64(sessionFPS), false
}

// Apply updates the hold from the instantaneous verdict and the priority tile.
func (h *PipelineHold) Apply(now time.Time, instant string, fps, cap float64) string {
	if h == nil {
		return instant
	}
	shortfall := TileFPSShortfall(fps, cap)
	if instant != "pipeline" || !shortfall {
		h.shortSince = time.Time{}
		h.showing = false
		if instant == "pipeline" {
			return "none"
		}
		return instant
	}
	if h.shortSince.IsZero() {
		h.shortSince = now
	}
	if now.Sub(h.shortSince) < pipelineShowAfter {
		h.showing = false
		return "none"
	}
	h.showing = true
	return "pipeline"
}
