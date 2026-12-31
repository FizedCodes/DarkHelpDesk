package encode

import (
	"sync"
	"time"

	"darkhelpdesk/streamer/internal/diag"
)

const mftTimeoutLogEvery = 5 * time.Second

var mftTimeoutLog struct {
	mu    sync.Mutex
	count int
	last  time.Time
}

// NoteMFTNeedInputTimeout records an event 601 wait timeout and logs at most
// once every 5 seconds, including the accumulated count.
func NoteMFTNeedInputTimeout() int {
	mftTimeoutLog.mu.Lock()
	defer mftTimeoutLog.mu.Unlock()
	mftTimeoutLog.count++
	now := time.Now()
	if mftTimeoutLog.last.IsZero() || now.Sub(mftTimeoutLog.last) >= mftTimeoutLogEvery {
		diag.Printf("MFT event 601 timeout count=%d; dropping frame", mftTimeoutLog.count)
		mftTimeoutLog.last = now
	}
	return mftTimeoutLog.count
}

// MFTNeedInputTimeoutCount is the number of event 601 timeouts seen so far.
func MFTNeedInputTimeoutCount() int {
	mftTimeoutLog.mu.Lock()
	defer mftTimeoutLog.mu.Unlock()
	return mftTimeoutLog.count
}

// ResetMFTNeedInputTimeoutLog clears the timeout counter for tests.
func ResetMFTNeedInputTimeoutLog() {
	mftTimeoutLog.mu.Lock()
	defer mftTimeoutLog.mu.Unlock()
	mftTimeoutLog.count = 0
	mftTimeoutLog.last = time.Time{}
}
