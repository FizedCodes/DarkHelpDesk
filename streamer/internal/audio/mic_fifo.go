package audio

const (
	MicPrimeFrames     = CanonicalChunkFrames * 2 // ~40 ms
	MicFIFOMaxSamples  = 20 * CanonicalChunkFrames * CanonicalChannels
	CatchUpMaxChunks   = 5
	micCrossfadeFrames = 48
	micDriftSlack      = CanonicalChunkFrames / 4
)

// MicFIFO primes, bounds, drift-corrects, and crossfades the capture mic.
// Desktop loopback keeps its own FIFO.
type MicFIFO struct {
	fifo       SampleFIFO
	primed     bool
	hadAudio   bool
	crossLeft  int
	prevL      int16
	prevR      int16
	Overflows  int
	Underruns  int
	Crossfades int
}

func NewMicFIFO() *MicFIFO {
	fifo := &MicFIFO{}
	fifo.fifo.EnableConceal(true)
	return fifo
}

func (f *MicFIFO) Reset() {
	if f == nil {
		return
	}
	f.fifo.Reset()
	f.primed = false
	f.hadAudio = false
	f.crossLeft = 0
}

func (f *MicFIFO) Len() int {
	if f == nil {
		return 0
	}
	return f.fifo.Len()
}

func (f *MicFIFO) Push(samples []int16) {
	if f == nil || len(samples) == 0 {
		return
	}
	f.fifo.Push(samples)
	if f.fifo.Len() > MicFIFOMaxSamples {
		drop := f.fifo.Len() - MicFIFOMaxSamples
		drop -= drop % CanonicalChannels
		_ = f.fifo.TakeFrames(drop / CanonicalChannels)
		f.Overflows++
	}
	f.correctDrift()
}

func (f *MicFIFO) correctDrift() {
	target := MicPrimeFrames * CanonicalChannels
	extra := f.fifo.Len() - target - micDriftSlack*CanonicalChannels
	if extra >= CanonicalChannels*2 {
		// Drop one stereo frame pair so a fast capture clock does not grow latency.
		_ = f.fifo.TakeFrames(1)
	}
}

// TakeChunk returns one 20 ms mic chunk. Until the FIFO is primed it returns silence
// without counting an underrun. A returning signal is crossfaded from the last sample.
func (f *MicFIFO) TakeChunk() []int16 {
	need := CanonicalChunkFrames * CanonicalChannels
	out := make([]int16, need)
	if f == nil {
		return out
	}
	if !f.primed {
		if f.fifo.Len() < MicPrimeFrames*CanonicalChannels {
			return out
		}
		f.primed = true
	}
	if f.fifo.Len() < need {
		f.Underruns++
		f.fifo.Underruns++
		got := f.fifo.TakeFrames(CanonicalChunkFrames)
		copy(out, got)
		f.hadAudio = false
		if len(got) >= 2 {
			f.prevL, f.prevR = got[len(got)-2], got[len(got)-1]
		}
		return out
	}
	chunk := f.fifo.TakeFrames(CanonicalChunkFrames)
	if !f.hadAudio {
		f.crossLeft = micCrossfadeFrames
		f.Crossfades++
	}
	f.hadAudio = true
	if f.crossLeft > 0 {
		chunk = f.crossfade(chunk)
	}
	if len(chunk) >= 2 {
		f.prevL, f.prevR = chunk[len(chunk)-2], chunk[len(chunk)-1]
	}
	return chunk
}

func (f *MicFIFO) crossfade(chunk []int16) []int16 {
	frames := len(chunk) / CanonicalChannels
	for i := 0; i < frames && f.crossLeft > 0; i++ {
		t := float64(micCrossfadeFrames-f.crossLeft+1) / float64(micCrossfadeFrames)
		chunk[i*2] = int16(float64(f.prevL)*(1-t) + float64(chunk[i*2])*t)
		chunk[i*2+1] = int16(float64(f.prevR)*(1-t) + float64(chunk[i*2+1])*t)
		f.crossLeft--
	}
	return chunk
}

// CompleteCaptureChunks is how many whole 20 ms chunks a late tick should emit.
func CompleteCaptureChunks(availableSamples, chunkSamples, maxChunks int) int {
	if chunkSamples <= 0 || availableSamples < chunkSamples {
		return 0
	}
	n := availableSamples / chunkSamples
	if maxChunks > 0 && n > maxChunks {
		return maxChunks
	}
	return n
}

// DesktopChunkCount is how many 20 ms chunks one desktop tick emits. A tick on
// time emits one chunk; extra chunks only drain whole chunks a late tick left behind.
func DesktopChunkCount(availableSamples int) int {
	n := CompleteCaptureChunks(availableSamples, CanonicalChunkFrames*CanonicalChannels, CatchUpMaxChunks)
	if n == 0 {
		return 1
	}
	return n
}
