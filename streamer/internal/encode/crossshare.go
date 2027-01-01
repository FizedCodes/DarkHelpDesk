package encode

import (
	"fmt"
	"sync"

	"darkhelpdesk/streamer/internal/diag"
)

func diagPrintf(format string, args ...any) {
	diag.Printf(format, args...)
}

// ConvertGPUShared is the convert label prefix for a GPU-to-GPU cross-adapter copy.
const ConvertGPUShared = "GPU shared"

// ShareInput is the selection state for cross-adapter GPU sharing.
type ShareInput struct {
	FlagOn      bool
	CaptureLUID uint64
	EncoderLUID uint64
	Blacklisted bool
	ProbeFailed bool
}

// SelectCrossAdapterShare reports whether this monitor should copy the captured
// texture onto the encoder adapter. Same-LUID machines stay on the existing path.
func SelectCrossAdapterShare(in ShareInput) bool {
	if !in.FlagOn || in.Blacklisted || in.ProbeFailed {
		return false
	}
	if in.CaptureLUID == 0 || in.EncoderLUID == 0 {
		return false
	}
	return in.CaptureLUID != in.EncoderLUID
}

// AdapterVendorName is the short vendor token used in the shared-path tile label.
func AdapterVendorName(vendorID uint32) string {
	switch vendorID {
	case 0x10DE:
		return "NVIDIA"
	case 0x1002:
		return "AMD"
	case 0x8086:
		return "Intel"
	default:
		return "GPU"
	}
}

// ShareConvertLabel is the viewer convert suffix, e.g. "GPU shared (Intel→NVIDIA)".
func ShareConvertLabel(captureVendor, encoderVendor uint32) string {
	return fmt.Sprintf("%s (%s→%s)", ConvertGPUShared, AdapterVendorName(captureVendor), AdapterVendorName(encoderVendor))
}

// SharePair identifies one capture adapter and one encoder adapter.
type SharePair struct {
	CaptureLUID   uint64
	EncoderLUID   uint64
	CaptureDriver string
	EncoderDriver string
	CaptureVendor uint32
	EncoderVendor uint32
}

type shareProbeResult struct {
	ok     bool
	method string
	reason string
}

var (
	shareProbeMu sync.Mutex
	shareProbes  = map[string]shareProbeResult{}
)

func sharePairKey(pair SharePair) string {
	return fmt.Sprintf("%x:%x:%s:%s", pair.CaptureLUID, pair.EncoderLUID, pair.CaptureDriver, pair.EncoderDriver)
}

// ResetShareProbesForTest clears the per-session adapter-pair probe cache.
func ResetShareProbesForTest() {
	shareProbeMu.Lock()
	shareProbes = map[string]shareProbeResult{}
	shareProbeMu.Unlock()
}

func cachedShareProbe(pair SharePair) (shareProbeResult, bool) {
	shareProbeMu.Lock()
	defer shareProbeMu.Unlock()
	got, ok := shareProbes[sharePairKey(pair)]
	return got, ok
}

func storeShareProbe(pair SharePair, result shareProbeResult) {
	shareProbeMu.Lock()
	shareProbes[sharePairKey(pair)] = result
	shareProbeMu.Unlock()
}

// ShareBackend is the fakeable GPU share implementation used by tests and Windows.
type ShareBackend interface {
	Probe(pair SharePair) (method string, err error)
}

type fakeShareBackend struct {
	fail   error
	method string
	probes int
}

func (f *fakeShareBackend) Probe(pair SharePair) (string, error) {
	f.probes++
	if f.fail != nil {
		return "", f.fail
	}
	if f.method == "" {
		return "d3d11", nil
	}
	_ = pair
	return f.method, nil
}

// ProbeCrossAdapterShare runs the GPU share probe once per adapter pair.
// A failure persists the pair so the next session skips straight to readback.
func ProbeCrossAdapterShare(pair SharePair, backend ShareBackend) (method string, err error) {
	if pair.CaptureLUID == 0 || pair.EncoderLUID == 0 || pair.CaptureLUID == pair.EncoderLUID {
		return "", fmt.Errorf("share probe needs two adapter LUIDs")
	}
	if SharePairBlacklisted(pair) {
		diagPrintf("cross-adapter share probe skipped pair blacklisted capture=%#x encoder=%#x", pair.CaptureLUID, pair.EncoderLUID)
		return "", fmt.Errorf("cross-adapter share pair blacklisted")
	}
	if cached, ok := cachedShareProbe(pair); ok {
		if cached.ok {
			diagPrintf("cross-adapter share probe cache hit method=%s capture=%#x encoder=%#x", cached.method, pair.CaptureLUID, pair.EncoderLUID)
			return cached.method, nil
		}
		diagPrintf("cross-adapter share probe cache fail capture=%#x encoder=%#x: %s", pair.CaptureLUID, pair.EncoderLUID, cached.reason)
		return "", fmt.Errorf("%s", cached.reason)
	}
	if backend == nil {
		backend = platformShareBackend()
	}
	diagPrintf("cross-adapter share probe start capture=%#x encoder=%#x", pair.CaptureLUID, pair.EncoderLUID)
	method, err = backend.Probe(pair)
	if err != nil {
		reason := err.Error()
		storeShareProbe(pair, shareProbeResult{reason: reason})
		RememberSharePair(pair)
		diagPrintf("cross-adapter share probe failed capture=%#x encoder=%#x: %s", pair.CaptureLUID, pair.EncoderLUID, reason)
		return "", err
	}
	storeShareProbe(pair, shareProbeResult{ok: true, method: method})
	diagPrintf("cross-adapter share probe ok method=%s capture=%#x encoder=%#x", method, pair.CaptureLUID, pair.EncoderLUID)
	return method, nil
}
