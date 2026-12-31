package gpusync

import "sync"

var (
	mu    sync.Mutex
	locks = map[uint64]*sync.Mutex{}
)

func adapterLock(luid uint64) *sync.Mutex {
	mu.Lock()
	defer mu.Unlock()
	item := locks[luid]
	if item == nil {
		item = &sync.Mutex{}
		locks[luid] = item
	}
	return item
}

// Lock serializes immediate-context GPU work for one adapter LUID.
func Lock(luid uint64) {
	adapterLock(luid).Lock()
}

// Unlock releases the per-adapter GPU lock.
func Unlock(luid uint64) {
	adapterLock(luid).Unlock()
}
