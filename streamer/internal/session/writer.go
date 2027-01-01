package session

import (
	"encoding/json"
	"net"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/protocol"
)

func getenvAudioQueueMs() int {
	raw := os.Getenv("DHD_AUDIO_QUEUE_MS")
	if raw == "" {
		return 0
	}
	n, err := strconv.Atoi(raw)
	if err != nil {
		return 0
	}
	return n
}

const (
	viewerWriteTimeout = 8 * time.Second
	maxMonitorSlots    = 8
	audioPacketMs      = 20
)

// AudioQueueMs is the outbound audio queue depth. Default ~250 ms, clamped to 200–300 ms.
func AudioQueueMs() int {
	ms := 250
	if raw := getenvAudioQueueMs(); raw > 0 {
		ms = raw
	}
	if ms < 200 {
		ms = 200
	}
	if ms > 300 {
		ms = 300
	}
	return ms
}

func audioQueuePackets() int {
	n := AudioQueueMs() / audioPacketMs
	if n < 10 {
		n = 10
	}
	return n
}

type outboundPacket struct {
	kind     byte
	payload  []byte
	queuedAt time.Time
	monitor  int
}

type packetWriter struct {
	conn             net.Conn
	audio            chan outboundPacket
	json             chan outboundPacket
	video            [maxMonitorSlots]chan outboundPacket
	videoNotify      chan struct{}
	mu               sync.Mutex
	stateMu          sync.Mutex
	onVideoDrop      func(monitor int)
	connID           uint64
	congest          *congestionController
	awaitingKeyframe [maxMonitorSlots]bool
	writingVideo     bool
	queuedVideoBytes int
	videoQueuedAt    [maxMonitorSlots]time.Time
	videoQueuedBytes [maxMonitorSlots]int
	frameBudget      int
	viewerHidden     bool
	audioDrops       uint64
	audioGaps        uint64
	audioUnderruns   uint64
	micDrops         uint64
	mic              chan outboundPacket
}

