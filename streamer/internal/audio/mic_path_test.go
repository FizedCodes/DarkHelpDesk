package audio

import "testing"

func TestADPCMPacketBoundaryKeepsStepIndex(t *testing.T) {
	enc := NewADPCMEncoder()
	firstPCM := sineStereo(CanonicalChunkFrames)
	secondPCM := sineStereo(CanonicalChunkFrames)
	for i := range secondPCM {
		secondPCM[i] = int16(float64(secondPCM[i]) * 0.85)
	}
	first := enc.Encode(48000, 2, firstPCM)
	second := enc.Encode(48000, 2, secondPCM)
	if len(first) < 11 || len(second) < 11 {
		t.Fatal("packets too short")
	}
	if second[7] == 0 && second[10] == 0 {
		_, _, decodedFirst, ok := DecodeADPCM(first)
		if !ok || len(decodedFirst) == 0 {
			t.Fatal("first packet decode failed")
		}
		// A carried index of 0 is only valid if the first packet also ended at 0.
		if first[7] != 0 || first[10] != 0 {
			t.Fatalf("second packet reset step index to 0, first ended L=%d R=%d", first[7], first[10])
		}
	}
	if second[7] != firstIndexAfter(firstPCM) && second[7] == 0 {
		t.Fatalf("left step index restarted at packet boundary: %d", second[7])
	}
	_, _, decoded, ok := DecodeADPCM(second)
	if !ok || decoded[0] != secondPCM[0] {
		t.Fatalf("carried packet is no longer self-contained")
	}
	reset := FrameADPCM(48000, 2, secondPCM)
	if reset[7] != 0 || reset[10] != 0 {
		t.Fatalf("one-shot FrameADPCM should still start at index 0")
	}
}

func firstIndexAfter(pcm []int16) byte {
	enc := NewADPCMEncoder()
	packet := enc.Encode(48000, 2, pcm)
	if len(packet) < 8 {
		return 0
	}
	// Header stores the starting index; the encoder keeps the ending index.
	if len(enc.index) == 0 {
		return packet[7]
	}
	return byte(enc.index[0])
}

func TestGateHoldKeepsQuietSpeechOpen(t *testing.T) {
	proc := NewVoiceProcessor()
	speech := make([]int16, CanonicalChunkFrames*CanonicalChannels)
	quiet := make([]int16, len(speech))
	for i := range speech {
		speech[i] = 4000
		quiet[i] = 80
	}
	opened := proc.ApplyGate(speech)
	if peakAbs(opened) < 1000 {
		t.Fatalf("gate did not open for speech, peak=%d", peakAbs(opened))
	}
	var held []int16
	for i := 0; i < 8; i++ {
		held = proc.ApplyGate(quiet)
	}
	if peakAbs(held) < 40 {
		t.Fatalf("gate closed during the 200 ms hold, peak=%d", peakAbs(held))
	}
	var closed []int16
	for i := 0; i < 16; i++ {
		closed = proc.ApplyGate(quiet)
	}
	if peakAbs(closed) >= peakAbs(held) {
		t.Fatalf("gate did not close after the hold, held=%d closed=%d", peakAbs(held), peakAbs(closed))
	}
}

func TestCatchUpEmitsEveryCompleteChunk(t *testing.T) {
	chunk := CanonicalChunkFrames * CanonicalChannels
	if got := CompleteCaptureChunks(chunk*3+10, chunk, CatchUpMaxChunks); got != 3 {
		t.Fatalf("late tick should emit 3 complete chunks, got %d", got)
	}
	if got := CompleteCaptureChunks(chunk-2, chunk, CatchUpMaxChunks); got != 0 {
		t.Fatalf("partial chunk must wait, got %d", got)
	}
	if got := CompleteCaptureChunks(chunk*9, chunk, CatchUpMaxChunks); got != CatchUpMaxChunks {
		t.Fatalf("catch-up should cap at %d, got %d", CatchUpMaxChunks, got)
	}
	fifo := NewMicFIFO()
	prime := make([]int16, MicPrimeFrames*CanonicalChannels)
	for i := range prime {
		prime[i] = 1200
	}
	fifo.Push(prime)
	fifo.Push(prime)
	if fifo.Len() < chunk*3 {
		t.Fatalf("mic fifo too short: %d", fifo.Len())
	}
	emitted := 0
	for CompleteCaptureChunks(fifo.Len(), chunk, CatchUpMaxChunks) > 0 && emitted < CatchUpMaxChunks {
		_ = fifo.TakeChunk()
		emitted++
	}
	if emitted < 3 {
		t.Fatalf("primed mic fifo emitted %d chunks, want catch-up", emitted)
	}
}

func TestMicSwitchIgnoresStaleSnapshot(t *testing.T) {
	sw := NewMicSwitch()
	_, _, gen0 := sw.Snapshot()
	gen1 := sw.Apply("fifine", true)
	if sw.AcceptSnapshot(gen0) {
		t.Fatal("stale mixer snapshot was accepted after a mic switch")
	}
	if !sw.AcceptSnapshot(gen1) {
		t.Fatal("current mic generation was rejected")
	}
	device, capture, gen2 := sw.Snapshot()
	if device != "fifine" || !capture || gen2 != gen1 {
		t.Fatalf("switch snapshot device=%s capture=%v gen=%d", device, capture, gen2)
	}
	sw.Apply("sonar", true)
	if sw.AcceptSnapshot(gen1) {
		t.Fatal("fifine snapshot reverted a later Sonar selection")
	}
}

func TestMicEffectsBypassSkipsGate(t *testing.T) {
	if !MicEffectsBypass(false, false) {
		t.Fatal("effects off should bypass HPF and gate")
	}
	iso := NewVoiceIsolator()
	proc := NewVoiceProcessor()
	quiet := make([]int16, CanonicalChunkFrames*CanonicalChannels)
	for i := range quiet {
		quiet[i] = 90
	}
	out, _ := ProcessMicDSP(iso, nil, proc, quiet, 100, false, false, false, IsolationStandard)
	if peakAbs(out) < 80 {
		t.Fatalf("bypass gated a quiet mic, peak=%d", peakAbs(out))
	}
}
