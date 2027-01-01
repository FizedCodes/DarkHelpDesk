package session

import "time"

const (
	idleRefreshInterval = 2 * time.Second
	recentChangeWindow  = 2 * time.Second
	recentIdleRefresh   = 250 * time.Millisecond
	keyframeDebounce    = 750 * time.Millisecond
	videoQueueLatency   = 150 * time.Millisecond
	defaultFrameBudget  = 32 * 1024
)

type monitorSendState struct {
	pendingDirty      bool
	everSent          bool
	keyframeSent      bool
	lastSentAt        time.Time
	lastSentCaptureAt time.Time
	lastKeyframeAt    time.Time
	lastCapture       []byte
	width             int
	height            int
	captureSeq        uint64
	dirtySeq          uint64
	encodedSeq        uint64
	capturedAt        time.Time
	lastChangeAt      time.Time
	lastSampleHash    uint64
	sampleHashSet     bool
	gpu               captureGPU
}

type captureGPU struct {
	texture uintptr
	device  uintptr
	context uintptr
	width   int
	height  int
}

func IdleRefreshInterval(now, lastChange time.Time, fpsCap int, idleVerify bool) time.Duration {
	if !idleVerify || lastChange.IsZero() || now.Sub(lastChange) >= recentChangeWindow {
		return idleRefreshInterval
	}
	interval := recentIdleRefresh
	if fpsCap > 0 {
		capInterval := time.Second / time.Duration(fpsCap)
		if capInterval > interval {
			interval = capInterval
		}
	}
	return interval
}

func (s *monitorSendState) noteCapture(dirty bool, bgra []byte, width, height int) {
	s.noteCaptureAt(dirty, bgra, width, height, time.Now())
}

func (s *monitorSendState) noteCaptureAt(dirty bool, bgra []byte, width, height int, at time.Time) {
	s.captureSeq++
	s.capturedAt = at
	if dirty {
		s.pendingDirty = true
		s.dirtySeq = s.captureSeq
		s.lastChangeAt = at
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
	return s.idleRefreshDueCap(now, 0, false)
}

func (s *monitorSendState) idleRefreshDueCap(now time.Time, fpsCap int, idleVerify bool) bool {
	if !s.everSent {
		return true
	}
	if s.lastSentAt.IsZero() {
		return true
	}
	return now.Sub(s.lastSentAt) >= IdleRefreshInterval(now, s.lastChangeAt, fpsCap, idleVerify)
}

func (s *monitorSendState) encodeDue(now time.Time, fps int) bool {
	if !s.everSent {
		return true
	}
	if !s.lastSentCaptureAt.IsZero() {
		return EncodeDue(s.lastSentCaptureAt, now, fps)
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
	s.noteSentSeq(now, keyframe, s.captureSeq, s.capturedAt)
}

func (s *monitorSendState) noteSentSeq(now time.Time, keyframe bool, encodedSeq uint64, capturedAt time.Time) {
	s.encodedSeq = encodedSeq
	s.pendingDirty = s.dirtySeq > encodedSeq
	s.everSent = true
	s.lastSentAt = now
	if !capturedAt.IsZero() {
		s.lastSentCaptureAt = capturedAt
	} else {
		s.lastSentCaptureAt = now
	}
	if keyframe {
		s.keyframeSent = true
	}
}

func (s *monitorSendState) latestImage() (bgra []byte, width, height int, seq uint64, capturedAt time.Time) {
	if len(s.lastCapture) == 0 {
		return nil, s.width, s.height, s.captureSeq, s.capturedAt
	}
	// The pipeline encodes this tile before the next capture overwrites lastCapture.
	return s.lastCapture, s.width, s.height, s.captureSeq, s.capturedAt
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
