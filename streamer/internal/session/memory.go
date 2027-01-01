package session

import (
	"time"

	"darkhelpdesk/streamer/internal/diag"
)

const memoryLogInterval = 60 * time.Second
const memoryLeakStep = 8 << 20
const memoryLeakSamples = 5

// StartMemoryLog writes the working set every 60 seconds and warns if it grows steadily.
func StartMemoryLog(done <-chan struct{}) {
	go func() {
		ticker := time.NewTicker(memoryLogInterval)
		defer ticker.Stop()
		var samples []uint64
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				ws := processWorkingSet()
				diag.Printf("streamer working set %d MB", ws>>20)
				samples = append(samples, ws)
				if len(samples) > memoryLeakSamples {
					samples = samples[len(samples)-memoryLeakSamples:]
				}
				if memoryGrowing(samples) {
					diag.Errorf("streamer memory leak warning: working set grew across the last %d samples, now %d MB", len(samples), ws>>20)
				}
			}
		}
	}()
}

func memoryGrowing(samples []uint64) bool {
	if len(samples) < memoryLeakSamples {
		return false
	}
	for i := 1; i < len(samples); i++ {
		if samples[i] <= samples[i-1] {
			return false
		}
	}
	return samples[len(samples)-1] > samples[0]+memoryLeakStep
}

func (s *Server) beginTileFrame(index int, background bool) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inFlight == nil {
		s.inFlight = map[int]int{}
	}
	if s.inFlight[index] >= InFlightCap(background) {
		return false
	}
	s.inFlight[index]++
	return true
}

func (s *Server) endTileFrame(index int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inFlight[index] > 0 {
		s.inFlight[index]--
	}
}

// InFlightCap is 1 for the 10 FPS background tile and 2 for the active tile.
func InFlightCap(background bool) int {
	if background {
		return 1
	}
	return 2
}
