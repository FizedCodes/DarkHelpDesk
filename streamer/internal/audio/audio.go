package audio

import "darkhelpdesk/streamer/internal/mixer"

type Capturer interface {
	Refresh() ([]mixer.Session, []mixer.Mic, error)
	Outputs() []mixer.Mic
	SetOutput(deviceID string) error
	SetMicDevice(deviceID string) error
	CloseMic()
	SetApp(pid int, volume int, muted bool) error
	SetMicBoost(boost bool)
	SetVoiceFX(agc bool, duck bool)
	SetVoiceIsolation(enabled bool)
	SetVoiceIsolationMode(mode string)
	SetNoiseAwareAGC(enabled bool)
	Peaks() (desktop int, mic int)
	DetectedMic() string
	ReadPCM(captureMic bool, micDevice string, micVolume int, master int, muted bool) ([]int16, error)
	Close()
}

// AudioCounter is optional capture-side jitter accounting.
type AudioCounter interface {
	AudioCounters() (underruns int, concealed int, bufferMs int)
}

// ChunkReader emits every complete 20 ms chunk accumulated since the last tick.
type ChunkReader interface {
	ReadPCMChunks(captureMic bool, micDevice string, micVolume int, master int, muted bool) ([][]int16, error)
}

// SplitChunk is one 20 ms desktop chunk and the matching processed mic chunk.
type SplitChunk struct {
	Desktop []int16
	Mic     []int16
}

// SplitChunkReader emits desktop and mic separately so the viewer can process the mic alone.
type SplitChunkReader interface {
	ReadSplitChunks(captureMic bool, micDevice string, micVolume int, master int, muted bool) ([]SplitChunk, error)
}

// CaptureStatsReporter exposes the 10 s mic/desktop health counters.
type CaptureStatsReporter interface {
	CaptureStats() *CaptureStats
}

// MicController applies capture on/off without waiting for the next mixer snapshot.
type MicController interface {
	SetCaptureMic(on bool)
}

func Open() (Capturer, error) { return openPlatform() }

// PCMU (G.711 mu-law) keeps the Windows binary CGO-free and is accepted by browsers.
func EncodePCMU(samples []int16) []byte {
	out := make([]byte, len(samples))
	for i, sample := range samples {
		out[i] = linearToUlaw(sample)
	}
	return out
}

func linearToUlaw(sample int16) byte {
	const bias = 0x84
	const clip = 32635
	sign := byte(0)
	pcm := int(sample)
	if pcm < 0 {
		pcm = -pcm
		sign = 0x80
	}
	if pcm > clip {
		pcm = clip
	}
	pcm += bias
	exponent := 7
	for expMask := 0x4000; exponent > 0 && pcm&expMask == 0; exponent-- {
		expMask >>= 1
	}
	mantissa := (pcm >> (exponent + 3)) & 0x0F
	return ^(sign | byte(exponent<<4) | byte(mantissa))
}
