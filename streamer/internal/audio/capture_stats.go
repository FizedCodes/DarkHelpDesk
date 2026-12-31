package audio

import (
	"fmt"
	"sync"
	"sync/atomic"
)

// CaptureStats counts mic and desktop capture health for the 10 s log.
type CaptureStats struct {
	mu sync.Mutex

	MicFormat     string
	DesktopFormat string
	MicPeak       int
	DesktopPeak   int

	MicUnderruns      atomic.Uint64
	DesktopUnderruns  atomic.Uint64
	MicOverflows      atomic.Uint64
	DesktopOverflows  atomic.Uint64
	Discontinuities   atomic.Uint64
	SilentFlags       atomic.Uint64
	SuppressedPackets atomic.Uint64
	QueueDrops        atomic.Uint64
	SentPackets       atomic.Uint64
	MicReadErrors     atomic.Uint64
	MicReopens        atomic.Uint64
}

func (s *CaptureStats) NoteFormat(mic, desktop string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if mic != "" {
		s.MicFormat = mic
	}
	if desktop != "" {
		s.DesktopFormat = desktop
	}
	s.mu.Unlock()
}

func (s *CaptureStats) NotePeaks(mic, desktop int) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.MicPeak = mic
	s.DesktopPeak = desktop
	s.mu.Unlock()
}

func (s *CaptureStats) Line() string {
	if s == nil {
		return "audio stats unavailable"
	}
	s.mu.Lock()
	micFmt, deskFmt := s.MicFormat, s.DesktopFormat
	micPk, deskPk := s.MicPeak, s.DesktopPeak
	s.mu.Unlock()
	return fmt.Sprintf(
		"audio micFmt=%s deskFmt=%s micPeak=%d deskPeak=%d micUnderrun=%d deskUnderrun=%d micOverflow=%d deskOverflow=%d discontinuity=%d silent=%d suppressed=%d queueDrop=%d sent=%d micErr=%d micReopen=%d",
		micFmt, deskFmt, micPk, deskPk,
		s.MicUnderruns.Load(), s.DesktopUnderruns.Load(), s.MicOverflows.Load(), s.DesktopOverflows.Load(),
		s.Discontinuities.Load(), s.SilentFlags.Load(), s.SuppressedPackets.Load(), s.QueueDrops.Load(),
		s.SentPackets.Load(), s.MicReadErrors.Load(), s.MicReopens.Load(),
	)
}

func FormatAudioFormat(format Format) string {
	kind := "pcm"
	if format.Float {
		kind = "float"
	}
	return fmt.Sprintf("%dHz/%dch/%dbit/%s", format.SampleRate, format.Channels, format.Bits, kind)
}
