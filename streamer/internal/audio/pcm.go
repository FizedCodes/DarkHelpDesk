package audio

import "math"

const (
	CanonicalRate     = 48000
	CanonicalChannels = 2
	PCMURate          = 8000
)

// Format describes a WASAPI mix format.
type Format struct {
	SampleRate int
	Channels   int
	Bits       int
	Float      bool
}

func (f Format) BytesPerFrame() int {
	channels := f.Channels
	if channels < 1 {
		channels = 1
	}
	bits := f.Bits
	if bits < 8 {
		bits = 16
	}
	return channels * ((bits + 7) / 8)
}

// DecodeToCanonical converts interleaved PCM/float samples to 48 kHz stereo int16.
func DecodeToCanonical(raw []byte, format Format) []int16 {
	if len(raw) == 0 {
		return nil
	}
	channels := format.Channels
	if channels < 1 {
		channels = 1
	}
	rate := format.SampleRate
	if rate < 1 {
		rate = CanonicalRate
	}
	frames := len(raw) / format.BytesPerFrame()
	if frames == 0 {
		return nil
	}
	stereo := make([]int16, frames*2)
	for i := 0; i < frames; i++ {
		left := sampleAt(raw, format, i, 0)
		right := left
		if channels > 1 {
			right = sampleAt(raw, format, i, 1)
		}
		stereo[i*2] = left
		stereo[i*2+1] = right
	}
	if rate == CanonicalRate {
		return stereo
	}
	return ResampleStereo(stereo, rate, CanonicalRate)
}

// DecodeToCanonicalStateful is DecodeToCanonical with a continuous resampler.
func DecodeToCanonicalStateful(raw []byte, format Format, resampler *StereoResampler) []int16 {
	if len(raw) == 0 {
		return nil
	}
	channels := format.Channels
	if channels < 1 {
		channels = 1
	}
	rate := format.SampleRate
	if rate < 1 {
		rate = CanonicalRate
	}
	frames := len(raw) / format.BytesPerFrame()
	if frames == 0 {
		return nil
	}
	stereo := make([]int16, frames*2)
	for i := 0; i < frames; i++ {
		left := sampleAt(raw, format, i, 0)
		right := left
		if channels > 1 {
			right = sampleAt(raw, format, i, 1)
		}
		stereo[i*2] = left
		stereo[i*2+1] = right
	}
	if rate == CanonicalRate {
		return stereo
	}
	if resampler == nil {
		return ResampleStereo(stereo, rate, CanonicalRate)
	}
	return resampler.Push(stereo, rate, CanonicalRate)
}

func sampleAt(raw []byte, format Format, frame, channel int) int16 {
	channels := format.Channels
	if channels < 1 {
		channels = 1
	}
	if channel >= channels {
		channel = channels - 1
	}
	bits := format.Bits
	if bits < 8 {
		bits = 16
	}
	width := (bits + 7) / 8
	offset := (frame*channels + channel) * width
	if offset+width > len(raw) {
		return 0
	}
	if format.Float && bits == 32 {
		bits32 := uint32(raw[offset]) | uint32(raw[offset+1])<<8 | uint32(raw[offset+2])<<16 | uint32(raw[offset+3])<<24
		value := math.Float32frombits(bits32)
		if value > 1 {
			value = 1
		}
		if value < -1 {
			value = -1
		}
		return int16(value * 32767)
	}
	switch width {
	case 1:
		return int16(int(raw[offset])-128) << 8
	case 2:
		return int16(uint16(raw[offset]) | uint16(raw[offset+1])<<8)
	case 3:
		v := int32(raw[offset]) | int32(raw[offset+1])<<8 | int32(raw[offset+2])<<16
		if v&0x800000 != 0 {
			v |= ^0xffffff
		}
		return int16(v >> 8)
	default:
		v := int32(uint32(raw[offset]) | uint32(raw[offset+1])<<8 | uint32(raw[offset+2])<<16 | uint32(raw[offset+3])<<24)
		return int16(v >> 16)
	}
}

// StereoResampler keeps leftover frames so packet-boundary resample stays continuous.
type StereoResampler struct {
	pending []int16
	phase   float64
	from    int
	to      int
}

func (r *StereoResampler) Reset() {
	if r == nil {
		return
	}
	r.pending = r.pending[:0]
	r.phase = 0
	r.from = 0
	r.to = 0
}

