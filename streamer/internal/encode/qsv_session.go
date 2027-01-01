package encode

import (
	"sync"
	"time"
)

const (
	// QSVNeedInputTimeout is the per-frame wait after a matched Quick Sync MFT
	// has already missed METransformNeedInput. The first miss uses the same
	// short wait so a 10 FPS background tile is not stalled for 250 ms.
	QSVNeedInputTimeout = 40 * time.Millisecond
	// QSVConfigureNeedInputTimeout is how long configure waits for the first
	// NeedInput after START_OF_STREAM before failing the matched encoder.
	QSVConfigureNeedInputTimeout = 200 * time.Millisecond
	qsvSessionSkipReason         = "QSV skipped for this session after MFT event 601 timeout"
)

var (
	qsvSessionMu   sync.Mutex
	qsvSessionSkip = map[uint64]string{}
)

// RememberQSVTimeout records that matched Quick Sync on this capture adapter
// missed METransformNeedInput. Later frames skip QSV immediately.
func RememberQSVTimeout(luid uint64, reason string) {
	if luid == 0 {
		return
	}
	if reason == "" {
		reason = qsvSessionSkipReason
	}
	qsvSessionMu.Lock()
	qsvSessionSkip[luid] = reason
	qsvSessionMu.Unlock()
}

// QSVSessionSkipped reports a remembered Quick Sync timeout for this adapter.
func QSVSessionSkipped(luid uint64) (string, bool) {
	if luid == 0 {
		return "", false
	}
	qsvSessionMu.Lock()
	reason, ok := qsvSessionSkip[luid]
	qsvSessionMu.Unlock()
	return reason, ok
}

// ResetQSVSession clears the per-adapter Quick Sync skip map.
func ResetQSVSession() {
	qsvSessionMu.Lock()
	qsvSessionSkip = map[uint64]string{}
	qsvSessionMu.Unlock()
}

// ResetQSVSessionForTest clears the per-adapter Quick Sync skip map.
func ResetQSVSessionForTest() {
	ResetQSVSession()
}

// QSVSkipError is the immediate error used after a remembered timeout.
func QSVSkipError() string {
	return qsvSessionSkipReason
}

// NeedInputWaitFor keeps the short MFT wait on the matched Quick Sync attempt.
// NVENC and every other encoder keep the previous 250 ms wait.
func NeedInputWaitFor(qsv bool) time.Duration {
	if qsv {
		return QSVNeedInputTimeout
	}
	return 250 * time.Millisecond
}

// ConfigureNeedInputWaitFor is the START_OF_STREAM wait. Only QSV uses 200 ms.
func ConfigureNeedInputWaitFor(qsv bool) time.Duration {
	if qsv {
		return QSVConfigureNeedInputTimeout
	}
	return 3 * time.Second
}
