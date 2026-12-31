package session

import "time"

const (
	idleRefreshInterval = 2 * time.Second
	keyframeDebounce    = 750 * time.Millisecond
	videoQueueLatency   = 150 * time.Millisecond
	defaultFrameBudget  = 32 * 1024
)

type monitorSendState struct {
	pendingDirty   bool
	everSent       bool
	keyframeSent   bool
	lastSentAt     time.Time
	lastKeyframeAt time.Time
	lastCapture    []byte
	width          int
	height         int
}

func (s *monitorSendState) noteCapture(dirty bool, bgra []byte, width, height int) {
	if dirty {
		s.pendingDirty = true
	}
	if len(bgra) > 0 {
		if cap(s.lastCapture) < len(bgra) {
			s.lastCapture = make([]byte, len(bgra))
		} else {
			s.lastCapture = s.lastCapture[:len(bgra)]
		}
		copy(s.lastCapture, bgra)
		s.width = width
		s.height = height
	}
}

func (s *monitorSendState) idleRefreshDue(now time.Time) bool {
	if !s.everSent {
		return true
	}
	if s.lastSentAt.IsZero() {
		return true
	}
	return now.Sub(s.lastSentAt) >= idleRefreshInterval
}

func (s *monitorSendState) encodeDue(now time.Time, fps int) bool {
	if !s.everSent {
		return true
	}
	return EncodeDue(s.lastSentAt, now, fps)
}

func (s *monitorSendState) idleNow() bool {
	return s.everSent && !s.pendingDirty
}

func (s *monitorSendState) shouldEncode(dirty, keyframePending bool, now time.Time) bool {
	if keyframePending || !s.everSent || s.pendingDirty || dirty {
		return true
	}
	return s.idleRefreshDue(now)
}

func (s *monitorSendState) noteSent(now time.Time, keyframe bool) {
	s.pendingDirty = false
	s.everSent = true
	s.lastSentAt = now
	if keyframe {
		s.keyframeSent = true
	}
}

func (s *monitorSendState) noteSkip() {
	// Keep pendingDirty so a skipped change is encoded at the next opportunity.
}

func keyframeRequestAllowed(last time.Time, now time.Time) bool {
	if last.IsZero() {
		return true
	}
	return now.Sub(last) >= keyframeDebounce
}

func videoQueueCongested(queuedBytes, frameBudget int, oldestAge time.Duration) bool {
	if frameBudget <= 0 {
		frameBudget = defaultFrameBudget
	}
	if queuedBytes > 2*frameBudget {
		return true
	}
	return oldestAge >= videoQueueLatency
}

func frameBudgetBytes(quality, fps int) int {
	if fps <= 0 {
		fps = 60
	}
	bitrate := 6_000_000
	switch quality {
	case 1:
		bitrate = 800_000
	case 2:
		bitrate = 1_200_000
	case 3:
		bitrate = 2_000_000
	case 4:
		bitrate = 3_000_000
	case 5:
		bitrate = 4_500_000
	case 6:
		bitrate = 6_000_000
	case 7:
		bitrate = 8_500_000
	case 8:
		bitrate = 12_000_000
	case 9:
		bitrate = 16_000_000
	}
	budget := bitrate / 8 / fps
	if budget < 8*1024 {
		budget = 8 * 1024
	}
	return budget
}