// Push resamples one capture packet without dropping the interpolation remainder.
func (r *StereoResampler) Push(in []int16, fromRate, toRate int) []int16 {
	if r == nil {
		return ResampleStereo(in, fromRate, toRate)
	}
	if fromRate <= 0 || toRate <= 0 || len(in) < 2 {
		return nil
	}
	if r.from != 0 && (r.from != fromRate || r.to != toRate) {
		r.Reset()
	}
	r.from, r.to = fromRate, toRate
	if fromRate == toRate {
		return append([]int16(nil), in...)
	}
	merged := append(append([]int16(nil), r.pending...), in...)
	inFrames := len(merged) / 2
	if inFrames < 2 {
		r.pending = merged
		return nil
	}
	ratio := float64(fromRate) / float64(toRate)
	out := make([]int16, 0, int(float64(len(in)/2)*float64(toRate)/float64(fromRate))+4)
	for r.phase+1 < float64(inFrames) {
		i0 := int(r.phase)
		i1 := i0 + 1
		frac := r.phase - float64(i0)
		for ch := 0; ch < 2; ch++ {
			a := float64(merged[i0*2+ch])
			b := float64(merged[i1*2+ch])
			out = append(out, int16(a+(b-a)*frac))
		}
		r.phase += ratio
	}
	consumed := int(r.phase)
	if consumed > inFrames-1 {
		consumed = inFrames - 1
	}
	if consumed < 0 {
		consumed = 0
	}
	r.pending = append([]int16(nil), merged[consumed*2:]...)
	r.phase -= float64(consumed)
	return out
}

// ResampleStereo linearly resamples interleaved stereo int16 audio.
func ResampleStereo(in []int16, fromRate, toRate int) []int16 {
	if fromRate <= 0 || toRate <= 0 || len(in) < 2 {
		return append([]int16(nil), in...)
	}
	if fromRate == toRate {
		return append([]int16(nil), in...)
	}
	inFrames := len(in) / 2
	outFrames := int(math.Round(float64(inFrames) * float64(toRate) / float64(fromRate)))
	if outFrames < 1 {
		outFrames = 1
	}
	out := make([]int16, outFrames*2)
	for i := 0; i < outFrames; i++ {
		src := float64(i) * float64(fromRate) / float64(toRate)
		i0 := int(src)
		if i0 >= inFrames {
			i0 = inFrames - 1
		}
		i1 := i0 + 1
		if i1 >= inFrames {
			i1 = inFrames - 1
		}
		frac := src - float64(i0)
		for ch := 0; ch < 2; ch++ {
			a := float64(in[i0*2+ch])
			b := float64(in[i1*2+ch])
			out[i*2+ch] = int16(a + (b-a)*frac)
		}
	}
	return out
}

// ApplyDesktopGain scales or mutes desktop loopback without touching the mic.
func ApplyDesktopGain(desktop []int16, volume int, muted bool) []int16 {
	out := append([]int16(nil), desktop...)
	if muted || volume <= 0 {
		for i := range out {
			out[i] = 0
		}
		return out
	}
	if volume >= 100 {
		return out
	}
	for i := range out {
		out[i] = int16(int(out[i]) * volume / 100)
	}
	return out
}

// MixDesktopAndMic applies desktop volume/mute first, then mixes the capture mic.
func MixDesktopAndMic(desktop, mic []int16, master int, muted bool, micVolume int) []int16 {
	return MixStereo(ApplyDesktopGain(desktop, master, muted), mic, MicGain(micVolume, micVolume > 100))
}

// MicGain maps mixer percent onto linear gain. Boost allows up to 300%.
func MicGain(volume int, boost bool) float32 {
	if volume < 0 {
		volume = 0
	}
	limit := 100
	if boost {
		limit = 300
	}
	if volume > limit {
		volume = limit
	}
	return float32(volume) / 100
}

// ApplyMicGain scales mic samples and soft-limits boosted peaks with a tanh knee above 0.85.
func ApplyMicGain(mic []int16, volume int, boost bool) []int16 {
	gain := MicGain(volume, boost)
	out := make([]int16, len(mic))
	for i, sample := range mic {
		out[i] = softClipKnee(float64(sample) * float64(gain))
	}
	return out
}

// MixCanonical sums already-resampled 48 kHz stereo buffers with soft clipping.
func MixCanonical(parts ...[]int16) []int16 {
	n := 0
	for _, part := range parts {
		if len(part) > n {
			n = len(part)
		}
	}
	n -= n % 2
	out := make([]int16, n)
	acc := make([]float64, n)
	for _, part := range parts {
		limit := len(part)
		if limit > n {
			limit = n
		}
		limit -= limit % 2
		for i := 0; i < limit; i++ {
			acc[i] += float64(part[i])
		}
	}
	for i := 0; i < n; i++ {
		out[i] = softClip(acc[i])
	}
	return out
}

