package encode

import (
	"time"

	"darkhelpdesk/streamer/internal/diag"
)

const probeFrames = 3
const probeFrameBudget = 400 * time.Millisecond

// ProbeEncoders runs a short encode on each hardware adapter at streamer start.
// A stalled encoder is remembered so the next session skips it.
func ProbeEncoders() {
	probeEncoders()
}

func probeOne(enc Encoder, label string) bool {
	if enc == nil {
		return false
	}
	width, height := 64, 64
	bgra := make([]byte, width*height*4)
	deadline := time.Now().Add(probeFrameBudget)
	ok := 0
	for i := 0; i < probeFrames; i++ {
		if time.Now().After(deadline) {
			diag.Printf("encoder probe %s stalled before frame %d", label, i+1)
			return false
		}
		out, err := enc.Encode(width, height, bgra, 6)
		if err != nil {
			diag.Printf("encoder probe %s failed: %v", label, err)
			return false
		}
		if out.Buffering {
			continue
		}
		if len(out.Bytes) > 0 {
			ok++
		}
	}
	return ok > 0
}

func rememberProbeFailure(enc Encoder) {
	id := encoderIdentity(enc)
	if id.LUID == 0 {
		return
	}
	RememberBlacklist(id.LUID, id)
	if id.Vendor == 0x8086 || EncoderVendor(id.Name) == encoderVendorQSV {
		RememberQSVTimeout(id.LUID, "startup probe stalled")
	}
	diag.Printf("encoder probe marked unusable luid=%#x driver=%s name=%s", id.LUID, id.Driver, id.Name)
}
