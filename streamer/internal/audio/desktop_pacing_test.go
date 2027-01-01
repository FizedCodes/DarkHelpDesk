package audio

import "testing"

func TestDesktopPacingSixtySecondsProducesThreeThousandPackets(t *testing.T) {
	const seconds = 60
	var fifo SampleFIFO
	packets := 0
	tick := 0
	for ms := 0; ms < seconds*1000; ms++ {
		fifo.Push(make([]int16, 48*CanonicalChannels))
		scheduled := tick * 20
		if tick%7 == 3 {
			scheduled += 15
		}
		if ms != scheduled {
			continue
		}
		n := DesktopChunkCount(fifo.Len())
		for i := 0; i < n; i++ {
			_ = fifo.TakeFrames(CanonicalChunkFrames)
		}
		packets += n
		tick++
	}
	if packets < 3000-10 || packets > 3000+10 {
		t.Fatalf("60 s of 48 kHz capture produced %d packets, want 3000 +/- 10", packets)
	}
	if fifo.Overflows != 0 {
		t.Fatalf("exact-clock capture overflowed the FIFO %d times", fifo.Overflows)
	}
}

func TestDesktopChunkCountOnlyCatchesUpWholeLateChunks(t *testing.T) {
	chunk := CanonicalChunkFrames * CanonicalChannels
	if got := DesktopChunkCount(0); got != 1 {
		t.Fatalf("silent tick emits %d chunks, want 1", got)
	}
	if got := DesktopChunkCount(chunk + chunk/2); got != 1 {
		t.Fatalf("on-time tick emits %d chunks, want 1", got)
	}
	if got := DesktopChunkCount(3 * chunk); got != 3 {
		t.Fatalf("late tick emits %d chunks, want 3", got)
	}
	if got := DesktopChunkCount(100 * chunk); got != CatchUpMaxChunks {
		t.Fatalf("catch-up capped at %d, got %d", CatchUpMaxChunks, got)
	}
}
