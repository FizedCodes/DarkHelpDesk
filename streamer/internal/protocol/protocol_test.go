package protocol

import (
	"bytes"
	"testing"
)

func TestPacketRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	if err := WriteJSON(&buf, Message{Type: "hello", Codec: "h264"}); err != nil {
		t.Fatal(err)
	}
	kind, payload, err := ReadPacket(&buf)
	if err != nil {
		t.Fatal(err)
	}
	if kind != TypeJSON {
		t.Fatalf("kind=%d", kind)
	}
	msg, err := DecodeJSON(payload)
	if err != nil {
		t.Fatal(err)
	}
	if msg.Type != "hello" || msg.Codec != "h264" {
		t.Fatalf("unexpected message: %+v", msg)
	}
}

func TestMixerErrorRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	if err := WriteJSON(&buf, Message{Type: "mixer-error", Error: "output busy"}); err != nil {
		t.Fatal(err)
	}
	_, payload, err := ReadPacket(&buf)
	if err != nil {
		t.Fatal(err)
	}
	msg, err := DecodeJSON(payload)
	if err != nil {
		t.Fatal(err)
	}
	if msg.Type != "mixer-error" || msg.Error != "output busy" {
		t.Fatalf("unexpected mixer error: %+v", msg)
	}
}

func TestMicCaptureDefaultsOff(t *testing.T) {
	if DefaultMicEnabled() {
		t.Fatal("mic capture must default off")
	}
	msg := Message{Type: "mixer"}
	if msg.CaptureMic {
		t.Fatal("zero-value mixer message must leave mic capture off")
	}
}

func TestRejectsBadMagic(t *testing.T) {
	_, _, err := ReadPacket(bytes.NewReader([]byte("XXXX\x01\x00\x00\x00\x00")))
	if err == nil {
		t.Fatal("expected bad magic error")
	}
}

type countingWriter struct {
	writes int
	buf    bytes.Buffer
}

func (c *countingWriter) Write(p []byte) (int, error) {
	c.writes++
	return c.buf.Write(p)
}

func TestWritePacketUsesSingleWrite(t *testing.T) {
	writer := &countingWriter{}
	if err := WritePacket(writer, TypeAudio, []byte("pcm-frame")); err != nil {
		t.Fatal(err)
	}
	if writer.writes != 1 {
		t.Fatalf("expected one contiguous write, got %d", writer.writes)
	}
	kind, payload, err := ReadPacket(&writer.buf)
	if err != nil {
		t.Fatal(err)
	}
	if kind != TypeAudio || string(payload) != "pcm-frame" {
		t.Fatalf("kind=%d payload=%q", kind, payload)
	}
}

func TestLowDataFalseRoundTrip(t *testing.T) {
	off := false
	var buf bytes.Buffer
	if err := WriteJSON(&buf, Message{Type: "config", LowData: &off}); err != nil {
		t.Fatal(err)
	}
	_, payload, err := ReadPacket(&buf)
	if err != nil {
		t.Fatal(err)
	}
	msg, err := DecodeJSON(payload)
	if err != nil {
		t.Fatal(err)
	}
	if msg.LowData == nil || *msg.LowData {
		t.Fatalf("expected lowData=false pointer, got %#v", msg.LowData)
	}
}

func TestClipboardMessageRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	if err := WriteJSON(&buf, Message{Type: "clipboard", Text: "paste-from-mac"}); err != nil {
		t.Fatal(err)
	}
	_, payload, err := ReadPacket(&buf)
	if err != nil {
		t.Fatal(err)
	}
	msg, err := DecodeJSON(payload)
	if err != nil {
		t.Fatal(err)
	}
	if msg.Type != "clipboard" || msg.Text != "paste-from-mac" {
		t.Fatalf("unexpected clipboard message: %+v", msg)
	}
}

func TestAudioADPCMPacketKind(t *testing.T) {
	var buf bytes.Buffer
	if err := WritePacket(&buf, TypeAudioADPCM, []byte("adpcm-frame")); err != nil {
		t.Fatal(err)
	}
	kind, payload, err := ReadPacket(&buf)
	if err != nil {
		t.Fatal(err)
	}
	if kind != TypeAudioADPCM || string(payload) != "adpcm-frame" {
		t.Fatalf("kind=%d payload=%q", kind, payload)
	}
	if TypeAudio != 3 || TypeAudioADPCM != 6 {
		t.Fatalf("PCM kind=%d ADPCM kind=%d", TypeAudio, TypeAudioADPCM)
	}
}