// MixStereo adds mic into desktop with gain and soft clipping.
func MixStereo(desktop, mic []int16, micGain float32) []int16 {
	n := len(desktop)
	if len(mic) < n {
		n = len(mic)
	}
	n -= n % 2
	out := make([]int16, len(desktop))
	copy(out, desktop)
	clip := softClip
	if micGain > 1 {
		clip = softClipKnee
	}
	for i := 0; i < n; i++ {
		mixed := float64(desktop[i]) + float64(mic[i])*float64(micGain)
		out[i] = clip(mixed)
	}
	return out
}

func softClipKnee(sample float64) int16 {
	const limit = 32767.0
	x := sample / limit
	ax := math.Abs(x)
	if ax > 0.85 {
		sign := 1.0
		if x < 0 {
			sign = -1
		}
		over := (ax - 0.85) / 0.15
		ax = 0.85 + 0.15*math.Tanh(over)
		x = sign * ax
	}
	sample = x * limit
	if sample > 32767 {
		sample = 32767
	}
	if sample < -32768 {
		sample = -32768
	}
	return int16(sample)
}

func softClip(sample float64) int16 {
	const limit = 32767.0
	if sample > limit {
		sample = limit + (sample-limit)/(1+(sample-limit)/limit)
	} else if sample < -limit {
		sample = -limit + (sample+limit)/(1+(-sample-limit)/limit)
	}
	if sample > 32767 {
		sample = 32767
	}
	if sample < -32768 {
		sample = -32768
	}
	return int16(sample)
}

const bufferFlagSilent = 0x2

// CanonicalChunkFrames is one 20 ms stereo chunk at 48 kHz.
const CanonicalChunkFrames = CanonicalRate / 50

// CapturePacket is one WASAPI GetBuffer result.
type CapturePacket struct {
	Data   []byte
	Frames int
	Flags  uint32
}

// SampleFIFO holds canonical 48 kHz stereo samples between capture ticks.
type SampleFIFO struct {
	buf       []int16
	holdL     int16
	holdR     int16
	conceal   bool
	Underruns int
	Concealed int
	Overflows int
}

// EnableConceal holds the last sample and fades instead of zero-filling underruns.
func (f *SampleFIFO) EnableConceal(on bool) {
	if f == nil {
		return
	}
	f.conceal = on
}

// SampleFIFOMaxSamples is ~250 ms of 48 kHz stereo. Capture stalls keep a
// bounded queue instead of building a multi-second replay.
const SampleFIFOMaxSamples = 13 * CanonicalChunkFrames * CanonicalChannels

// CorrectDesktopDrift drops or inserts a few frames so loopback clock drift cannot
// grow the FIFO or starve playback. It returns the estimated drift in parts per million.
func (f *SampleFIFO) CorrectDesktopDrift(targetSamples int) float64 {
	if f == nil || targetSamples <= 0 {
		return 0
	}
	extra := len(f.buf) - targetSamples
	ppm := float64(extra) / float64(targetSamples) * 1_000_000
	if extra > CanonicalChannels*2 {
		drop := extra / 8
		drop -= drop % CanonicalChannels
		if drop < CanonicalChannels {
			drop = CanonicalChannels
		}
		if drop > extra {
			drop = extra - extra%CanonicalChannels
		}
		if drop > 0 && drop < len(f.buf) {
			f.buf = append([]int16(nil), f.buf[drop:]...)
		}
	} else if extra < -CanonicalChannels*2 && len(f.buf) >= CanonicalChannels {
		insert := (-extra) / 8
		insert -= insert % CanonicalChannels
		if insert < CanonicalChannels {
			insert = CanonicalChannels
		}
		lastL := f.buf[len(f.buf)-2]
		lastR := f.buf[len(f.buf)-1]
		for i := 0; i < insert; i += CanonicalChannels {
			f.buf = append(f.buf, lastL, lastR)
		}
	}
	return ppm
}

func (f *SampleFIFO) Push(samples []int16) {
	if len(samples) == 0 {
		return
	}
	f.buf = append(f.buf, samples...)
	if len(f.buf) > SampleFIFOMaxSamples {
		f.buf = append([]int16(nil), f.buf[len(f.buf)-SampleFIFOMaxSamples:]...)
		f.Overflows++
	}
}

func (f *SampleFIFO) Len() int { return len(f.buf) }

func (f *SampleFIFO) Reset() { f.buf = f.buf[:0] }

