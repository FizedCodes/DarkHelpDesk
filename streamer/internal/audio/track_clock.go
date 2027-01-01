package audio

// TrackClock is a per-track sample counter. Desktop and mic must not share one.
type TrackClock struct {
	samples uint64
	frames  uint64
}

// Advance records one frame and returns the sample timestamp of its first sample.
func (c *TrackClock) Advance(frameSamples int) uint64 {
	if c == nil {
		return 0
	}
	start := c.samples
	if frameSamples > 0 {
		c.samples += uint64(frameSamples)
	}
	c.frames++
	return start
}

// Samples is the next sample timestamp.
func (c *TrackClock) Samples() uint64 {
	if c == nil {
		return 0
	}
	return c.samples
}

// Frames is how many frames this track has sent.
func (c *TrackClock) Frames() uint64 {
	if c == nil {
		return 0
	}
	return c.frames
}
