package session

import (
	"sync"
	"time"
)

const monitorBudgetFloor = 0.35

// FairnessController gives each monitor a bandwidth budget so one JPEG or
// software flood cannot starve another display. It engages only while the
// shared video socket is congested.
type FairnessController struct {
	mu      sync.Mutex
	budgets map[int]*monitorBudget
	window  time.Duration
	limit   uint64
}

type monitorBudget struct {
	Share    float64
	Bytes    uint64
	WindowAt time.Time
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
		budgets: map[int]*monitorBudget{},
		window:  window,
		limit:   limitBytesPerWindow,
	}
}

func (f *FairnessController) budget(index int) *monitorBudget {
	if f.budgets == nil {
		f.budgets = map[int]*monitorBudget{}
	}
	item := f.budgets[index]
	if item == nil {
		item = &monitorBudget{Share: 1}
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

func (f *FairnessController) resetWindow(item *monitorBudget, now time.Time) {
	if item.WindowAt.IsZero() || now.Sub(item.WindowAt) >= f.window {
		item.Bytes = 0
		item.WindowAt = now
	}
}

// Allow reports whether this monitor may send another frame of size bytes.
// When congested is false, every monitor is allowed.
func (f *FairnessController) Allow(index int, bytes int, now time.Time, congested bool) bool {
	if f == nil || !congested {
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
		return false
	}
	return true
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
