package encode

import "time"

const encodeWatchdogAfter = 2 * time.Second

// EncodeWatchdogAfter is how long a dirty monitor may go without an encoded
// frame before the encoder is flushed and resynchronized.
func EncodeWatchdogAfter() time.Duration { return encodeWatchdogAfter }

// AsyncResyncer flushes an async Media Foundation transform so a missed
// METransformNeedInput cannot starve the encoder.
type AsyncResyncer interface {
	Resync()
}

// HardwareRebuilder recreates a wedged hardware encoder after resync fails.
type HardwareRebuilder interface {
	Rebuild()
}

// CPUConvertSetter forces the PR #19 CPU BGRA-to-NV12 path.
type CPUConvertSetter interface {
	SetForceCPUConvert(bool)
}

// ResyncEncoder drains and flushes an async encoder when the implementation supports it.
func ResyncEncoder(enc Encoder) {
	if enc == nil {
		return
	}
	if resync, ok := enc.(AsyncResyncer); ok {
		resync.Resync()
	}
}

// RebuildEncoder recreates a hardware encoder after watchdog resync fails.
func RebuildEncoder(enc Encoder) {
	if enc == nil {
		return
	}
	if rebuild, ok := enc.(HardwareRebuilder); ok {
		rebuild.Rebuild()
	}
}

// SetForceCPUConvert selects CPU NV12 conversion on the single-adapter hot path.
func SetForceCPUConvert(enc Encoder, force bool) {
	if enc == nil {
		return
	}
	if setter, ok := enc.(CPUConvertSetter); ok {
		setter.SetForceCPUConvert(force)
	}
}

// NeedInputStarved reports an async MFT that still owes ProcessInput after a
// missed METransformNeedInput. Dropping the frame without feeding that event
// leaves the transform waiting forever.
func NeedInputStarved(needInputPending, processedInput bool) bool {
	return needInputPending && !processedInput
}
