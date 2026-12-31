package session

import (
	"sync"
	"time"
)

const (
	monitorBudgetFloor = 0.35
)

// MonitorBudget is one display's share of the shared video socket.
type MonitorBudget struct {
	Share     float64
	Bytes     uint64
	WindowAt  time.Time
	Hogging   bool
	SkipUntil time.Time
}

// FairnessController gives each monitor a bandwidth budget so one JPEG flood
// cannot starve another display.
type FairnessController struct {
	mu      sync.Mutex
	budgets map[int]*MonitorBudget
	window  time.Duration
	limit   uint64
}

// NewFairnessController splits limitBytesPerWindow across active monitors.
func NewFairnessController(limitBytesPerWindow uint64, window time.Duration) *FairnessController {
	if window <= 0 {
		window = time.Second
	}
	if limitBytesPerWindow == 0 {
		limitBytesPerWindow = 1_500_000
	}
	return &FairnessController{
		budgets: map[int]*MonitorBudget{},
		window:  window,
		limit:   limitBytesPerWindow,
	}
}

func (f *FairnessController) budget(index int) *MonitorBudget {
	if f.budgets == nil {
		f.budgets = map[int]*MonitorBudget{}
	}
	item := f.budgets[index]
	if item == nil {
		item = &MonitorBudget{Share: 1}
		f.budgets[index] = item
	}
	return item
}

// SetShares updates per-monitor fractions that should sum to ~1.
func (f *FairnessController) SetShares(shares map[int]float64) {
	if f == nil {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for index, share := range shares {
		if share < monitorBudgetFloor && share > 0 {
			share = monitorBudgetFloor
		}
		f.budget(index).Share = share
	}
}

func (f *FairnessController) resetWindow(item *MonitorBudget, now time.Time) {
	if item.WindowAt.IsZero() || now.Sub(item.WindowAt) >= f.window {
		item.Bytes = 0
		item.WindowAt = now
		item.Hogging = false
	}
}

// Allow reports whether this monitor may send another frame of size bytes.
func (f *FairnessController) Allow(index int, bytes int, now time.Time) bool {
	if f == nil {
		return true
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	item := f.budget(index)
	f.resetWindow(item, now)
	share := item.Share
	if share <= 0 {
		share = 1
	}
	capBytes := uint64(float64(f.limit) * share)
	if capBytes < 32*1024 {
		capBytes = 32 * 1024
	}
	if item.Bytes+uint64(bytes) > capBytes && item.Bytes > 0 {
		item.Hogging = true
		return false
	}
	return true
}

// WouldExceed reports whether adding bytes would pass the monitor budget.
func (f *FairnessController) WouldExceed(index int, bytes int, now time.Time) bool {
	return f != nil && !f.Allow(index, bytes, now)
}

// NoteSent records bytes against a monitor budget.
func (f *FairnessController) NoteSent(index int, bytes int, now time.Time) {
	if f == nil {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	item := f.budget(index)
	f.resetWindow(item, now)
	item.Bytes += uint64(bytes)
}

// Hogging reports whether a monitor exceeded its budget in the current window.
func (f *FairnessController) Hogging(index int) bool {
	if f == nil {
		return false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.budget(index).Hogging
}

// EqualShares splits the link evenly across the given monitor indexes.
func EqualShares(indexes []int) map[int]float64 {
	out := map[int]float64{}
	if len(indexes) == 0 {
		return out
	}
	each := 1 / float64(len(indexes))
	for _, index := range indexes {
		out[index] = each
	}
	return out
}
