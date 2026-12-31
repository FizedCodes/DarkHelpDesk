package gpusync

import (
	"sync"
	"testing"
)

func TestAdapterLockSerializesSameLUID(t *testing.T) {
	var wg sync.WaitGroup
	held := 0
	maxHeld := 0
	var mu sync.Mutex
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := 0; n < 50; n++ {
				Lock(0x11790)
				mu.Lock()
				held++
				if held > maxHeld {
					maxHeld = held
				}
				mu.Unlock()
				mu.Lock()
				held--
				mu.Unlock()
				Unlock(0x11790)
			}
		}()
	}
	wg.Wait()
	if maxHeld != 1 {
		t.Fatalf("same adapter lock allowed %d holders", maxHeld)
	}
}
