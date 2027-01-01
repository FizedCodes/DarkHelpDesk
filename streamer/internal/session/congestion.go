package session

import (
	"sync"
	"time"

	"darkhelpdesk/streamer/internal/protocol"
)

const (
	congestedVideoWrite = 18 * time.Millisecond
	fastVideoWrite      = 8 * time.Millisecond
	minBitrateScale     = 0.50
	bitrateDecrease     = 0.75
	bitrateRecoverStep  = 0.12
	fastWritesToRecover = 4
	bitrateHold         = 500 * time.Millisecond
	bitrateRecoverEvery = 200 * time.Millisecond
)

// congestionController keeps audio packets near 50 pkt/s by dropping surplus
// video and scaling encoder bitrate when the shared TCP socket is busy.
type congestionController struct {
	mu             sync.Mutex
	scale          float64
	congested      bool
	fastStreak     int
	lastVideoWrite time.Duration
	lastAudioWait  time.Duration
	droppedVideo   int
	audioWaitCount int
	lastCut        time.Time
	lastRecover    time.Time
	now            func() time.Time
}

func newCongestionController() *congestionController {
	return &congestionController{scale: 1, now: time.Now}
}

func (c *congestionController) clock() time.Time {
	if c != nil && c.now != nil {
		return c.now()
	}
	return time.Now()
}

func (c *congestionController) observeVideoWrite(d time.Duration, audioQueued bool, audioWait time.Duration) {
	c.observeLink(d, audioQueued, audioWait, false, false)
}

func (c *congestionController) observeLink(d time.Duration, audioQueued bool, audioWait time.Duration, queueGrowing, overBudget bool) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	_ = audioQueued // queued audio alone is not congestion
	_ = audioWait
	now := c.clock()
	if d > 0 {
		c.lastVideoWrite = d
	}
	realCongestion := d >= congestedVideoWrite || queueGrowing || overBudget
	if realCongestion {
		c.congested = true
		c.fastStreak = 0
		if c.lastCut.IsZero() || now.Sub(c.lastCut) >= bitrateHold {
			next := c.scale * bitrateDecrease
			if next < minBitrateScale {
				next = minBitrateScale
			}
			c.scale = next
			c.lastCut = now
		}
		return
	}
	if d > 0 && d < fastVideoWrite {
		c.fastStreak++
		if c.fastStreak >= fastWritesToRecover {
			c.congested = false
			c.fastStreak = 0
		}
	} else if d > 0 {
		c.fastStreak = 0
	}
	if c.scale < 1 && (c.lastCut.IsZero() || now.Sub(c.lastCut) >= bitrateHold) {
		if c.lastRecover.IsZero() || now.Sub(c.lastRecover) >= bitrateRecoverEvery {
			c.scale += bitrateRecoverStep
			if c.scale > 1 {
				c.scale = 1
			}
			c.lastRecover = now
		}
	}
}

func (c *congestionController) observeAudioWait(wait time.Duration) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.lastAudioWait = wait
	if wait >= 12*time.Millisecond {
		c.audioWaitCount++
	}
	c.mu.Unlock()
}

func (c *congestionController) noteDrop() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.droppedVideo++
	c.mu.Unlock()
}

func (c *congestionController) shouldSkipVideo(keyframe bool, audioQueued bool) bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	_ = audioQueued
	return c.congested && !keyframe
}

func (c *congestionController) bitrateScale() float64 {
	if c == nil {
		return 1
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.scale <= 0 {
		return 1
	}
	return c.scale
}

func (c *congestionController) snapshot() (scale float64, congested bool, dropped int, videoWrite, audioWait time.Duration) {
	if c == nil {
		return 1, false, 0, 0, 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.scale, c.congested, c.droppedVideo, c.lastVideoWrite, c.lastAudioWait
}

func (c *congestionController) isCongested() bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.congested
}

func videoPacketIsKeyframe(kind byte, payload []byte) bool {
	switch kind {
	case protocol.TypeJPEG, protocol.TypeJPEGMonitor:
		return true
	case protocol.TypeVideo:
		return len(payload) > 0 && payload[0] == 1
	case protocol.TypeVideoMonitor:
		return len(payload) > 1 && payload[1] == 1
	default:
		return true
	}
}
