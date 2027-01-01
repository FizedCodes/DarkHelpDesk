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
	if strings.Contains(pump, "readSplitChunks") {
		t.Fatal("split mic path must be removed")
	}
	if strings.Count(pump, "readAudioChunks") != 1 {
		t.Fatal("each tick must read the mixed capture once")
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
