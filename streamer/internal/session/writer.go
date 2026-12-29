package session

import (
	"encoding/json"
	"net"
	"sync"
	"time"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/protocol"
)

const (
	viewerWriteTimeout = 8 * time.Second
	maxMonitorSlots    = 8
)

type outboundPacket struct {
	kind     byte
	payload  []byte
	queuedAt time.Time
	monitor  int
}

type packetWriter struct {
	conn              net.Conn
	audio             chan outboundPacket
	json              chan outboundPacket
	video             [maxMonitorSlots]chan outboundPacket
	videoNotify       chan struct{}
	mu                sync.Mutex
	stateMu           sync.Mutex
	onVideoDrop       func(monitor int)
	connID            uint64
	congest           *congestionController
	awaitingKeyframe  [maxMonitorSlots]bool
	writingVideo      bool
}

func newPacketWriter(conn net.Conn) *packetWriter {
	w := &packetWriter{
		conn:        conn,
		audio:       make(chan outboundPacket, 8),
		json:        make(chan outboundPacket, 8),
		videoNotify: make(chan struct{}, 1),
		congest:     newCongestionController(),
	}
	for i := 0; i < maxMonitorSlots; i++ {
		w.video[i] = make(chan outboundPacket, 1)
	}
	return w
}

func (w *packetWriter) BitrateScale() float64 {
	if w == nil || w.congest == nil {
		return 1
	}
	return w.congest.bitrateScale()
}

// IsCongested is the pre-encode backpressure signal. Capture/encode should skip
// the next frame while this is true so the H.264 reference chain stays intact.
func (w *packetWriter) IsCongested() bool {
	if w == nil {
		return false
	}
	if w.audioQueued() || w.videoPending() {
		return true
	}
	w.stateMu.Lock()
	writing := w.writingVideo
	w.stateMu.Unlock()
	if writing {
		return true
	}
	if w.congest == nil {
		return false
	}
	_, congested, _, write, wait := w.congest.snapshot()
	return congested || write >= congestedVideoWrite || wait >= audioQueueWaitLimit
}

func (w *packetWriter) sendAudio(payload []byte) {
	w.sendAudioKind(protocol.TypeAudio, payload)
}

func (w *packetWriter) sendAudioADPCM(payload []byte) {
	w.sendAudioKind(protocol.TypeAudioADPCM, payload)
}

func (w *packetWriter) sendAudioKind(kind byte, payload []byte) {
	pkt := outboundPacket{kind: kind, payload: payload, queuedAt: time.Now()}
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
	w.sendMonitorVideo(0, kind, payload)
}

func (w *packetWriter) sendMonitorVideo(monitor int, kind byte, payload []byte) {
	if monitor < 0 {
		monitor = 0
	}
	if monitor >= maxMonitorSlots {
		monitor = maxMonitorSlots - 1
	}
	keyframe := videoPacketIsKeyframe(kind, payload)
	w.stateMu.Lock()
	awaiting := w.awaitingKeyframe[monitor]
	w.stateMu.Unlock()
	if awaiting && !keyframe {
		return
	}
	pkt := outboundPacket{kind: kind, payload: payload, queuedAt: time.Now(), monitor: monitor}
	var queued *outboundPacket
	select {
	case pkt := <-w.video[monitor]:
		queued = &pkt
	default:
	}
	if queued != nil {
		w.noteVideoDrop(monitor)
		if videoPacketIsKeyframe(queued.kind, queued.payload) && !keyframe {
			select {
			case w.video[monitor] <- *queued:
				w.notifyVideo()
			default:
			}
			return
		}
		if !keyframe {
			return
		}
	}
	select {
	case w.video[monitor] <- pkt:
		w.notifyVideo()
	default:
		w.noteVideoDrop(monitor)
		if keyframe {
			select {
			case w.video[monitor] <- pkt:
				w.notifyVideo()
			default:
			}
		}
	}
	if keyframe {
		w.stateMu.Lock()
		w.awaitingKeyframe[monitor] = false
		w.stateMu.Unlock()
	}
}

func (w *packetWriter) noteVideoDrop(monitor int) {
	w.stateMu.Lock()
	w.awaitingKeyframe[monitor] = true
	w.stateMu.Unlock()
	if w.congest != nil {
		w.congest.noteDrop()
	}
	if w.onVideoDrop != nil {
		w.onVideoDrop(monitor)
	}
}

func (w *packetWriter) notifyVideo() {
	select {
	case w.videoNotify <- struct{}{}:
	default:
	}
}

func (w *packetWriter) sendJSON(msg protocol.Message) {
	payload, err := json.Marshal(msg)
	if err != nil {
		return
	}
	pkt := outboundPacket{kind: protocol.TypeJSON, payload: payload, queuedAt: time.Now()}
	select {
	case w.json <- pkt:
	default:
		select {
		case w.json <- pkt:
		default:
		}
	}
}

func (w *packetWriter) audioQueued() bool {
	return len(w.audio) > 0
}

func (w *packetWriter) videoPending() bool {
	for i := 0; i < maxMonitorSlots; i++ {
		if len(w.video[i]) > 0 {
			return true
		}
	}
	return false
}

func (w *packetWriter) drainAudio() bool {
	for {
		select {
		case pkt := <-w.audio:
			wait := time.Duration(0)
			if !pkt.queuedAt.IsZero() {
				wait = time.Since(pkt.queuedAt)
			}
			if w.congest != nil {
				w.congest.observeAudioWait(wait)
			}
			if !w.write(pkt) {
				return false
			}
		default:
			return true
		}
	}
}

func (w *packetWriter) takeVideo() (outboundPacket, bool) {
	for i := 0; i < maxMonitorSlots; i++ {
		select {
		case pkt := <-w.video[i]:
			return pkt, true
		default:
		}
	}
	return outboundPacket{}, false
}

func (w *packetWriter) run(done <-chan struct{}) {
	for {
		select {
		case <-done:
			return
		default:
		}
		if !w.drainAudio() {
			return
		}
		if pkt, ok := w.takeVideo(); ok {
			if !w.writeVideo(pkt) {
				return
			}
			continue
		}
		select {
		case <-done:
			return
		case pkt := <-w.audio:
			wait := time.Duration(0)
			if !pkt.queuedAt.IsZero() {
				wait = time.Since(pkt.queuedAt)
			}
			if w.congest != nil {
				w.congest.observeAudioWait(wait)
			}
			if !w.write(pkt) {
				return
			}
		case pkt := <-w.json:
			if w.audioQueued() {
				if !w.drainAudio() {
					return
				}
			}
			if !w.write(pkt) {
				return
			}
		case <-w.videoNotify:
			if pkt, ok := w.takeVideo(); ok {
				if !w.writeVideo(pkt) {
					return
				}
			}
		}
	}
}

func (w *packetWriter) writeVideo(pkt outboundPacket) bool {
	if !w.drainAudio() {
		return false
	}
	w.stateMu.Lock()
	w.writingVideo = true
	w.stateMu.Unlock()
	start := time.Now()
	ok := w.write(pkt)
	elapsed := time.Since(start)
	w.stateMu.Lock()
	w.writingVideo = false
	w.stateMu.Unlock()
	if w.congest != nil {
		w.congest.observeVideoWrite(elapsed, w.audioQueued(), 0)
	}
	if !ok {
		return false
	}
	return w.drainAudio()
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
