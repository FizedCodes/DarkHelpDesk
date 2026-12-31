package audio

import "testing"

func TestAudioSendGateSuppressesMutedAndSilentFrames(t *testing.T) {
	gate := AudioSendGate{}
	loud := []int16{0, 400, -400, 12}
	send, keepalive := gate.ShouldSend(loud, true, false)
	if !send || !keepalive {
		t.Fatalf("first muted frame should send a silence keepalive, send=%v keepalive=%v", send, keepalive)
	}
	send, keepalive = gate.ShouldSend(loud, true, false)
	if send || keepalive {
		t.Fatalf("subsequent muted frames must be suppressed, send=%v keepalive=%v", send, keepalive)
	}
	send, keepalive = gate.ShouldSend(loud, false, false)
	if !send || keepalive {
		t.Fatalf("audible desktop audio must resume, send=%v keepalive=%v", send, keepalive)
	}

	quiet := []int16{0, 8, -4, 2}
	gate = AudioSendGate{}
	send, keepalive = gate.ShouldSend(quiet, false, false)
	if !send || !keepalive {
		t.Fatalf("first silent frame should send a keepalive tail, send=%v keepalive=%v", send, keepalive)
	}
	send, keepalive = gate.ShouldSend(quiet, false, true)
	if !send || keepalive {
		t.Fatalf("mic capture must keep sending quiet frames, send=%v keepalive=%v", send, keepalive)
	}
}

func TestPCMSilentNoiseFloor(t *testing.T) {
	if !PCMSilent([]int16{0, 10, -10}, SilenceFloor) {
		t.Fatal("samples under the noise floor should count as silence")
	}
	if PCMSilent([]int16{0, 40}, SilenceFloor) {
		t.Fatal("audible samples must not count as silence")
	}
}