// TakeFrames returns exactly frames*2 samples, zero-filling only on underrun.
func (f *SampleFIFO) TakeFrames(frames int) []int16 {
	if frames < 0 {
		frames = 0
	}
	need := frames * CanonicalChannels
	out := make([]int16, need)
	n := copy(out, f.buf)
	if n > 0 {
		f.holdL = out[n-2]
		if n >= 2 {
			f.holdR = out[n-1]
		} else {
			f.holdR = f.holdL
		}
	}
	if n >= len(f.buf) {
		f.buf = f.buf[:0]
		if n < need {
			f.Underruns++
			if f.conceal {
				f.concealTail(out, n)
			}
		}
		return out
	}
	f.buf = append([]int16(nil), f.buf[n:]...)
	return out
}

func (f *SampleFIFO) concealTail(out []int16, filled int) {
	f.Concealed++
	holdL := f.holdL
	holdR := f.holdR
	for i := filled; i+1 < len(out); i += 2 {
		holdL = int16(float64(holdL) * 0.92)
		holdR = int16(float64(holdR) * 0.92)
		out[i] = holdL
		out[i+1] = holdR
	}
	f.holdL = holdL
	f.holdR = holdR
}

// DrainCapturePackets concatenates every queued WASAPI packet, zeroing SILENT buffers.
func DrainCapturePackets(packets []CapturePacket, format Format) []int16 {
	var raw []byte
	for _, packet := range packets {
		raw = append(raw, CaptureBytes(packet.Data, packet.Frames, format, packet.Flags)...)
	}
	return DecodeToCanonical(raw, format)
}

// CaptureBytes copies a WASAPI packet. Silent buffers become zeros and never read the capture pointer.
func CaptureBytes(data []byte, frames int, format Format, flags uint32) []byte {
	width := format.BytesPerFrame()
	if width <= 0 {
		width = 4
	}
	if frames < 0 {
		frames = 0
	}
	need := frames * width
	out := make([]byte, need)
	if flags&bufferFlagSilent != 0 || len(data) == 0 {
		return out
	}
	if len(data) < need {
		need = len(data)
	}
	copy(out, data[:need])
	return out
}

// FramePCM16 prefixes interleaved PCM16 with sample rate and channel count.
func FramePCM16(sampleRate, channels int, samples []int16) []byte {
	out := make([]byte, 5+len(samples)*2)
	out[0] = byte(sampleRate >> 24)
	out[1] = byte(sampleRate >> 16)
	out[2] = byte(sampleRate >> 8)
	out[3] = byte(sampleRate)
	out[4] = byte(channels)
	for i, sample := range samples {
		out[5+i*2] = byte(sample)
		out[6+i*2] = byte(sample >> 8)
	}
	return out
}

// DownsampleStereo halves 48 kHz stereo to 24 kHz stereo for Low-Data Mode.
func DownsampleStereo(in []int16) []int16 {
	frames := len(in) / 2
	outFrames := frames / 2
	out := make([]int16, outFrames*2)
	for i := 0; i < outFrames; i++ {
		out[i*2] = in[i*4]
		out[i*2+1] = in[i*4+1]
	}
	return out
}

// ToPCMUMono downmixes 48 kHz stereo to 8 kHz mono mu-law for the browser player.
func ToPCMUMono(stereo48 []int16) []byte {
	if len(stereo48) < 2 {
		return EncodePCMU(make([]int16, 160))
	}
	mono := make([]int16, len(stereo48)/2)
	for i := 0; i < len(mono); i++ {
		mono[i] = int16((int32(stereo48[i*2]) + int32(stereo48[i*2+1])) / 2)
	}
	down := resampleMono(mono, CanonicalRate, PCMURate)
	return EncodePCMU(down)
}

func resampleMono(in []int16, fromRate, toRate int) []int16 {
	if fromRate == toRate || len(in) == 0 {
		return in
	}
	outFrames := int(math.Round(float64(len(in)) * float64(toRate) / float64(fromRate)))
	if outFrames < 1 {
		outFrames = 1
	}
	out := make([]int16, outFrames)
	for i := 0; i < outFrames; i++ {
		src := float64(i) * float64(fromRate) / float64(toRate)
		i0 := int(src)
		if i0 >= len(in) {
			i0 = len(in) - 1
		}
		i1 := i0 + 1
		if i1 >= len(in) {
			i1 = len(in) - 1
		}
		frac := src - float64(i0)
		out[i] = int16(float64(in[i0]) + (float64(in[i1])-float64(in[i0]))*frac)
	}
	return out
}