func newPacketWriter(conn net.Conn) *packetWriter {
	w := &packetWriter{
		conn:        conn,
		audio:       make(chan outboundPacket, audioQueuePackets()),
		mic:         make(chan outboundPacket, audioQueuePackets()),
		json:        make(chan outboundPacket, 8),
		videoNotify: make(chan struct{}, 1),
		congest:     newCongestionController(),
		frameBudget: defaultFrameBudget,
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

func (w *packetWriter) ABRState() string {
	if w == nil || w.congest == nil {
		return "steady"
	}
	scale, congested, _, _, _ := w.congest.snapshot()
	if congested {
		return "congested"
	}
	if scale < 0.99 {
		return "recovering"
	}
	return "steady"
}

func (w *packetWriter) SetFrameBudget(budget int) {
	if w == nil {
		return
	}
	if budget <= 0 {
		budget = defaultFrameBudget
	}
	w.stateMu.Lock()
	w.frameBudget = budget
	w.stateMu.Unlock()
}

// IsCongested is the pre-encode backpressure signal. Audio may be queued without
// skipping video; only video byte/latency thresholds stall the encoder.
func (w *packetWriter) IsCongested() bool {
	if w == nil {
		return false
	}
	w.stateMu.Lock()
	queued := w.queuedVideoBytes
	budget := w.frameBudget
	oldest := time.Time{}
	for i := 0; i < maxMonitorSlots; i++ {
		at := w.videoQueuedAt[i]
		if at.IsZero() {
			continue
		}
		if oldest.IsZero() || at.Before(oldest) {
			oldest = at
		}
	}
	w.stateMu.Unlock()
	age := time.Duration(0)
	if !oldest.IsZero() {
		age = time.Since(oldest)
	}
	return videoQueueCongested(queued, budget, age)
}

func (w *packetWriter) sendAudio(payload []byte) {
	w.sendAudioKind(protocol.TypeAudio, payload)
}

func (w *packetWriter) sendAudioADPCM(payload []byte) {
	w.sendAudioKind(protocol.TypeAudioADPCM, payload)
}

func (w *packetWriter) sendMicADPCM(payload []byte) {
	if w == nil {
		return
	}
	pkt := outboundPacket{kind: protocol.TypeMicADPCM, payload: payload, queuedAt: time.Now()}
	select {
	case w.mic <- pkt:
		return
	default:
	}
	timer := time.NewTimer(time.Duration(AudioQueueMs()) * time.Millisecond)
	defer timer.Stop()
	select {
	case w.mic <- pkt:
	case <-timer.C:
		atomic.AddUint64(&w.micDrops, 1)
	}
}

func (w *packetWriter) MicDrops() uint64 {
	if w == nil {
		return 0
	}
	return atomic.LoadUint64(&w.micDrops)
}

func (w *packetWriter) setViewerHidden(hidden bool) {
	w.stateMu.Lock()
	w.viewerHidden = hidden
	w.stateMu.Unlock()
	if hidden {
		w.dropQueuedVideo()
	}
}

func (w *packetWriter) viewerIsHidden() bool {
	w.stateMu.Lock()
	defer w.stateMu.Unlock()
	return w.viewerHidden
}

func (w *packetWriter) dropQueuedVideo() {
	for i := 0; i < maxMonitorSlots; i++ {
		select {
		case pkt := <-w.video[i]:
			w.noteVideoDequeued(pkt)
			w.noteVideoDrop(i)
		default:
		}
	}
}

func (w *packetWriter) noteAudioDrop() {
	if w == nil {
		return
	}
	atomic.AddUint64(&w.audioDrops, 1)
	atomic.AddUint64(&w.audioGaps, 1)
}

func (w *packetWriter) AudioStats() (drops, gaps, underruns uint64, queued int) {
	if w == nil {
		return 0, 0, 0, 0
	}
	return atomic.LoadUint64(&w.audioDrops), atomic.LoadUint64(&w.audioGaps), atomic.LoadUint64(&w.audioUnderruns), len(w.audio)
}

func (w *packetWriter) sendAudioKind(kind byte, payload []byte) {
	pkt := outboundPacket{kind: kind, payload: payload, queuedAt: time.Now()}
	select {
	case w.audio <- pkt:
		return
	default:
	}
	// Prefer waiting briefly over dropping audio for video under CPU pressure.
	timer := time.NewTimer(time.Duration(AudioQueueMs()) * time.Millisecond)
	defer timer.Stop()
	select {
	case w.audio <- pkt:
	case <-timer.C:
		w.noteAudioDrop()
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
	if w.viewerIsHidden() {
		select {
		case pkt := <-w.video[monitor]:
			w.noteVideoDequeued(pkt)
			w.noteVideoDrop(monitor)
		default:
		}
		return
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
		w.noteVideoDequeued(*queued)
		oldKey := videoPacketIsKeyframe(queued.kind, queued.payload)
		if oldKey && !keyframe {
			// Keep an unsent keyframe; a newer delta cannot replace it.
			w.noteVideoDrop(monitor)
			select {
			case w.video[monitor] <- *queued:
				w.noteVideoQueued(*queued)
				w.notifyVideo()
			default:
			}
			return
		}
		// Depth stays 1: drop the older frame and keep the newest.
		// A skipped H.264 delta breaks the reference chain, so ask for a keyframe
		// unless the replacement is itself a keyframe.
		if !keyframe {
			w.noteVideoDrop(monitor)
			return
		}
		if w.congest != nil {
			w.congest.noteDrop()
		}
	}
	select {
	case w.video[monitor] <- pkt:
		w.noteVideoQueued(pkt)
		w.notifyVideo()
	default:
		w.noteVideoDrop(monitor)
		if keyframe {
			select {
			case w.video[monitor] <- pkt:
				w.noteVideoQueued(pkt)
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
	return len(w.audio) > 0 || len(w.mic) > 0
}

func (w *packetWriter) videoPending() bool {
	for i := 0; i < maxMonitorSlots; i++ {
		if len(w.video[i]) > 0 {
			return true
		}
	}
	return false
}

func (w *packetWriter) noteVideoQueued(pkt outboundPacket) {
	monitor := pkt.monitor
	if monitor < 0 {
		monitor = 0
	}
	if monitor >= maxMonitorSlots {
		monitor = maxMonitorSlots - 1
	}
	at := pkt.queuedAt
	if at.IsZero() {
		at = time.Now()
	}
	w.stateMu.Lock()
	if w.videoQueuedBytes[monitor] > 0 {
		w.queuedVideoBytes -= w.videoQueuedBytes[monitor]
	}
	w.videoQueuedBytes[monitor] = len(pkt.payload)
	w.videoQueuedAt[monitor] = at
	w.queuedVideoBytes += len(pkt.payload)
	if w.queuedVideoBytes < 0 {
		w.queuedVideoBytes = 0
	}
	w.stateMu.Unlock()
}

func (w *packetWriter) noteVideoDequeued(pkt outboundPacket) {
	monitor := pkt.monitor
	if monitor < 0 {
		monitor = 0
	}
	if monitor >= maxMonitorSlots {
		monitor = maxMonitorSlots - 1
	}
	w.stateMu.Lock()
	w.queuedVideoBytes -= w.videoQueuedBytes[monitor]
	if w.queuedVideoBytes < 0 {
		w.queuedVideoBytes = 0
	}
	w.videoQueuedBytes[monitor] = 0
	w.videoQueuedAt[monitor] = time.Time{}
	w.stateMu.Unlock()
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
			select {
			case pkt := <-w.mic:
				if !w.write(pkt) {
					return false
				}
			default:
				return true
			}
		}
	}
}

func (w *packetWriter) takeVideo() (outboundPacket, bool) {
	for i := 0; i < maxMonitorSlots; i++ {
		select {
		case pkt := <-w.video[i]:
			w.noteVideoDequeued(pkt)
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
		case pkt := <-w.mic:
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
		w.stateMu.Lock()
		queued := w.queuedVideoBytes
		budget := w.frameBudget
		w.stateMu.Unlock()
		overBudget := videoQueueCongested(queued, budget, 0)
		queueGrowing := budget > 0 && queued > budget
		w.congest.observeLink(elapsed, w.audioQueued(), 0, queueGrowing, overBudget)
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
