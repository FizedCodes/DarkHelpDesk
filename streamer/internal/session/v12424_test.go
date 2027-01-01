package session

import (
	"os"
	"strings"
	"testing"
)

func TestDefaultAudioPathIsMixedAndReadersAreExclusive(t *testing.T) {
	src, err := os.ReadFile("session.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	start := strings.Index(text, "func (s *Server) pumpAudio")
	end := strings.Index(text, "func prepareMicPCM")
	if start < 0 || end < 0 || end <= start {
		t.Fatal("pumpAudio not found")
	}
	pump := text[start:end]
	if !strings.Contains(pump, "if snap.SeparateMic {") {
		t.Fatal("split path must stay behind the opt-in flag")
	}
	splitAt := strings.Index(pump, "readSplitChunks")
	mixedAt := strings.Index(pump, "readAudioChunks")
	if splitAt < 0 || mixedAt < 0 || mixedAt < splitAt {
		t.Fatal("mixed reader must be the default branch")
	}
	if strings.Count(pump, "readAudioChunks") != 1 || strings.Count(pump, "readSplitChunks") != 1 {
		t.Fatal("each tick must call only one capture reader")
	}
}

func TestMicQueueIsSeparateFromDesktopQueue(t *testing.T) {
	src, err := os.ReadFile("writer.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	if !strings.Contains(text, "mic:         make(chan outboundPacket, audioQueuePackets())") {
		t.Fatal("mic packets need their own queue")
	}
	if strings.Contains(text, "func (w *packetWriter) sendMicADPCM(payload []byte) {\n\tw.sendAudioKind") {
		t.Fatal("mic packets must not share the desktop audio queue")
	}
}
