package session

import (
	"sync"
	"time"

	"darkhelpdesk/streamer/internal/protocol"
)

const (
	congestedVideoWrite = 18 * time.Millisecond
	fastVideoWrite      = 8 * time.Millisecond
	audioQueueWaitLimit = 12 * time.Millisecond
	minBitrateScale     = 0.35
	bitrateDecrease     = 0.75
	bitrateRecoverStep  = 0.04
	fastWritesToRecover = 4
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
}

func newCongestionController() *congestionController {
	return &congestionController{scale: 1}
}

func (c *congestionController) observeVideoWrite(d time.Duration, audioQueued bool, audioWait time.Duration) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lastVideoWrite = d
	if audioWait > c.lastAudioWait {
		c.lastAudioWait = audioWait
	}
	congested := d >= congestedVideoWrite || audioQueued || audioWait >= audioQueueWaitLimit
	if congested {
		c.congested = true
		c.fastStreak = 0
		next := c.scale * bitrateDecrease
		if next < minBitrateScale {
			next = minBitrateScale
		}
		c.scale = next
		return
	}
	if d > 0 && d < fastVideoWrite && !audioQueued {
		c.fastStreak++
		if c.fastStreak >= fastWritesToRecover {
			c.congested = false
			if c.scale < 1 {
				c.scale += bitrateRecoverStep
				if c.scale > 1 {
					c.scale = 1
				}
			}
			c.fastStreak = 0
		}
		return
	}
	c.fastStreak = 0
}

func (c *congestionController) observeAudioWait(wait time.Duration) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lastAudioWait = wait
	if wait >= audioQueueWaitLimit {
		c.audioWaitCount++
		c.congested = true
		c.fastStreak = 0
		next := c.scale * bitrateDecrease
		if next < minBitrateScale {
			next = minBitrateScale
		}
		c.scale = next
	}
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
	if audioQueued {
		c.congested = true
		return !keyframe
	}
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
