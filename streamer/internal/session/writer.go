package session

import (
	"encoding/json"
	"net"
	"sync"

	"darkhelpdesk/streamer/internal/protocol"
)

type outboundPacket struct {
	kind    byte
	payload []byte
}

type packetWriter struct {
	conn  net.Conn
	audio chan outboundPacket
	json  chan outboundPacket
	video chan outboundPacket
	mu    sync.Mutex
}

func newPacketWriter(conn net.Conn) *packetWriter {
	return &packetWriter{
		conn:  conn,
		audio: make(chan outboundPacket, 8),
		json:  make(chan outboundPacket, 8),
		video: make(chan outboundPacket, 1),
	}
}

func (w *packetWriter) sendAudio(payload []byte) {
	pkt := outboundPacket{kind: protocol.TypeAudio, payload: payload}
	select {
	case w.audio <- pkt:
	default:
		select {
		case <-w.audio:
		default:
		}
		select {
		case w.audio <- pkt:
		default:
		}
	}
}

func (w *packetWriter) sendVideo(kind byte, payload []byte) {
	pkt := outboundPacket{kind: kind, payload: payload}
	select {
	case <-w.video:
	default:
	}
	select {
	case w.video <- pkt:
	default:
	}
}

func (w *packetWriter) sendJSON(msg protocol.Message) {
	payload, err := json.Marshal(msg)
	if err != nil {
		return
	}
	pkt := outboundPacket{kind: protocol.TypeJSON, payload: payload}
	select {
	case w.json <- pkt:
	default:
		select {
		case w.json <- pkt:
		default:
		}
	}
}

func (w *packetWriter) run(done <-chan struct{}) {
	for {
		select {
		case <-done:
			return
		case pkt := <-w.audio:
			w.write(pkt)
			continue
		default:
		}
		select {
		case <-done:
			return
		case pkt := <-w.audio:
			w.write(pkt)
		case pkt := <-w.json:
			w.write(pkt)
		case pkt := <-w.video:
			w.write(pkt)
		}
	}
}

func (w *packetWriter) write(pkt outboundPacket) {
	w.mu.Lock()
	defer w.mu.Unlock()
	_ = protocol.WritePacket(w.conn, pkt.kind, pkt.payload)
}
