package encode

import "strings"

const gpuConvertRejectLimit = 3

// GPUConvertShouldDowngrade reports whether a GPU-convert encode error is a real
// sample reject. A single MFT event 601 timeout is treated as contention and
// must not permanently disable GPU convert.
func GPUConvertShouldDowngrade(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "timed out waiting for mft event 601") {
		return false
	}
	return true
}

// NoteGPUConvertFailure records a GPU-convert failure. Event 601 timeouts stay
// on the GPU rung until the reject limit is reached.
func (l *EncoderLadder) NoteGPUConvertFailure(err error) {
	if l == nil {
		return
	}
	if !GPUConvertShouldDowngrade(err) {
		l.GPUTimeouts++
		if l.GPUTimeouts < gpuConvertRejectLimit {
			return
		}
	}
	l.NoteGPUReject()
}

// NoteGPUConvertSuccess clears transient GPU-convert timeout counts.
func (l *EncoderLadder) NoteGPUConvertSuccess() {
	if l == nil {
		return
	}
	l.GPUTimeouts = 0
}
