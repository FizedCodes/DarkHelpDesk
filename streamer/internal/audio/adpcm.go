package audio

var imaIndexTable = [16]int{-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8}

var imaStepTable = [89]int{
	7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
	19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
	50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
	130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
	337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
	876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
	2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
	5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
	15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
}

type adpcmState struct {
	pred  int
	index int
}

func clampIndex(index int) int {
	if index < 0 {
		return 0
	}
	if index > 88 {
		return 88
	}
	return index
}

func clampPred(pred int) int {
	if pred > 32767 {
		return 32767
	}
	if pred < -32768 {
		return -32768
	}
	return pred
}

func encodeNibble(sample int, state *adpcmState) byte {
	step := imaStepTable[state.index]
	diff := sample - state.pred
	nibble := 0
	if diff < 0 {
		nibble = 8
		diff = -diff
	}
	vpdiff := step >> 3
	if diff >= step {
		nibble |= 4
		diff -= step
		vpdiff += step
	}
	if diff >= step>>1 {
		nibble |= 2
		diff -= step >> 1
		vpdiff += step >> 1
	}
	if diff >= step>>2 {
		nibble |= 1
		vpdiff += step >> 2
	}
	if nibble&8 != 0 {
		state.pred -= vpdiff
	} else {
		state.pred += vpdiff
	}
	state.pred = clampPred(state.pred)
	state.index = clampIndex(state.index + imaIndexTable[nibble])
	return byte(nibble)
}

func decodeNibble(nibble byte, state *adpcmState) int16 {
	step := imaStepTable[state.index]
	vpdiff := step >> 3
	if nibble&4 != 0 {
		vpdiff += step
	}
	if nibble&2 != 0 {
		vpdiff += step >> 1
	}
	if nibble&1 != 0 {
		vpdiff += step >> 2
	}
	if nibble&8 != 0 {
		state.pred -= vpdiff
	} else {
		state.pred += vpdiff
	}
	state.pred = clampPred(state.pred)
	state.index = clampIndex(state.index + imaIndexTable[nibble&0x0f])
	return int16(state.pred)
}

func appendState(dst []byte, state adpcmState) []byte {
	pred := int16(state.pred)
	return append(dst, byte(pred), byte(pred>>8), byte(state.index))
}

func readState(payload []byte, offset int) (adpcmState, bool) {
	if offset+3 > len(payload) {
		return adpcmState{}, false
	}
	pred := int(int16(uint16(payload[offset]) | uint16(payload[offset+1])<<8))
	return adpcmState{pred: pred, index: clampIndex(int(payload[offset+2]))}, true
}

// ADPCMEncoder carries IMA step index across packets so packet starts stay continuous.
// Each packet still stores the predictor and step index, so a dropped packet does not
// break the next one.
type ADPCMEncoder struct {
	index []int
}

func NewADPCMEncoder() *ADPCMEncoder {
	return &ADPCMEncoder{}
}

func (e *ADPCMEncoder) Reset() {
	if e == nil {
		return
	}
	e.index = nil
}

// FrameADPCM encodes one self-contained IMA ADPCM packet.
// Layout: [sampleRate:4][channels:1][leftState:3][rightState:3 if stereo][nibbles...]
func FrameADPCM(sampleRate, channels int, samples []int16) []byte {
	return frameADPCM(sampleRate, channels, samples, nil)
}

// Encode frames one packet and keeps the ending step index for the next packet.
func (e *ADPCMEncoder) Encode(sampleRate, channels int, samples []int16) []byte {
	if e == nil {
		return FrameADPCM(sampleRate, channels, samples)
	}
	return frameADPCM(sampleRate, channels, samples, e)
}

func frameADPCM(sampleRate, channels int, samples []int16, carry *ADPCMEncoder) []byte {
	if channels != 1 && channels != 2 {
		channels = 2
	}
	frames := len(samples) / channels
	if frames < 1 {
		frames = 1
		samples = make([]int16, channels)
	}
	header := 5 + channels*3
	nibbleCount := 0
	if frames > 1 {
		nibbleCount = (frames - 1) * channels
	}
	out := make([]byte, header+(nibbleCount+1)/2)
	out[0] = byte(sampleRate >> 24)
	out[1] = byte(sampleRate >> 16)
	out[2] = byte(sampleRate >> 8)
	out[3] = byte(sampleRate)
	out[4] = byte(channels)

	states := make([]adpcmState, channels)
	for ch := 0; ch < channels; ch++ {
		index := 0
		if carry != nil && ch < len(carry.index) {
			index = clampIndex(carry.index[ch])
		}
		states[ch] = adpcmState{pred: int(samples[ch]), index: index}
		copy(out[5+ch*3:], appendState(nil, states[ch]))
	}

	nibbleAt := 0
	packed := out[header:]
	for frame := 1; frame < frames; frame++ {
		for ch := 0; ch < channels; ch++ {
			nibble := encodeNibble(int(samples[frame*channels+ch]), &states[ch])
			if nibbleAt%2 == 0 {
				packed[nibbleAt/2] = nibble
			} else {
				packed[nibbleAt/2] |= nibble << 4
			}
			nibbleAt++
		}
	}
	if carry != nil {
		carry.index = make([]int, channels)
		for ch := 0; ch < channels; ch++ {
			carry.index[ch] = states[ch].index
		}
	}
	return out
}

// DecodeADPCM restores interleaved PCM16 from a self-contained IMA ADPCM packet.
func DecodeADPCM(payload []byte) (sampleRate, channels int, samples []int16, ok bool) {
	if len(payload) < 8 {
		return 0, 0, nil, false
	}
	sampleRate = int(payload[0])<<24 | int(payload[1])<<16 | int(payload[2])<<8 | int(payload[3])
	channels = int(payload[4])
	if sampleRate < 8000 || sampleRate > 96000 || (channels != 1 && channels != 2) {
		return 0, 0, nil, false
	}
	header := 5 + channels*3
	if len(payload) < header {
		return 0, 0, nil, false
	}
	states := make([]adpcmState, channels)
	for ch := 0; ch < channels; ch++ {
		state, valid := readState(payload, 5+ch*3)
		if !valid {
			return 0, 0, nil, false
		}
		states[ch] = state
	}
	packed := payload[header:]
	nibbleCount := len(packed) * 2
	remainFrames := 0
	if channels > 0 {
		remainFrames = nibbleCount / channels
	}
	frames := 1 + remainFrames
	// 20 ms packets can leave one unused padding nibble on odd mono counts.
	if twenty := sampleRate / 50; twenty > 1 && twenty <= frames {
		frames = twenty
	}
	samples = make([]int16, frames*channels)
	for ch := 0; ch < channels; ch++ {
		samples[ch] = int16(states[ch].pred)
	}
	nibbleAt := 0
	for frame := 1; frame < frames; frame++ {
		for ch := 0; ch < channels; ch++ {
			if nibbleAt/2 >= len(packed) {
				return sampleRate, channels, samples[:frame*channels], true
			}
			b := packed[nibbleAt/2]
			nibble := b & 0x0f
			if nibbleAt%2 == 1 {
				nibble = b >> 4
			}
			samples[frame*channels+ch] = decodeNibble(nibble, &states[ch])
			nibbleAt++
		}
	}
	return sampleRate, channels, samples, true
}
