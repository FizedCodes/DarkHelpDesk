package session

import (
	"encoding/json"
	"net"
	"sync"
	"time"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/protocol"
)

const viewerWriteTimeout = 8 * time.Second

type outboundPacket struct {
	kind    byte
	payload []byte
}

type packetWriter struct {
	conn        net.Conn
	audio       chan outboundPacket
	json        chan outboundPacket
	video       chan outboundPacket
	mu          sync.Mutex
	onVideoDrop func()
	connID      uint64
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
	w.sendAudioKind(protocol.TypeAudio, payload)
}

func (w *packetWriter) sendAudioADPCM(payload []byte) {
	w.sendAudioKind(protocol.TypeAudioADPCM, payload)
}

func (w *packetWriter) sendAudioKind(kind byte, payload []byte) {
	pkt := outboundPacket{kind: kind, payload: payload}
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
	dropped := false
	select {
	case <-w.video:
		dropped = true
	default:
	}
	select {
	case w.video <- pkt:
	default:
		dropped = true
	}
	if dropped && w.onVideoDrop != nil {
		w.onVideoDrop()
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
			if !w.write(pkt) {
				return
			}
			continue
		default:
		}
		select {
		case <-done:
			return
		case pkt := <-w.audio:
			if !w.write(pkt) {
				return
			}
		case pkt := <-w.json:
			if !w.write(pkt) {
				return
			}
		case pkt := <-w.video:
			if !w.write(pkt) {
				return
			}
		}
	}
}

func (w *packetWriter) writeJSONNow(msg protocol.Message) {
	payload, err := json.Marshal(msg)
	if err != nil {
		return
	}
	_ = w.write(outboundPacket{kind: protocol.TypeJSON, payload: payload})
}

func (w *packetWriter) write(pkt outboundPacket) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	_ = w.conn.SetWriteDeadline(time.Now().Add(viewerWriteTimeout))
	if err := protocol.WritePacket(w.conn, pkt.kind, pkt.payload); err != nil {
		diag.Errorf("write error conn=%d kind=%d: %v", w.connID, pkt.kind, err)
		_ = w.conn.Close()
		return false
	}
	return true
}
