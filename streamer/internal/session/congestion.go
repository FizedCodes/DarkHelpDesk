package session

import (
	"sync"
	"time"

	"darkhelpdesk/streamer/internal/protocol"
)

const (
	congestedVideoWrite   = 18 * time.Millisecond
	fastVideoWrite        = 8 * time.Millisecond
	audioQueueWaitLimit   = 12 * time.Millisecond
	minBitrateScale       = 0.35
	bitrateDecrease       = 0.75
	bitrateRecoverStep    = 0.10
	fastWritesToRecover   = 4
	bitrateHold           = time.Second
	bitrateRecoverEvery   = 200 * time.Millisecond
	slowWritesBeforeCut   = 3
	clearWritesBeforeIdle = 8
)

// congestionController keeps audio packets near 50 pkt/s by dropping surplus
// video and scaling encoder bitrate when the shared TCP socket is busy.
type congestionController struct {
	mu             sync.Mutex
	scale          float64
	congested      bool
	fastStreak     int
	slowStreak     int
	clearStreak    int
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
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

func (c *congestionController) observeVideoWrite(d time.Duration, audioQueued bool, audioWait time.Duration) {
	c.observeLink(d, audioQueued, audioWait, false)
}

func (c *congestionController) observeLink(d time.Duration, audioQueued bool, audioWait time.Duration, queueGrowing bool) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	_ = audioQueued // queued audio alone is not congestion; the writer drains it first.
	now := c.clock()
	if d > 0 {
		c.lastVideoWrite = d
	}
	if audioWait > c.lastAudioWait {
		c.lastAudioWait = audioWait
	}
	if d >= congestedVideoWrite {
		c.slowStreak++
	} else {
		c.slowStreak = 0
	}
	realCongestion := queueGrowing || c.slowStreak >= slowWritesBeforeCut || audioWait >= audioQueueWaitLimit
	if realCongestion {
		c.congested = true
		c.fastStreak = 0
		c.clearStreak = 0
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
		c.clearStreak++
		if c.fastStreak >= fastWritesToRecover {
			if c.clearStreak >= clearWritesBeforeIdle {
				c.congested = false
			}
			c.fastStreak = 0
		}
	} else {
		c.fastStreak = 0
	}
	if c.scale < 1 && (c.lastRecover.IsZero() || now.Sub(c.lastRecover) >= bitrateRecoverEvery) {
		if c.lastCut.IsZero() || now.Sub(c.lastCut) >= bitrateHold {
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
	c.mu.Unlock()
	if wait >= audioQueueWaitLimit {
		c.observeLink(0, false, wait, true)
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
