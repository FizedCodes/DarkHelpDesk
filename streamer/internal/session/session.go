package session

import (
	"encoding/json"
	"net"
	"os"
	"runtime"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"

	"darkhelpdesk/streamer/internal/audio"
	"darkhelpdesk/streamer/internal/capture"
	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/encode"
	"darkhelpdesk/streamer/internal/flags"
	"darkhelpdesk/streamer/internal/hoststats"
	"darkhelpdesk/streamer/internal/input"
	"darkhelpdesk/streamer/internal/mixer"
	"darkhelpdesk/streamer/internal/protocol"
	"darkhelpdesk/streamer/internal/version"
)

type monitorCounters struct {
	captured    uint64
	encoded     uint64
	sent        uint64
	dropped     uint64
	bytes       uint64
	skipCongest uint64
	skipIdle    uint64
	skipReplace uint64
	idleRefresh uint64
	mpoMiss     uint64
}

type Options struct {
	Listen      string
	Monitor     string
	FPS         int
	Quality     int
	LowData     bool
	SharpText   bool
	IdleTimeout time.Duration
}

type Server struct {
	opt                Options
	cap                capture.Capturer
	enc                encode.Encoder
	audio              audio.Capturer
	input              input.Injector
	mixer              *mixer.State
	jpeg               encode.Encoder
	forceJPEG          bool
	encoders           map[int]encode.Encoder
	forceKeys          map[int]bool
	keyWaitSince       map[int]time.Time
	fallbackReason     map[int]string
	monitorReadbackOn  map[int]bool
	sentMonitor        map[int]bool
	activeMon          map[int]bool
	sendState          map[int]*monitorSendState
	lastKeyAt          map[int]time.Time
	lastForceIDR       map[int]time.Time
	counters           map[int]*monitorCounters
	lastCountLog       time.Time
	fairness           *FairnessController
	lastJPEGAt         map[int]time.Time
	monitorLUID        map[int]uint64
	monitorVendor      map[int]uint32
	encoderLog         map[int]string
	bytesWindow        map[int]uint64
	targetKbps         map[int]int
	abrScale           float64
	abrState           string
	micAck             bool
	inFlight           map[int]int
	memDone            chan struct{}
	activeTrack        *capture.ActiveMonitorTracker
	hostActive         int
	viewerPriority     int
	viewerPrioritySet  bool
	cpuBackoff         CPUBackoff
	cpuBackoffOn       bool
	gameLoadLogged     bool
	gameLoadSeen       bool
	lastBackoffAt      time.Time
	lastBackoffCPU     float64
	fpsCap             map[int]int
	idleMon            map[int]bool
	lastActive         int
	lastFPSCap         string
	lastIdle           string
	limiter            *audio.Limiter
	stages             map[int]*rollingStage
	lastSentAt         map[int]time.Time
	lastMotionAt       map[int]time.Time
	lastStopKeyAt      map[int]time.Time
	sentWindow         map[int]int
	sentBytesWin       map[int]int
	statsAt            time.Time
	lastVerdict        string
	pipelineHold       PipelineHold
	lastHostLoad       hoststats.Load
	lastHostAt         time.Time
	lastCaptureNs      int64
	captureNs          map[int]int64
	captureWaitNs      map[int]int64
	viewerPriorityMode string
	viewerRTTMs        float64
	networkRTTMs       float64
	viewerDecodeMs     float64
	viewerDropped      int
	viewerFPS          float64
	mu                 sync.Mutex
	writeMu            sync.Mutex
	running            bool
	active             net.Conn
	activeWriter       *packetWriter
	nextConn           uint64
	lastMixer          string
	lastCodec          string
	idleTimer          *time.Timer
	idleExit           func()
	closed             bool
}

func New(opt Options) (*Server, error) {
	if opt.Listen == "" {
		opt.Listen = "127.0.0.1:5910"
	}
	opt.FPS = encode.ClampFPS(opt.FPS)
	if opt.Quality <= 0 {
		opt.Quality = 6
	}
	if opt.LowData && opt.FPS > 12 {
		opt.FPS = 12
	}
	opt.SharpText = true
	cap, err := capture.Open()
	if err != nil {
		return nil, err
	}
	aud, err := audio.Open()
	if err != nil {
		cap.Close()
		return nil, err
	}
	encode.ProbeEncoders()
	enc := encode.Open()
	_ = aud.SetOutput("auto")
	_ = aud.SetMicDevice("auto")
	if ctl, ok := aud.(audio.MicController); ok {
		ctl.SetCaptureMic(true)
	}
	mix := mixer.New()
	diag.Printf("session ready codec=%s output=auto mic=auto captureMic=%v", enc.Codec(), mix.Snapshot().CaptureMic)
	srv := &Server{
		opt:               opt,
		cap:               cap,
		enc:               enc,
		jpeg:              encode.JPEG(),
		audio:             aud,
		input:             input.Open(),
		mixer:             mix,
		encoders:          map[int]encode.Encoder{},
		forceKeys:         map[int]bool{},
		keyWaitSince:      map[int]time.Time{},
		fallbackReason:    map[int]string{},
		monitorReadbackOn: map[int]bool{},
		sentMonitor:       map[int]bool{},
		activeMon:         map[int]bool{},
		sendState:         map[int]*monitorSendState{},
		lastKeyAt:         map[int]time.Time{},
		lastForceIDR:      map[int]time.Time{},
		counters:          map[int]*monitorCounters{},
		fairness:          NewFairnessController(750_000, time.Second),
		lastJPEGAt:        map[int]time.Time{},
		monitorLUID:       map[int]uint64{},
		monitorVendor:     map[int]uint32{},
		bytesWindow:       map[int]uint64{},
		targetKbps:        map[int]int{},
		activeTrack:       capture.NewActiveMonitorTracker(),
		fpsCap:            map[int]int{},
		idleMon:           map[int]bool{},
		limiter:           audio.NewLimiter(),
		stages:            map[int]*rollingStage{},
		lastSentAt:        map[int]time.Time{},
		lastMotionAt:      map[int]time.Time{},
		lastStopKeyAt:     map[int]time.Time{},
		sentWindow:        map[int]int{},
		sentBytesWin:      map[int]int{},
		statsAt:           time.Now(),
		lastActive:        -1,
		idleExit:          func() { os.Exit(0) },
		captureNs:         map[int]int64{},
		inFlight:          map[int]int{},
		memDone:           make(chan struct{}),
	}
	StartMemoryLog(srv.memDone)
	if flags.Current().ActiveMonitor {
		srv.activeTrack = capture.NewActiveMonitorTrackerHold(capture.ActiveMonitorDwell)
	}
	encode.SetGPUConvert(enc, flags.Current().GPUConvert)
	encode.SetZeroCopy(enc, flags.Current().ZeroCopy)
	encode.SetCrossAdapterShare(enc, flags.Current().CrossAdapterShare)
	if flags.Current().ZeroCopy {
		capture.SetZeroCopy(cap, true)
	}
	diag.Printf("session flags gpuConvert=%v zeroCopy=%v parallelMonitors=%v crossAdapterShare=%v", flags.Current().GPUConvert, flags.Current().ZeroCopy, flags.Current().ParallelMonitors, flags.Current().CrossAdapterShare)
	return srv, nil
}

func (s *Server) ListenAndServe() error {
	ln, err := net.Listen("tcp", s.opt.Listen)
	if err != nil {
		return err
	}
	defer ln.Close()
	s.armIdleWatch()
	for {
		conn, err := ln.Accept()
		if err != nil {
			return err
		}
		go func() {
			defer diag.Recover("handle")
			s.handle(conn)
		}()
	}
}

func (s *Server) handle(conn net.Conn) {
	s.disarmIdleWatch()
	helloWait := 250 * time.Millisecond
	if flags.Current().KeepSession {
		s.mu.Lock()
		live := s.active != nil
		s.mu.Unlock()
		if live {
			// Processes/load opens a second loopback tunnel. On ZeroTier the
			// control hello can miss the 250 ms window; waiting longer lets a
			// late stats/processes hello stay a control conn instead of
			// replacing the live viewer. Flag OFF keeps the v1.22.1 250 ms path.
			helloWait = 2 * time.Second
		}
	}
	_ = conn.SetReadDeadline(time.Now().Add(helloWait))
	kind, payload, err := protocol.ReadPacket(conn)
	_ = conn.SetReadDeadline(time.Time{})
	if err == nil && kind == protocol.TypeJSON {
		if msg, decErr := protocol.DecodeJSON(payload); decErr == nil && isControlHello(msg.Type) {
			s.handleControlConn(conn, msg)
			s.mu.Lock()
			idle := s.active == nil
			s.mu.Unlock()
			if idle {
				s.armIdleWatch()
			}
			return
		}
	}
	s.handleViewer(conn, kind, payload, err == nil)
}

func isControlHello(kind string) bool {
	return kind == "control" || kind == "stats" || kind == "processes"
}

func (s *Server) handleControlConn(conn net.Conn, first protocol.Message) {
	defer conn.Close()
	s.replyControl(conn, first)
	for {
		_ = conn.SetReadDeadline(time.Now().Add(8 * time.Second))
		kind, payload, err := protocol.ReadPacket(conn)
		if err != nil {
			return
		}
		if kind != protocol.TypeJSON {
			continue
		}
		msg, err := protocol.DecodeJSON(payload)
		if err != nil {
			continue
		}
		s.replyControl(conn, msg)
	}
}

func (s *Server) replyControl(conn net.Conn, msg protocol.Message) {
	switch msg.Type {
	case "control":
		_ = protocol.WriteJSON(conn, protocol.Message{Type: "control", Codec: s.enc.Codec(), Monitors: s.cap.Monitors()})
	case "stats":
		body, _ := json.Marshal(hoststats.SampleLoad())
		_ = protocol.WriteJSON(conn, protocol.Message{Type: "stats", Body: string(body)})
	case "processes":
		body, _ := json.Marshal(hoststats.SampleProcesses())
		_ = protocol.WriteJSON(conn, protocol.Message{Type: "processes", Body: string(body)})
	}
}

func (s *Server) counterFor(index int) *monitorCounters {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.counters == nil {
		s.counters = map[int]*monitorCounters{}
	}
	item := s.counters[index]
	if item == nil {
		item = &monitorCounters{}
		s.counters[index] = item
	}
	return item
}

func (s *Server) logCounters() {
	s.mu.Lock()
	if time.Since(s.lastCountLog) < 10*time.Second {
		s.mu.Unlock()
		return
	}
	s.lastCountLog = time.Now()
	snapshot := make(map[int]monitorCounters, len(s.counters))
	for index, item := range s.counters {
		snapshot[index] = monitorCounters{
			captured:    atomic.LoadUint64(&item.captured),
			encoded:     atomic.LoadUint64(&item.encoded),
			sent:        atomic.LoadUint64(&item.sent),
			dropped:     atomic.LoadUint64(&item.dropped),
			bytes:       atomic.LoadUint64(&item.bytes),
			skipCongest: atomic.LoadUint64(&item.skipCongest),
			skipIdle:    atomic.LoadUint64(&item.skipIdle),
			skipReplace: atomic.LoadUint64(&item.skipReplace),
			idleRefresh: atomic.LoadUint64(&item.idleRefresh),
			mpoMiss:     atomic.LoadUint64(&item.mpoMiss),
		}
	}
	s.mu.Unlock()
	for index, item := range snapshot {
		target := 0
		sentKbps := 0
		s.mu.Lock()
		if s.targetKbps != nil {
			target = s.targetKbps[index]
		}
		if s.bytesWindow != nil {
			sentKbps = int(s.bytesWindow[index] * 8 / 10 / 1000)
			s.bytesWindow[index] = 0
		}
		s.mu.Unlock()
		diag.Printf("video mon=%d captured=%d encoded=%d sent=%d dropped=%d bytes=%d skipCongest=%d skipIdle=%d skipReplace=%d idleRefresh=%d mpoMiss=%d targetKbps=%d sentKbps=%d activeMonitor=%d fpsCap=%d idle=%v", index, item.captured, item.encoded, item.sent, item.dropped, item.bytes, item.skipCongest, item.skipIdle, item.skipReplace, item.idleRefresh, item.mpoMiss, target, sentKbps, s.currentActiveMonitor(), s.monitorFPSCapValue(index), s.monitorIdleValue(index))
		s.mu.Lock()
		stage := s.stages[index]
		var snap StageWindow
		if stage != nil {
			snap = stage.snapshot(time.Now())
		}
		s.mu.Unlock()
		diag.Printf("stage mon=%d captureMs=%.1f convertMs=%.1f shareMs=%.1f encodeMs=%.1f sendMs=%.1f", index, snap.CaptureMs, snap.ConvertMs, snap.ShareMs, snap.EncodeMs, snap.SendWaitMs)
	}
	s.mu.Lock()
	writer := s.activeWriter
	s.mu.Unlock()
	if writer != nil {
		drops, gaps, underruns, queued := writer.AudioStats()
		diag.Printf("audio queueMs=%d queued=%d drops=%d gaps=%d underruns=%d", AudioQueueMs(), queued, drops, gaps, underruns)
	}
	if stats := captureStatsOf(s.audio); stats != nil {
		stats.QueueDrops.Store(0)
		if writer != nil {
			drops, _, _, _ := writer.AudioStats()
			stats.QueueDrops.Store(drops)
		}
		diag.Printf("%s", stats.Line())
	}
}

func (s *Server) handleViewer(conn net.Conn, firstKind byte, firstPayload []byte, haveFirst bool) {
	s.disarmIdleWatch()
	s.mu.Lock()
	s.nextConn++
	connID := s.nextConn
	prev := s.active
	prevWriter := s.activeWriter
	s.active = conn
	s.activeWriter = nil
	s.mu.Unlock()
	if prev != nil && prev != conn {
		diag.Printf("viewer replace conn=%d closing previous", connID)
		replaced := protocol.Message{Type: "replaced", Reason: "Another viewer took over this session"}
		_ = prev.SetWriteDeadline(time.Now().Add(750 * time.Millisecond))
		if prevWriter != nil {
			prevWriter.writeJSONNow(replaced)
		} else {
			_ = protocol.WriteJSON(prev, replaced)
		}
		_ = prev.Close()
	}
	diag.Printf("viewer connect conn=%d remote=%s", connID, conn.RemoteAddr())
	defer func() {
		s.mu.Lock()
		lastViewer := s.active == conn
		if lastViewer {
			s.active = nil
			s.activeWriter = nil
		}
		s.mu.Unlock()
		diag.Printf("viewer close conn=%d", connID)
		_ = conn.Close()
		if lastViewer {
			s.armIdleWatch()
			debug.FreeOSMemory()
		}
	}()
	locked := SessionLocked()
	_ = protocol.WriteJSON(conn, protocol.Message{
		Type:            "ready",
		Codec:           s.enc.Codec(),
		Monitors:        s.cap.Monitors(),
		Locked:          &locked,
		StreamerVersion: version.Number,
		StreamerHash:    version.ShortHash(),
		EncodePath:      s.EncodePath(),
		CapturePath:     s.CapturePath(),
		MonitorPaths:    s.monitorPathMap(),
		ActiveMonitor:   s.activeMonitorPtr(),
		FPSCap:          s.fpsCapMap(),
		Idle:            s.idleMap(),
		FeatureFlags:    featureFlagMap(),
	})
	s.refreshMixer()
	done := make(chan struct{})
	writer := newPacketWriter(conn)
	writer.connID = connID
	s.mu.Lock()
	if s.active == conn {
		s.activeWriter = writer
	}
	s.mu.Unlock()
	writer.SetFrameBudget(frameBudgetBytes(s.opt.Quality, s.opt.FPS))
	writer.onVideoDrop = func(monitor int) {
		s.requestMonitorKeyframe(monitor)
	}
	go func() {
		defer diag.Recover("writer")
		writer.run(done)
	}()
	s.resetViewerSendState()
	s.writeMixer(writer)
	s.requestAllKeyframes()
	go func() {
		defer diag.Recover("pumpMedia")
		s.pumpMedia(writer, done)
	}()
	go func() {
		defer diag.Recover("pumpAudio")
		s.pumpAudio(writer, done)
	}()
	go func() {
		defer diag.Recover("pumpMixer")
		s.pumpMixer(writer, done)
	}()
	go func() {
		defer diag.Recover("pumpHeartbeat")
		s.pumpHeartbeat(writer, done)
	}()
	defer close(done)

	if haveFirst && firstKind == protocol.TypeJSON {
		if msg, decErr := protocol.DecodeJSON(firstPayload); decErr == nil {
			s.handleMessage(writer, msg)
		}
	}

	viewerReadIdle := viewerReadIdleTimeout()
	for {
		_ = conn.SetReadDeadline(time.Now().Add(viewerReadIdle))
		kind, payload, err := protocol.ReadPacket(conn)
		if err != nil {
			return
		}
		if kind != protocol.TypeJSON {
			continue
		}
		msg, err := protocol.DecodeJSON(payload)
		if err != nil {
			continue
		}
		s.handleMessage(writer, msg)
	}
}

func (s *Server) handleMessage(writer *packetWriter, msg protocol.Message) {
	switch msg.Type {
	case "offer", "ice", "answer":
		return
	case "config":
		s.mu.Lock()
		changed := false
		monitorChanged := false
		if msg.Monitor != "" && msg.Monitor != s.opt.Monitor {
			s.opt.Monitor = msg.Monitor
			monitorChanged = true
		} else if msg.Monitor != "" {
			s.opt.Monitor = msg.Monitor
		}
		if msg.FPS > 0 {
			fps := encode.ClampFPS(msg.FPS)
			if fps != s.opt.FPS {
				changed = true
			}
			s.opt.FPS = fps
		}
		qualityChanged := false
		if msg.Quality > 0 {
			if msg.Quality != s.opt.Quality {
				qualityChanged = true
			}
			s.opt.Quality = msg.Quality
		}
		if msg.LowData != nil {
			if *msg.LowData != s.opt.LowData {
				changed = true
			}
			s.opt.LowData = *msg.LowData
		}
		if msg.SharpText != nil {
			if *msg.SharpText != s.opt.SharpText {
				changed = true
			}
			s.opt.SharpText = *msg.SharpText
		}
		qualityNow := s.opt.Quality
		s.mu.Unlock()
		if qualityChanged {
			// Quality is applied on the next Encode via BitrateForQuality. Resetting
			// encoders here dropped hardware MFTs and made the slider look inert.
			diag.Printf("quality slider=%d apply on next frame without encoder reset", qualityNow)
		}
		if changed {
			encode.ResetFallback(s.enc)
			s.resetMonitorEncoders()
			s.mu.Lock()
			s.forceJPEG = false
			s.mu.Unlock()
			s.requestAllKeyframes()
		} else if monitorChanged {
			diag.Printf("view switch monitor=%s keep encoders", msg.Monitor)
			if scope, ok := s.cap.(interface{ SetCaptureScope(string) }); ok {
				scope.SetCaptureScope(msg.Monitor)
			}
			diag.Printf("capture scope monitor=%s path=%s", msg.Monitor, s.CapturePath())
		}
	case "priority":
		s.applyViewerPriority(writer, s.resolvePriorityIndex(msg.Monitor, msg.PriorityMonitor), msg.PriorityMode)
	case "ping":
		// Bypass the JSON queue so stream RTT is not inflated by a waiting video write slot.
		writer.writeJSONNow(protocol.Message{Type: "pong", CapturePath: s.CapturePath()})
	case "viewer-state":
		if flags.Current().HiddenTab {
			hidden := msg.Hidden != nil && *msg.Hidden
			writer.setViewerHidden(hidden)
			if !hidden {
				s.requestAllKeyframes()
			}
		}
	case "stats":
		body, _ := json.Marshal(hoststats.SampleLoad())
		writer.sendJSON(protocol.Message{Type: "stats", Body: string(body)})
	case "viewer-stats":
		s.mu.Lock()
		s.viewerRTTMs = msg.RTTMs
		if msg.NetworkRTTMs > 0 {
			s.networkRTTMs = msg.NetworkRTTMs
		}
		s.viewerDecodeMs = msg.ViewerDecodeMs
		s.viewerDropped = msg.ViewerDropped
		s.viewerFPS = msg.ViewerFPS
		s.mu.Unlock()
		if msg.AudioReport {
			diag.Printf("viewer audio bufferMs=%d underruns=%d concealMs=%d resyncs=%d rtt=%.0f loss=%d", msg.AudioBufferMs, msg.AudioUnderruns, msg.AudioConcealMs, msg.AudioResyncs, msg.RTTMs, msg.PacketLoss)
		}
		if msg.AudioDiag != "" {
			diag.Printf("[audio] viewer %s", msg.AudioDiag)
		}
	case "processes":
		body, _ := json.Marshal(hoststats.SampleProcesses())
		writer.sendJSON(protocol.Message{Type: "processes", Body: string(body)})
	case "refresh-displays":
		if refresher, ok := s.cap.(interface{ RefreshDuplication() }); ok {
			refresher.RefreshDuplication()
		}
	case "keyframe":
		if msg.MonitorIndex != nil {
			s.requestMonitorKeyframeReason(*msg.MonitorIndex, msg.Reason)
		} else {
			s.requestAllKeyframesReason(msg.Reason)
		}
	case "fallback-jpeg":
		reason := msg.Reason
		if reason == "" {
			reason = msg.Error
		}
		if reason == "" {
			reason = "unspecified"
		}
		diag.Printf("client fallback-jpeg reason=%s", reason)
		s.mu.Lock()
		s.forceJPEG = true
		s.mu.Unlock()
	case "mouse":
		s.input.Move(msg.X, msg.Y)
	case "button":
		s.input.Button(msg.Button, msg.Down)
	case "wheel":
		s.input.Wheel(msg.Delta)
	case "key":
		s.input.Key(msg.Key, msg.Down)
	case "clipboard":
		s.input.SetClipboard(msg.Text)
	case "mixer-master":
		muted := false
		if msg.Muted != nil {
			muted = *msg.Muted
		}
		vol := 100
		if msg.Master != nil {
			vol = *msg.Master
		}
		s.mixer.SetMaster(vol, muted)
		s.writeMixer(writer)
	case "mixer-app":
		muted := false
		if msg.Muted != nil {
			muted = *msg.Muted
		}
		if err := s.audio.SetApp(msg.PID, msg.Volume, muted); err != nil {
			s.mixer.SetAppAttachError(msg.PID, "couldn't attach")
			s.reportMixerError(writer, "app volume", err)
			return
		}
		s.mixer.ClearError()
		s.mixer.SetAppAttachError(msg.PID, "")
		s.mixer.SetApp(msg.PID, msg.Volume, muted)
	case "mixer-output":
		if err := s.audio.SetOutput(msg.OutputDevice); err != nil {
			s.reportMixerError(writer, "output switch device="+msg.OutputDevice, err)
			return
		}
		diag.Printf("output switched device=%s", msg.OutputDevice)
		s.mixer.ClearError()
		s.mixer.SetOutput(msg.OutputDevice)
		s.refreshMixer()
		s.writeMixer(writer)
	case "mixer-mic":
		prev := s.mixer.Snapshot()
		deviceChanged := msg.MicDevice != "" && msg.MicDevice != prev.MicDevice
		if !msg.CaptureMic {
			s.audio.CloseMic()
			if ctl, ok := s.audio.(audio.MicController); ok {
				ctl.SetCaptureMic(false)
			}
			if deviceChanged {
				if err := s.audio.SetMicDevice(msg.MicDevice); err != nil {
					s.reportMixerError(writer, "mic device="+msg.MicDevice, err)
					return
				}
				s.audio.CloseMic()
			}
			diag.Printf("mic closed capture=false device=%s boost=%v volume=%d", msg.MicDevice, msg.MicBoost, msg.MicVolume)
		} else {
			if ctl, ok := s.audio.(audio.MicController); ok {
				ctl.SetCaptureMic(true)
			}
			needOpen := !prev.CaptureMic || deviceChanged || !s.micCapturing()
			if needOpen {
				if err := s.audio.SetMicDevice(msg.MicDevice); err != nil {
					s.reportMixerError(writer, "mic switch device="+msg.MicDevice, err)
					return
				}
			}
			diag.Printf("mic capture=%v device=%s boost=%v volume=%d", msg.CaptureMic, msg.MicDevice, msg.MicBoost, msg.MicVolume)
		}
		_ = prev
		_ = deviceChanged
		s.mixer.ClearError()
		s.mixer.SetMicBoost(msg.CaptureMic, msg.MicVolume, msg.MicDevice, msg.MicBoost)
		if msg.MicAGC != nil || msg.AutoDuck != nil {
			agc := prev.MicAGC
			duck := prev.AutoDuck
			if msg.MicAGC != nil {
				agc = *msg.MicAGC
			}
			if msg.AutoDuck != nil {
				duck = *msg.AutoDuck
			}
			s.mixer.SetVoiceFX(agc, duck)
		}
		if msg.VoiceIsolation != nil {
			s.mixer.SetVoiceIsolation(*msg.VoiceIsolation)
		}
		if msg.VoiceIsolationMode != "" {
			s.mixer.SetVoiceIsolationMode(msg.VoiceIsolationMode)
		}
		if msg.SeparateMic != nil {
			s.mixer.SetSeparateMic(*msg.SeparateMic)
		}
		if msg.NoiseAwareAGC != nil {
			s.mixer.SetNoiseAwareAGC(*msg.NoiseAwareAGC)
		}
		s.audio.SetMicBoost(msg.MicBoost)
		snap := s.mixer.Snapshot()
		s.audio.SetVoiceFX(snap.MicAGC, snap.AutoDuck)
		s.audio.SetVoiceIsolation(snap.VoiceIsolation)
		s.audio.SetVoiceIsolationMode(snap.IsolationMode)
		s.audio.SetNoiseAwareAGC(snap.NoiseAwareAGC)
		s.writeMixerAck(writer)
	case "reset-encoder-blacklist":
		encode.ClearBlacklist()
		diag.Printf("encoder blacklist cleared")
	case "mixer-refresh":
		s.refreshMixer()
		s.writeMixer(writer)
	}
}

type capturedBatch struct {
	frames     []capture.MonitorFrame
	monitor    string
	quality    int
	lowData    bool
	fps        int
	capturedAt time.Time
}

func (s *Server) pumpMediaSerial(writer *packetWriter, done <-chan struct{}) {
	latestCap := make(chan capturedBatch, 1)
	var wg sync.WaitGroup

	wg.Add(1)
	go func() {
		defer diag.Recover("capture")
		defer wg.Done()
		defer close(latestCap)
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		next := time.Now()
		timer := time.NewTimer(time.Hour)
		if !timer.Stop() {
			<-timer.C
		}
		defer timer.Stop()
		var lastCaptureErr time.Time
		var lastBlackLog time.Time
		var blackSince time.Time
		for {
			s.mu.Lock()
			fps := s.opt.FPS
			monitor := s.opt.Monitor
			low := s.opt.LowData
			slider := s.opt.Quality
			s.mu.Unlock()
			fps = encode.ClampFPS(fps)
			if low && fps > 12 {
				fps = 12
			}
			if setter, ok := s.cap.(interface{ SetFPS(int) }); ok {
				setter.SetFPS(fps)
			}
			captureStarted := time.Now()
			if scope, ok := s.cap.(interface{ SetCaptureScope(string) }); ok {
				scope.SetCaptureScope(monitor)
			}
			frames, err := s.cap.CaptureMonitors(monitor)
			captureNs := time.Since(captureStarted).Nanoseconds()
			if err == nil {
				s.noteCaptureNs(captureNs)
				s.observeActiveMonitor(writer)
				for _, item := range frames {
					atomic.AddUint64(&s.counterFor(item.Index).captured, 1)
					s.noteMonitorCaptureNs(item.Index, captureNs)
					s.noteMonitorCaptureWait(item.Index, item.Frame.WaitNs)
					s.noteMonitorCapture(item)
				}
				s.logCounters()
			}
			if err != nil {
				if time.Since(lastCaptureErr) >= 2*time.Second {
					diag.Errorf("capture failed: %v", err)
					lastCaptureErr = time.Now()
					writer.sendJSON(protocol.Message{Type: "status", CaptureWarn: "Screen capture failed: " + err.Error()})
				}
			} else {
				black := false
				for _, item := range frames {
					if capture.FrameMostlyBlack(item.Frame.BGRA, item.Frame.Width, item.Frame.Height) {
						black = true
						break
					}
				}
				if black {
					if blackSince.IsZero() {
						blackSince = time.Now()
					}
					if time.Since(blackSince) >= 3*time.Second && time.Since(lastBlackLog) >= 5*time.Second {
						diag.Errorf("capture warning: frames remain black")
						lastBlackLog = time.Now()
						writer.sendJSON(protocol.Message{Type: "status", CaptureWarn: "Captured frames remain black. Unlock the PC or check display capture."})
					}
				} else {
					blackSince = time.Time{}
				}
				item := capturedBatch{frames: frames, monitor: monitor, quality: slider, lowData: low, fps: fps, capturedAt: time.Now()}
				select {
				case dropped := <-latestCap:
					for _, mon := range dropped.frames {
						if mon.Frame.Dirty || s.monitorPendingDirty(mon.Index) {
							atomic.AddUint64(&s.counterFor(mon.Index).skipReplace, 1)
							s.markMonitorPendingDirty(mon.Index)
						}
					}
				default:
				}
				select {
				case latestCap <- item:
				default:
				}
			}
			next = next.Add(time.Second / time.Duration(fps))
			wait := time.Until(next)
			if wait < 0 {
				next = time.Now()
				wait = 0
			}
			timer.Reset(wait)
			select {
			case <-done:
				return
			case <-timer.C:
			}
		}
	}()

	wg.Add(1)
	go func() {
		defer diag.Recover("encode")
		defer wg.Done()
		scaleBufs := map[int][]byte{}
		for item := range latestCap {
			writer.SetFrameBudget(frameBudgetBytes(item.quality, item.fps))
			congested := writer.IsCongested()
			quality := item.quality
			if item.lowData && quality > 3 {
				quality = 3
			}
			s.mu.Lock()
			forceJPEG := s.forceJPEG
			s.mu.Unlock()
			now := item.capturedAt
			if now.IsZero() {
				now = time.Now()
			}
			allView := AllMonitorView(item.monitor)
			activeIndex := s.currentActiveMonitor()
			s.observeCPUBackoff(time.Now(), activeIndex)
			backoff := s.gameLoadActive()
			idleFlags := make([]bool, 0, len(item.frames))
			indexPos := map[int]int{}
			for i, mon := range item.frames {
				pending := s.keyframePending(mon.Index) || s.monitorNeedsKeyframe(mon.Index)
				dirty := mon.Frame.Dirty || s.monitorPendingDirty(mon.Index)
				s.noteMonitorMotion(mon.Index, dirty, now)
				s.maybeMotionStopKeyframe(mon.Index, now)
				if SkipIdleNonPriority(backoff, mon.Index, activeIndex, dirty, pending) {
					atomic.AddUint64(&s.counterFor(mon.Index).skipIdle, 1)
					idleFlags = append(idleFlags, true)
					indexPos[mon.Index] = i
					continue
				}
				fpsCap := MonitorFPSCapForLoad(allView, mon.Index, activeIndex, item.fps, InactiveFPSCap, backoff, false)
				idle := s.monitorIdleRefreshDue(mon.Index, now, fpsCap)
				encodeNow := capture.ShouldEncodeMonitorEx(dirty, s.monitorSent(mon.Index), pending, s.monitorPendingDirty(mon.Index), idle)
				if !encodeNow && s.monitorNeedsMinRefresh(mon.Index, activeIndex, now) {
					encodeNow = true
				}
				s.setMonitorActive(mon.Index, encodeNow && dirty)
				idleFlag := !dirty && s.monitorIdleNow(mon.Index)
				if flags.Current().MonitorStats {
					idleFlag = IdleWhileSending(idleFlag, s.monitorSentRecently(mon.Index, now))
				}
				s.setMonitorIdle(mon.Index, idleFlag)
				s.setMonitorFPSCap(mon.Index, fpsCap)
				idleFlags = append(idleFlags, idleFlag)
				indexPos[mon.Index] = i
			}
			activePos := 0
			if pos, ok := indexPos[activeIndex]; ok {
				activePos = pos
			}
			shares := ApplyCPUBackoffShares(encode.AllocateCursorBitrateShares(len(item.frames), activePos, idleFlags, allView), activePos, backoff)
			s.publishActiveState(writer)
			hybrid := false
			seenLUID := map[uint64]bool{}
			for _, mon := range item.frames {
				if mon.Frame.AdapterLUID != 0 {
					seenLUID[mon.Frame.AdapterLUID] = true
				}
			}
			hybrid = len(seenLUID) > 1
			indexes := make([]int, 0, len(item.frames))
			for _, mon := range item.frames {
				indexes = append(indexes, mon.Index)
			}
			if s.fairness != nil {
				s.fairness.SetShares(EqualShares(indexes))
			}
			tag := item.monitor == "" || item.monitor == "all" || len(item.frames) > 1
			for i, mon := range item.frames {
				pending := s.keyframePending(mon.Index) || s.monitorNeedsKeyframe(mon.Index)
				dirty := mon.Frame.Dirty || s.monitorPendingDirty(mon.Index)
				if SkipIdleNonPriority(backoff, mon.Index, activeIndex, dirty, pending) {
					atomic.AddUint64(&s.counterFor(mon.Index).skipIdle, 1)
					continue
				}
				fpsCap := MonitorFPSCapForLoad(allView, mon.Index, activeIndex, item.fps, InactiveFPSCap, backoff, encoderIsSoftware(s.encoderFor(mon.Index, forceJPEG)))
				idle := s.monitorIdleRefreshDue(mon.Index, now, fpsCap)
				encodeNow := capture.ShouldEncodeMonitorEx(dirty, s.monitorSent(mon.Index), pending, s.monitorPendingDirty(mon.Index), idle)
				if !encodeNow && s.monitorNeedsMinRefresh(mon.Index, activeIndex, now) {
					encodeNow = true
				}
				if !encodeNow && s.backgroundDeliveryDue(allView, mon.Index, activeIndex, now, fpsCap) {
					encodeNow = true
				}
				if !encodeNow {
					atomic.AddUint64(&s.counterFor(mon.Index).skipIdle, 1)
					continue
				}
				if ActiveMonitorNeedsPace(fpsCap, item.fps) && s.monitorSent(mon.Index) && !pending && !s.monitorEncodeDue(mon.Index, now, fpsCap) {
					if dirty || s.monitorPendingDirty(mon.Index) {
						s.markMonitorPendingDirty(mon.Index)
					}
					continue
				}
				if congested && !pending && s.monitorSent(mon.Index) && !s.backgroundDeliveryDue(allView, mon.Index, activeIndex, now, fpsCap) {
					if dirty {
						s.markMonitorPendingDirty(mon.Index)
					}
					s.noteMonitorSkip(mon.Index)
					atomic.AddUint64(&s.counterFor(mon.Index).skipCongest, 1)
					continue
				}
				srcW, srcH, srcBGRA, encodedSeq, encodedAt := s.monitorLatestImage(mon.Index, mon.Frame)
				width, height, bgra := srcW, srcH, srcBGRA
				if len(srcBGRA) > 0 {
					var nextBuf []byte
					width, height, bgra, nextBuf = encode.ScaleMonitorInto(scaleBufs[mon.Index], srcW, srcH, srcBGRA, item.lowData)
					scaleBufs[mon.Index] = nextBuf
				} else if mon.Frame.GPU.Valid() {
					width, height = mon.Frame.GPU.Width, mon.Frame.GPU.Height
				}
				encoder := s.encoderFor(mon.Index, forceJPEG)
				encode.SetGPUConvert(encoder, flags.Current().GPUConvert)
				encode.SetZeroCopy(encoder, flags.Current().ZeroCopy && !s.monitorReadback(mon.Index))
				encode.SetCrossAdapterShare(encoder, flags.Current().CrossAdapterShare && !s.monitorReadback(mon.Index))
				encode.SetMotionActive(encoder, dirty || RecentMotion(now, s.monitorLastMotion(mon.Index)))
				if mon.Frame.AdapterLUID != 0 {
					encode.BindAdapter(encoder, mon.Frame.AdapterLUID, mon.Frame.AdapterVendor)
					s.logMonitorEncoder(mon.Index, mon.Frame.AdapterLUID, mon.Frame.AdapterVendor, encoder)
					s.mu.Lock()
					if s.monitorLUID == nil {
						s.monitorLUID = map[int]uint64{}
					}
					s.monitorLUID[mon.Index] = mon.Frame.AdapterLUID
					if s.monitorVendor == nil {
						s.monitorVendor = map[int]uint32{}
					}
					s.monitorVendor[mon.Index] = mon.Frame.AdapterVendor
					s.mu.Unlock()
				}
				if setter, ok := encoder.(interface{ SetAllowOtherHW(bool) }); ok {
					setter.SetAllowOtherHW(encode.AllowCrossAdapterEncode(mon.Frame.AdapterVendor, hybrid))
				}
				if setter, ok := encoder.(interface{ SetLowData(bool) }); ok {
					setter.SetLowData(item.lowData)
				}
				if setter, ok := encoder.(interface{ SetFPS(int) }); ok {
					setter.SetFPS(item.fps)
				}
				if encode.EncoderPath(encoder) == "JPEG" {
					if len(bgra) == 0 {
						continue
					}
					if width > encode.JPEGFallbackMaxWidth() {
						var nextBuf []byte
						width, height, bgra, nextBuf = encode.ScaleMonitorInto(scaleBufs[mon.Index], width, height, bgra, true)
						scaleBufs[mon.Index] = nextBuf
						if width > encode.JPEGFallbackMaxWidth() {
							dstW := encode.JPEGFallbackMaxWidth()
							dstH := height * dstW / width
							bgra = encode.ScaleBGRAInto(scaleBufs[mon.Index], width, height, dstW, dstH&^1, bgra)
							width, height = dstW, dstH&^1
						}
					}
					quality = encode.CapJPEGQuality(quality)
					s.mu.Lock()
					last := s.lastJPEGAt[mon.Index]
					s.mu.Unlock()
					if !last.IsZero() && time.Since(last) < time.Second/time.Duration(encode.JPEGFallbackMaxFPS()) {
						continue
					}
				}
				share := 1.0
				if i < len(shares) && shares[i] > 0 {
					share = shares[i]
				}
				encode.SetBitrateScale(encoder, writer.BitrateScale()*share)
				s.mu.Lock()
				s.abrScale = writer.BitrateScale()
				s.abrState = writer.ABRState()
				s.mu.Unlock()
				s.maybeResetKeyframeStall(mon.Index, encoder)
				if encode.Watchdog(encoder) {
					s.requestMonitorKeyframe(mon.Index)
				}
				encode.NoteCapture(encoder)
				encodeStarted := time.Now()
				needScale := width != srcW || height != srcH
				gpu := mon.Frame.GPU
				if !flags.Current().ZeroCopy || s.monitorReadback(mon.Index) {
					gpu = capture.GPUSurface{}
				}
				encoded, err := encodeCaptured(encoder, width, height, bgra, gpu, quality, needScale)
				s.noteEncodeFallback(mon.Index, encoder, mon.Frame.GPU, encoded, err)
				encodeNs := time.Since(encodeStarted).Nanoseconds()
				if err != nil || encoded.Buffering || len(encoded.Bytes) == 0 {
					atomic.AddUint64(&s.counterFor(mon.Index).dropped, 1)
					if dirty {
						s.markMonitorPendingDirty(mon.Index)
					}
					continue
				}
				if !encoded.JPEG && (pending || s.monitorNeedsKeyframe(mon.Index)) && !encode.PacketHasCompleteIDR(encoded.Bytes) {
					atomic.AddUint64(&s.counterFor(mon.Index).dropped, 1)
					continue
				}
				atomic.AddUint64(&s.counterFor(mon.Index).encoded, 1)
				if idle && !dirty && !pending {
					atomic.AddUint64(&s.counterFor(mon.Index).idleRefresh, 1)
				}
				kind := protocol.TypeVideo
				payload := encoded.Bytes
				if encoded.JPEG {
					kind = protocol.TypeJPEG
				}
				if tag {
					if encoded.JPEG {
						kind = protocol.TypeJPEGMonitor
					} else {
						kind = protocol.TypeVideoMonitor
					}
					payload = protocol.TagMonitorPacket(mon.Index, encoded.Bytes)
				}
				if s.fairness != nil && !s.fairness.Allow(mon.Index, len(payload), time.Now(), congested) {
					atomic.AddUint64(&s.counterFor(mon.Index).skipCongest, 1)
					s.markMonitorPendingDirty(mon.Index)
					continue
				}
				sendStarted := time.Now()
				writer.sendMonitorVideo(mon.Index, kind, payload)
				sendNs := time.Since(sendStarted).Nanoseconds()
				if s.fairness != nil {
					s.fairness.NoteSent(mon.Index, len(payload), time.Now())
				}
				atomic.AddUint64(&s.counterFor(mon.Index).sent, 1)
				atomic.AddUint64(&s.counterFor(mon.Index).bytes, uint64(len(payload)))
				s.noteMonitorSentStats(mon.Index, len(payload), encodeNs, encode.EncoderConvertNs(encoder), encode.EncoderShareNs(encoder), encoder, s.monitorCaptureNs(mon.Index), sendNs)
				s.mu.Lock()
				if s.bytesWindow == nil {
					s.bytesWindow = map[int]uint64{}
				}
				s.bytesWindow[mon.Index] += uint64(len(payload))
				if encoded.JPEG {
					if s.lastJPEGAt == nil {
						s.lastJPEGAt = map[int]time.Time{}
					}
					s.lastJPEGAt[mon.Index] = time.Now()
				}
				if reporter, ok := encoder.(interface{ TargetBitrate() int }); ok {
					if s.targetKbps == nil {
						s.targetKbps = map[int]int{}
					}
					s.targetKbps[mon.Index] = reporter.TargetBitrate() / 1000
				} else {
					if s.targetKbps == nil {
						s.targetKbps = map[int]int{}
					}
					s.targetKbps[mon.Index] = encode.BitrateForQuality(quality, item.lowData, width) / 1000
				}
				s.mu.Unlock()
				s.markMonitorSentSeq(mon.Index, encoded.JPEG || encode.PacketHasCompleteIDR(encoded.Bytes), encodedSeq, encodedAt)
			}
		}
	}()

	wg.Wait()
}

func (s *Server) encoderFor(index int, jpeg bool) encode.Encoder {
	if jpeg {
		return s.jpeg
	}
	if index <= 0 {
		return s.enc
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.encoders == nil {
		s.encoders = map[int]encode.Encoder{}
	}
	if enc, ok := s.encoders[index]; ok && enc != nil {
		return enc
	}
	enc := encode.Open()
	encode.SetGPUConvert(enc, flags.Current().GPUConvert)
	encode.SetZeroCopy(enc, flags.Current().ZeroCopy)
	encode.SetCrossAdapterShare(enc, flags.Current().CrossAdapterShare)
	diag.Printf("monitor encoder mon=%d gpuConvert=%v zeroCopy=%v crossAdapterShare=%v", index, flags.Current().GPUConvert, flags.Current().ZeroCopy, flags.Current().CrossAdapterShare)
	s.encoders[index] = enc
	return enc
}

func (s *Server) releaseMonitorEncoder(index int) {
	if index <= 0 {
		return
	}
	s.mu.Lock()
	enc := s.encoders[index]
	if enc != nil {
		delete(s.encoders, index)
	}
	s.mu.Unlock()
	if enc != nil {
		enc.Close()
		diag.Printf("stopped encoder mon=%d for single-monitor view", index)
	}
}

func (s *Server) logMonitorEncoder(index int, luid uint64, vendor uint32, encoder encode.Encoder) {
	path := encode.TilePath(encoder)
	reason := encode.FallbackReason(encoder)
	if (path == "SW" || path == "JPEG") && reason == "" {
		reason = "software encoder active"
	}
	line := encode.AdapterVendorLabel(vendor) + " " + path
	if reason != "" {
		line += " · " + reason
	}
	s.mu.Lock()
	if s.encoderLog == nil {
		s.encoderLog = map[int]string{}
	}
	prev := s.encoderLog[index]
	s.encoderLog[index] = line
	if (path == "SW" || path == "JPEG") && s.fallbackReason[index] == "" {
		if s.fallbackReason == nil {
			s.fallbackReason = map[int]string{}
		}
		s.fallbackReason[index] = reason
	}
	s.mu.Unlock()
	if prev != line {
		diag.Printf("monitor encoder mon=%d adapter=%s luid=%#x vendor=%#x encoder=%s reason=%s", index, encode.AdapterVendorLabel(vendor), luid, vendor, path, reason)
	}
}

func (s *Server) backgroundDeliveryDue(allView bool, index, active int, now time.Time, fpsCap int) bool {
	if !allView || index == active || fpsCap <= 0 {
		return false
	}
	s.mu.Lock()
	last := time.Time{}
	if s.lastSentAt != nil {
		last = s.lastSentAt[index]
	}
	s.mu.Unlock()
	if last.IsZero() {
		return true
	}
	return now.Sub(last) >= time.Second/time.Duration(fpsCap)
}

func (s *Server) requestMonitorKeyframe(index int) {
	s.requestMonitorKeyframeReason(index, "")
}

func (s *Server) requestMonitorKeyframeReason(index int, reason string) {
	now := time.Now()
	s.mu.Lock()
	if s.forceKeys == nil {
		s.forceKeys = map[int]bool{}
	}
	if s.lastKeyAt == nil {
		s.lastKeyAt = map[int]time.Time{}
	}
	if s.keyWaitSince == nil {
		s.keyWaitSince = map[int]time.Time{}
	}
	allowed := keyframeRequestAllowed(s.lastKeyAt[index], now)
	if !allowed {
		// Coalesce duplicate PLI/FIR. Do not set forceKeys unless the encoder is
		// actually asked for an IDR; otherwise every following delta is dropped.
		s.mu.Unlock()
		return
	}
	s.forceKeys[index] = true
	if s.keyWaitSince[index].IsZero() {
		s.keyWaitSince[index] = now
	}
	s.lastKeyAt[index] = now
	if s.lastForceIDR == nil {
		s.lastForceIDR = map[int]time.Time{}
	}
	s.lastForceIDR[index] = now
	enc := s.enc
	extra := s.encoders[index]
	s.mu.Unlock()
	if index <= 0 && enc != nil {
		enc.RequestKeyframe()
	}
	if extra != nil {
		extra.RequestKeyframe()
	}
	_ = reason
}

func (s *Server) requestAllKeyframes() {
	s.requestAllKeyframesReason("")
}

func (s *Server) requestAllKeyframesReason(reason string) {
	s.mu.Lock()
	indexes := []int{0}
	for index := range s.encoders {
		indexes = append(indexes, index)
	}
	for index := range s.sendState {
		indexes = append(indexes, index)
	}
	s.mu.Unlock()
	seen := map[int]bool{}
	for _, index := range indexes {
		if seen[index] {
			continue
		}
		seen[index] = true
		s.requestMonitorKeyframeReason(index, reason)
	}
}

func (s *Server) maybeResetKeyframeStall(index int, encoder encode.Encoder) {
	// Encoder resets and forced IDRs come only from a viewer wait-keyframe.
	_ = index
	_ = encoder
}

func (s *Server) monitorReadback(index int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.monitorReadbackOn[index]
}

func (s *Server) noteEncodeFallback(index int, encoder encode.Encoder, gpu capture.GPUSurface, encoded encode.Encoded, err error) {
	reason := encode.FallbackReason(encoder)
	zeroCopyFailed := encode.ZeroCopyFailed(encoder)
	if reason != "" || zeroCopyFailed {
		s.mu.Lock()
		if s.fallbackReason == nil {
			s.fallbackReason = map[int]string{}
		}
		if reason != "" {
			s.fallbackReason[index] = reason
		} else if s.fallbackReason[index] == "" {
			s.fallbackReason[index] = "zero-copy failed"
		}
		s.mu.Unlock()
	}
	path := encode.EncoderPath(encoder)
	shareFailed := reason != "" && (reason == "cross-adapter share failed" || len(reason) >= 24 && reason[:24] == "cross-adapter share fail")
	if !gpu.Valid() && path != "SW" && path != "JPEG" && path != "" && encode.EncoderConvertPath(encoder) == "CPU" {
		s.mu.Lock()
		if s.fallbackReason == nil {
			s.fallbackReason = map[int]string{}
		}
		if s.fallbackReason[index] == "" {
			s.fallbackReason[index] = "GPU texture missing"
		}
		s.mu.Unlock()
	}
	if gpu.Valid() && (zeroCopyFailed || shareFailed || path == "SW" || path == "JPEG") {
		capture.SetMonitorZeroCopy(s.cap, index, false)
		diag.Printf("zero-copy mon=%d fell back to readback: %v", index, err)
		s.mu.Lock()
		if s.monitorReadbackOn == nil {
			s.monitorReadbackOn = map[int]bool{}
		}
		s.monitorReadbackOn[index] = true
		s.mu.Unlock()
	}
	_ = encoded
}

func (s *Server) keyframePending(index int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.forceKeys[index]
}

func (s *Server) monitorSent(index int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sentMonitor[index]
}

func (s *Server) markMonitorSent(index int, keyframe bool) {
	s.markMonitorSentSeq(index, keyframe, 0, time.Time{})
}

func (s *Server) markMonitorSentSeq(index int, keyframe bool, encodedSeq uint64, capturedAt time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sentMonitor == nil {
		s.sentMonitor = map[int]bool{}
	}
	s.sentMonitor[index] = true
	state := s.monitorStateLocked(index)
	if encodedSeq == 0 {
		state.noteSent(time.Now(), keyframe)
	} else {
		state.noteSentSeq(time.Now(), keyframe, encodedSeq, capturedAt)
	}
	if keyframe && s.forceKeys != nil {
		s.forceKeys[index] = false
		if s.keyWaitSince != nil {
			delete(s.keyWaitSince, index)
		}
	}
}

func (s *Server) monitorStateLocked(index int) *monitorSendState {
	if s.sendState == nil {
		s.sendState = map[int]*monitorSendState{}
	}
	state := s.sendState[index]
	if state == nil {
		state = &monitorSendState{}
		s.sendState[index] = state
	}
	return state
}

func (s *Server) noteMonitorCapture(item capture.MonitorFrame) {
	dirty := item.Frame.Dirty
	miss := false
	s.mu.Lock()
	state := s.monitorStateLocked(item.Index)
	if flags.Current().IdleVerify && len(item.Frame.BGRA) > 0 {
		hash := capture.SparseSampleSig(item.Frame.BGRA, item.Frame.Width, item.Frame.Height)
		verified, found := capture.VerifyIdleChange(dirty, state.lastSampleHash, hash, state.sampleHashSet)
		miss = found
		dirty = verified
		state.lastSampleHash = hash
		state.sampleHashSet = hash != 0
	}
	state.noteCaptureAt(dirty, item.Frame.BGRA, item.Frame.Width, item.Frame.Height, time.Now())
	state.gpu = captureGPU{texture: item.Frame.GPU.Texture, device: item.Frame.GPU.Device, context: item.Frame.GPU.Context, width: item.Frame.GPU.Width, height: item.Frame.GPU.Height}
	s.mu.Unlock()
	if miss {
		atomic.AddUint64(&s.counterFor(item.Index).mpoMiss, 1)
	}
}

func (s *Server) monitorLatestImage(index int, fallback capture.Frame) (width, height int, bgra []byte, seq uint64, capturedAt time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	bgra, width, height, seq, capturedAt = s.monitorStateLocked(index).latestImage()
	if len(bgra) == 0 {
		return fallback.Width, fallback.Height, fallback.BGRA, seq, capturedAt
	}
	return width, height, bgra, seq, capturedAt
}

func (s *Server) monitorPendingDirty(index int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.monitorStateLocked(index).pendingDirty
}

func (s *Server) markMonitorPendingDirty(index int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.monitorStateLocked(index).pendingDirty = true
}

func (s *Server) noteMonitorSkip(index int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.monitorStateLocked(index).noteSkip()
}

func (s *Server) monitorIdleRefreshDue(index int, now time.Time, fpsCap int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.monitorStateLocked(index).idleRefreshDueCap(now, fpsCap, flags.Current().IdleVerify)
}

func (s *Server) noteMonitorMotion(index int, dirty bool, now time.Time) {
	if !dirty {
		return
	}
	s.mu.Lock()
	if s.lastMotionAt == nil {
		s.lastMotionAt = map[int]time.Time{}
	}
	s.lastMotionAt[index] = now
	s.mu.Unlock()
}

func (s *Server) monitorLastMotion(index int) time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lastMotionAt == nil {
		return time.Time{}
	}
	return s.lastMotionAt[index]
}

func (s *Server) monitorNeedsMinRefresh(index, activeIndex int, now time.Time) bool {
	activeOrPinned := index == activeIndex
	gameOnMonitor := false
	if capture.ForegroundGameActive() {
		if fg, ok := capture.ForegroundMonitorIndex(s.cap.Monitors()); ok {
			gameOnMonitor = fg == index
		} else {
			gameOnMonitor = activeOrPinned
		}
	}
	recent := RecentMotion(now, s.monitorLastMotion(index))
	if !ActiveMonitorNeedsMinRefresh(activeOrPinned, gameOnMonitor, recent) {
		return false
	}
	s.mu.Lock()
	last := time.Time{}
	if s.lastSentAt != nil {
		last = s.lastSentAt[index]
	}
	if last.IsZero() {
		last = s.monitorStateLocked(index).lastSentAt
	}
	s.mu.Unlock()
	return MinRefreshDue(now, last)
}

func (s *Server) maybeMotionStopKeyframe(index int, now time.Time) {
	s.mu.Lock()
	lastMotion := time.Time{}
	lastStop := time.Time{}
	if s.lastMotionAt != nil {
		lastMotion = s.lastMotionAt[index]
	}
	if s.lastStopKeyAt != nil {
		lastStop = s.lastStopKeyAt[index]
	}
	due := MotionStopKeyframeDue(now, lastMotion, lastStop)
	if due {
		if s.lastStopKeyAt == nil {
			s.lastStopKeyAt = map[int]time.Time{}
		}
		s.lastStopKeyAt[index] = now
	}
	s.mu.Unlock()
	if due {
		s.requestMonitorKeyframeReason(index, "motion-stop")
	}
}

func (s *Server) monitorEncodeDue(index int, now time.Time, fps int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.monitorStateLocked(index).encodeDue(now, fps)
}

func (s *Server) monitorIdleNow(index int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.monitorStateLocked(index).idleNow()
}

func (s *Server) currentActiveMonitor() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.currentActiveMonitorLocked()
}

func (s *Server) resolvePriorityIndex(monitorID string, index *int) *int {
	if monitorID == "" || s.cap == nil {
		return index
	}
	for i, mon := range s.cap.Monitors() {
		if mon.ID == monitorID {
			resolved := i
			return &resolved
		}
	}
	return index
}

func (s *Server) applyViewerPriority(writer *packetWriter, index *int, mode string) {
	s.mu.Lock()
	if !flags.Current().ViewerPriority {
		s.viewerPrioritySet = false
		s.viewerPriorityMode = "auto"
	} else if index == nil {
		s.viewerPrioritySet = false
		if mode == "" {
			mode = "auto"
		}
		s.viewerPriorityMode = mode
	} else {
		s.viewerPriority = *index
		s.viewerPrioritySet = true
		if mode == "" {
			mode = "follow"
		}
		s.viewerPriorityMode = mode
	}
	s.mu.Unlock()
	s.publishActiveState(writer)
}

func (s *Server) observeCPUBackoff(now time.Time, priority int) bool {
	if !flags.Current().CPUBackoff {
		s.mu.Lock()
		s.cpuBackoff = CPUBackoff{}
		s.cpuBackoffOn = false
		s.mu.Unlock()
		return false
	}
	s.mu.Lock()
	due := s.lastBackoffAt.IsZero() || now.Sub(s.lastBackoffAt) >= time.Second
	if due {
		s.lastBackoffAt = now
	}
	s.mu.Unlock()
	if due {
		load := hoststats.SampleLoad()
		cpu := 0.0
		if load.CPUPercent != nil {
			cpu = *load.CPUPercent
		}
		s.mu.Lock()
		active, changed := s.cpuBackoff.Observe(cpu, now)
		s.cpuBackoffOn = active
		s.lastBackoffCPU = cpu
		s.mu.Unlock()
		if changed {
			if active {
				diag.Printf("cpu backoff on hostCPU=%.1f priority=%d nonPriorityCap=%d", cpu, priority, CPUBackoffFPS)
			} else {
				diag.Printf("cpu backoff off hostCPU=%.1f", cpu)
			}
		}
	}
	s.mu.Lock()
	on := s.cpuBackoffOn
	s.mu.Unlock()
	return on
}

func (s *Server) gameLoadActive() bool {
	on := s.cpuBackoffActive() || capture.ForegroundGameActive()
	s.mu.Lock()
	changed := on != s.gameLoadLogged || !s.gameLoadSeen
	s.gameLoadLogged = on
	s.gameLoadSeen = true
	s.mu.Unlock()
	if changed {
		if on {
			diag.Printf("game-cap on")
		} else {
			diag.Printf("game-cap off")
		}
	}
	return on
}

func encoderIsSoftware(encoder encode.Encoder) bool {
	path := encode.EncoderPath(encoder)
	return path == "SW" || path == "software"
}

func (s *Server) observeActiveMonitor(writer *packetWriter) {
	var index int
	var ok bool
	if reporter, has := s.cap.(interface{ CursorMonitorIndex() (int, bool) }); has {
		index, ok = reporter.CursorMonitorIndex()
	} else {
		index, ok = capture.CursorMonitorIndex(s.cap.Monitors())
	}
	s.mu.Lock()
	host := s.hostActive
	s.mu.Unlock()
	index, ok = capture.ResolveCursorMonitor(index, ok, host)
	if !ok {
		return
	}
	s.mu.Lock()
	if s.activeTrack == nil {
		s.activeTrack = capture.NewActiveMonitorTracker()
	}
	active, _ := s.activeTrack.Observe(index, time.Now())
	s.hostActive = active
	s.mu.Unlock()
	s.publishActiveState(writer)
}

func (s *Server) setMonitorFPSCap(index, cap int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fpsCap == nil {
		s.fpsCap = map[int]int{}
	}
	s.fpsCap[index] = cap
}

func (s *Server) setMonitorIdle(index int, idle bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.idleMon == nil {
		s.idleMon = map[int]bool{}
	}
	s.idleMon[index] = idle
}

func (s *Server) monitorFPSCapValue(index int) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fpsCap == nil {
		return 0
	}
	return s.fpsCap[index]
}

func (s *Server) monitorIdleValue(index int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.idleMon[index]
}

func (s *Server) activeMonitorPtr() *int {
	s.mu.Lock()
	defer s.mu.Unlock()
	value := s.currentActiveMonitorLocked()
	return &value
}

func (s *Server) fpsCapMap() map[string]int {
	var monitors []protocol.Monitor
	if s.cap != nil {
		monitors = s.cap.Monitors()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]int{}
	for index, cap := range s.fpsCap {
		out[itoa(index)] = cap
	}
	for index, mon := range monitors {
		if cap, ok := s.fpsCap[index]; ok && mon.ID != "" {
			out[mon.ID] = cap
		}
	}
	return out
}

func (s *Server) idleMap() map[string]bool {
	var monitors []protocol.Monitor
	if s.cap != nil {
		monitors = s.cap.Monitors()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]bool{}
	for index, idle := range s.idleMon {
		out[itoa(index)] = idle
	}
	for index, mon := range monitors {
		if idle, ok := s.idleMon[index]; ok && mon.ID != "" {
			out[mon.ID] = idle
		}
	}
	return out
}

func (s *Server) publishActiveState(writer *packetWriter) {
	if writer == nil {
		return
	}
	s.mu.Lock()
	active := s.currentActiveMonitorLocked()
	fpsKey := fingerprintIntMap(s.fpsCap)
	idleKey := fingerprintBoolMap(s.idleMon)
	changed := active != s.lastActive || fpsKey != s.lastFPSCap || idleKey != s.lastIdle
	if changed {
		s.lastActive = active
		s.lastFPSCap = fpsKey
		s.lastIdle = idleKey
	}
	s.mu.Unlock()
	if !changed {
		return
	}
	writer.sendJSON(protocol.Message{
		Type:          "active",
		ActiveMonitor: s.activeMonitorPtr(),
		FPSCap:        s.fpsCapMap(),
		Idle:          s.idleMap(),
	})
}

func fingerprintIntMap(values map[int]int) string {
	if len(values) == 0 {
		return ""
	}
	keys := make([]int, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	for i := 0; i < len(keys); i++ {
		for j := i + 1; j < len(keys); j++ {
			if keys[j] < keys[i] {
				keys[i], keys[j] = keys[j], keys[i]
			}
		}
	}
	out := ""
	for _, key := range keys {
		out += itoa(key) + "=" + itoa(values[key]) + ";"
	}
	return out
}

func fingerprintBoolMap(values map[int]bool) string {
	if len(values) == 0 {
		return ""
	}
	keys := make([]int, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	for i := 0; i < len(keys); i++ {
		for j := i + 1; j < len(keys); j++ {
			if keys[j] < keys[i] {
				keys[i], keys[j] = keys[j], keys[i]
			}
		}
	}
	out := ""
	for _, key := range keys {
		flag := "0"
		if values[key] {
			flag = "1"
		}
		out += itoa(key) + "=" + flag + ";"
	}
	return out
}

func (s *Server) monitorNeedsKeyframe(index int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.monitorStateLocked(index)
	return !state.keyframeSent
}

func (s *Server) setMonitorActive(index int, active bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.activeMon == nil {
		s.activeMon = map[int]bool{}
	}
	s.activeMon[index] = active
}

func (s *Server) resetViewerSendState() {
	s.mu.Lock()
	s.sentMonitor = map[int]bool{}
	s.forceKeys = map[int]bool{}
	s.sendState = map[int]*monitorSendState{}
	s.lastKeyAt = map[int]time.Time{}
	s.mu.Unlock()
}

func (s *Server) resetMonitorEncoders() {
	s.mu.Lock()
	extras := s.encoders
	s.encoders = map[int]encode.Encoder{}
	s.sentMonitor = map[int]bool{}
	s.forceKeys = map[int]bool{}
	s.sendState = map[int]*monitorSendState{}
	s.lastKeyAt = map[int]time.Time{}
	s.mu.Unlock()
	for _, enc := range extras {
		if enc != nil {
			encode.ResetFallback(enc)
			enc.RequestKeyframe()
		}
	}
}

func (s *Server) pumpAudio(writer *packetWriter, done <-chan struct{}) {
	raiseAudioThreadPriority()
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	gate := audio.AudioSendGate{}
	encoder := audio.NewADPCMEncoder()
	var desktopClock audio.TrackClock
	var micClock audio.TrackClock
	var desktopFrames uint64
	var micFrames uint64
	lastRate := audio.CanonicalRate
	var sentWindow int
	windowAt := time.Now()
	lastAudioLog := time.Now()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			snap := s.mixer.Snapshot()
			s.audio.SetMicBoost(snap.MicBoost)
			s.audio.SetVoiceFX(snap.MicAGC, snap.AutoDuck)
			s.audio.SetVoiceIsolation(snap.VoiceIsolation)
			s.audio.SetVoiceIsolationMode(snap.IsolationMode)
			s.audio.SetNoiseAwareAGC(snap.NoiseAwareAGC)
			rate := audio.CanonicalRate
			s.mu.Lock()
			low := s.opt.LowData
			s.mu.Unlock()
			if low {
				rate = 24000
			}
			if rate != lastRate {
				encoder.Reset()
				desktopClock = audio.TrackClock{}
				micClock = audio.TrackClock{}
				lastRate = rate
			}
			stats := captureStatsOf(s.audio)
			// Default is the v1.24.22 mixed path. ReadSplitChunks drains the same
			// WASAPI FIFOs, so the two readers must never run in the same tick.
			{
				chunks := readAudioChunks(s.audio, snap.CaptureMic, snap.MicDevice, snap.MicVolume, snap.Master, snap.Muted)
				desktopPeak, micPeak := s.audio.Peaks()
				s.mixer.SetPeaks(desktopPeak, micPeak)
				for _, pcm := range chunks {
					if flags.Current().AudioLimiter {
						if s.limiter == nil {
							s.limiter = audio.NewLimiter()
						}
						pcm = s.limiter.Apply(pcm)
					}
					if low {
						pcm = audio.DownsampleStereo(pcm)
					}
					need := rate / 50 * audio.CanonicalChannels
					if len(pcm) < need {
						padded := make([]int16, need)
						copy(padded, pcm)
						pcm = padded
					}
					send, keepalive := gate.ShouldSend(pcm, snap.Muted, snap.CaptureMic)
					if !send {
						if stats != nil {
							stats.SuppressedPackets.Add(1)
						}
						continue
					}
					if keepalive {
						pcm = audio.SilentPCM(pcm)
					}
					desktopClock.Advance(len(pcm) / audio.CanonicalChannels)
					writer.sendAudioADPCM(encoder.Encode(rate, audio.CanonicalChannels, pcm))
					desktopFrames++
					sentWindow++
					if stats != nil {
						stats.SentPackets.Add(1)
					}
				}
			}
			if time.Since(windowAt) >= time.Second {
				s.mixer.SetAudioSentPps(sentWindow)
				sentWindow = 0
				windowAt = time.Now()
			}
			if time.Since(lastAudioLog) >= 10*time.Second {
				lastAudioLog = time.Now()
				drops, micDrops := uint64(0), uint64(0)
				if writer != nil {
					drops, _, _, _ = writer.AudioStats()
					micDrops = writer.MicDrops()
					if stats != nil {
						stats.QueueDrops.Store(drops)
					}
				}
				path := "mixed"
				micUnder, deskUnder := uint64(0), uint64(0)
				if stats != nil {
					micUnder = stats.MicUnderruns.Load()
					deskUnder = stats.DesktopUnderruns.Load()
					diag.Printf("%s sentPps=%d", stats.Line(), s.mixer.Snapshot().AudioSentPps)
				}
				diag.Printf("[audio] path=%s rate=%d desktopFrames=%d micFrames=%d desktopTs=%d micTs=%d queueDrop=%d micDrop=%d micUnderrun=%d deskUnderrun=%d noiseAware=%v",
					path, rate, desktopFrames, micFrames, desktopClock.Samples(), micClock.Samples(), drops, micDrops, micUnder, deskUnder, snap.NoiseAwareAGC)
			}
		}
	}
}

func prepareMicPCM(pcm []int16, rate int, low bool, limiter **audio.Limiter) []int16 {
	if flags.Current().AudioLimiter {
		if *limiter == nil {
			*limiter = audio.NewLimiter()
		}
		pcm = (*limiter).Apply(pcm)
	}
	if low {
		pcm = audio.DownsampleStereo(pcm)
	}
	need := rate / 50 * audio.CanonicalChannels
	if len(pcm) < need {
		padded := make([]int16, need)
		copy(padded, pcm)
		pcm = padded
	}
	return pcm
}

func prepareAudioPCM(pcm []int16, rate int, low bool, s *Server) []int16 {
	if flags.Current().AudioLimiter {
		if s.limiter == nil {
			s.limiter = audio.NewLimiter()
		}
		pcm = s.limiter.Apply(pcm)
	}
	if low {
		pcm = audio.DownsampleStereo(pcm)
	}
	need := rate / 50 * audio.CanonicalChannels
	if len(pcm) < need {
		padded := make([]int16, need)
		copy(padded, pcm)
		pcm = padded
	}
	return pcm
}

func readSplitChunks(capturer audio.Capturer, captureMic bool, micDevice string, micVolume int, master int, muted bool) []audio.SplitChunk {
	reader, ok := capturer.(audio.SplitChunkReader)
	if !ok {
		return nil
	}
	chunks, err := reader.ReadSplitChunks(captureMic, micDevice, micVolume, master, muted)
	if err != nil || len(chunks) == 0 {
		return []audio.SplitChunk{{}}
	}
	return chunks
}

func readAudioChunks(capturer audio.Capturer, captureMic bool, micDevice string, micVolume int, master int, muted bool) [][]int16 {
	if reader, ok := capturer.(audio.ChunkReader); ok {
		chunks, err := reader.ReadPCMChunks(captureMic, micDevice, micVolume, master, muted)
		if err != nil || len(chunks) == 0 {
			return [][]int16{nil}
		}
		return chunks
	}
	pcm, err := capturer.ReadPCM(captureMic, micDevice, micVolume, master, muted)
	if err != nil {
		pcm = nil
	}
	return [][]int16{pcm}
}

func captureStatsOf(capturer audio.Capturer) *audio.CaptureStats {
	if reporter, ok := capturer.(audio.CaptureStatsReporter); ok {
		return reporter.CaptureStats()
	}
	return nil
}

func (s *Server) pumpMixer(writer *packetWriter, done <-chan struct{}) {
	refresh := time.NewTicker(1 * time.Second)
	defer refresh.Stop()
	for {
		select {
		case <-done:
			return
		case <-refresh.C:
			s.refreshMixer()
			s.writeMixerIfChanged(writer)
			reason := ""
			if reporter, ok := s.enc.(encode.ReasonReporter); ok {
				reason = reporter.Reason()
			}
			codecKey := s.Codec() + "|" + reason
			s.mu.Lock()
			changed := codecKey != s.lastCodec
			if changed {
				s.lastCodec = codecKey
			}
			s.mu.Unlock()
			if changed {
				writer.sendJSON(protocol.Message{Type: "codec", Codec: s.Codec(), Reason: reason, EncodePath: s.EncodePath(), CapturePath: s.CapturePath(), StreamerVersion: version.Number, StreamerHash: version.ShortHash(), MonitorPaths: s.monitorPathMap(), ActiveMonitor: s.activeMonitorPtr(), FPSCap: s.fpsCapMap(), Idle: s.idleMap()})
			}
		}
	}
}

func (s *Server) pumpHeartbeat(writer *packetWriter, done <-chan struct{}) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			locked := SessionLocked()
			msg := protocol.Message{Type: "pong", Locked: &locked, CapturePath: s.CapturePath()}
			if flags.Current().StageDiag || flags.Current().MonitorStats {
				s.attachDiag(&msg)
			} else {
				s.attachPriority(&msg)
			}
			writer.sendJSON(msg)
		}
	}
}

func (s *Server) refreshMixer() {
	sessions, mics, err := s.audio.Refresh()
	if err != nil {
		return
	}
	s.mixer.ReplaceDevices(sessions, mics, s.audio.Outputs())
	s.mixer.SetDetectedMic(s.audio.DetectedMic())
}

func (s *Server) writeMixerIfChanged(writer *packetWriter) {
	fp := mixer.Fingerprint(s.mixer.Snapshot())
	s.mu.Lock()
	unchanged := fp == s.lastMixer
	if !unchanged {
		s.lastMixer = fp
	}
	s.mu.Unlock()
	if unchanged {
		return
	}
	s.writeMixer(writer)
}

func (s *Server) writeMixer(writer *packetWriter) {
	s.mu.Lock()
	s.lastMixer = mixer.Fingerprint(s.mixer.Snapshot())
	s.mu.Unlock()
	snap := s.mixer.Snapshot()
	sessions := make([]protocol.AudioSession, 0, len(snap.Sessions))
	for _, item := range snap.Sessions {
		sessions = append(sessions, protocol.AudioSession{PID: item.PID, Name: item.Name, Volume: item.Volume, Muted: item.Muted, Output: item.Output, HidePID: mixer.IsSyntheticPID(item.PID), Exe: item.Exe, AttachError: item.AttachError})
	}
	mics := make([]protocol.MicDevice, 0, len(snap.Mics))
	for _, item := range snap.Mics {
		mics = append(mics, protocol.MicDevice{ID: item.ID, Name: item.Name})
	}
	outputs := make([]protocol.MicDevice, 0, len(snap.Outputs))
	for _, item := range snap.Outputs {
		outputs = append(outputs, protocol.MicDevice{ID: item.ID, Name: item.Name})
	}
	master := snap.Master
	muted := snap.Muted
	agc := snap.MicAGC
	duck := snap.AutoDuck
	iso := snap.VoiceIsolation
	splitMic := snap.SeparateMic
	noiseAware := snap.NoiseAwareAGC
	rnn := audio.RNNoiseAvailable()
	micChannels := 0
	if stats := captureStatsOf(s.audio); stats != nil {
		micChannels = stats.RawMicChannels()
	}
	micArray := audio.MicArrayExposed(micChannels)
	writer.sendJSON(protocol.Message{
		Type:               "mixer",
		Sessions:           sessions,
		Mics:               mics,
		Outputs:            outputs,
		CaptureMic:         snap.CaptureMic,
		MicVolume:          snap.MicVolume,
		MicDevice:          snap.MicDevice,
		MicBoost:           snap.MicBoost,
		MicAGC:             &agc,
		AutoDuck:           &duck,
		VoiceIsolation:     &iso,
		VoiceIsolationMode: snap.IsolationMode,
		SeparateMic:        &splitMic,
		NoiseAwareAGC:      &noiseAware,
		RNNoiseAvailable:   &rnn,
		DetectedMic:        snap.DetectedMic,
		MicRawChannels:     micChannels,
		MicArray:           &micArray,
		OutputDevice:       snap.OutputDevice,
		Master:             &master,
		Muted:              &muted,
		MicOn:              micOnPtr(s.micCapturing()),
		MicAck:             s.micAckFlag(),
		DesktopPeak:        snap.DesktopPeak,
		MicPeak:            snap.MicPeak,
		MicPeakDb:          audio.PeakDb(snap.MicPeak),
		MicGainDb:          audio.MicGainDb(snap.MicVolume, snap.MicBoost),
		AudioSentPps:       snap.AudioSentPps,
		Error:              snap.Error,
	})
}

func (s *Server) writeMixerAck(writer *packetWriter) {
	s.mu.Lock()
	s.micAck = true
	s.mu.Unlock()
	s.writeMixer(writer)
	s.mu.Lock()
	s.micAck = false
	s.mu.Unlock()
}

func (s *Server) micAckFlag() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.micAck
}

func (s *Server) micCapturing() bool {
	if reporter, ok := s.audio.(interface{ MicCapturing() bool }); ok {
		return reporter.MicCapturing()
	}
	return s.mixer.Snapshot().CaptureMic
}

func micOnPtr(on bool) *bool { return &on }

func (s *Server) reportMixerError(writer *packetWriter, op string, err error) {
	diag.Errorf("%s failed: %v", op, err)
	s.mixer.SetError(err.Error())
	writer.sendJSON(protocol.Message{Type: "mixer-error", Error: err.Error()})
	s.writeMixer(writer)
}

func (s *Server) Codec() string {
	if s.enc != nil {
		return s.enc.Codec()
	}
	return "jpeg"
}

func (s *Server) EncodePath() string {
	s.mu.Lock()
	encoders := make([]encode.Encoder, 0, len(s.encoders)+1)
	if s.enc != nil {
		encoders = append(encoders, s.enc)
	}
	for _, enc := range s.encoders {
		if enc != nil {
			encoders = append(encoders, enc)
		}
	}
	s.mu.Unlock()
	software := false
	path := ""
	for _, enc := range encoders {
		got := encode.EncoderPath(enc)
		if got == "SW" || got == "software" {
			software = true
		}
		if path == "" && got != "" && got != encode.PendingPath {
			path = got
		}
	}
	if software {
		return "SW"
	}
	if path != "" {
		return path
	}
	return encode.PendingPath
}

func (s *Server) monitorPathMap() map[string]string {
	var monitors []protocol.Monitor
	if s.cap != nil {
		monitors = s.cap.Monitors()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]string{}
	if s.enc != nil {
		path := encode.EncoderPath(s.enc)
		if path == "" || path == encode.PendingPath {
			path = encode.TilePath(s.enc)
		}
		if path == "" {
			path = encode.PendingPath
		}
		out["0"] = path
	}
	for index, enc := range s.encoders {
		if enc == nil {
			continue
		}
		path := encode.EncoderPath(enc)
		if path == "" || path == encode.PendingPath {
			path = encode.TilePath(enc)
		}
		if path == "" {
			path = encode.PendingPath
		}
		out[itoa(index)] = path
	}
	for index, mon := range monitors {
		if path, ok := out[itoa(index)]; ok && mon.ID != "" {
			out[mon.ID] = path
		}
	}
	return out
}

func parseMonitorKey(key string) (int, bool) {
	n := 0
	if key == "" {
		return 0, false
	}
	for _, ch := range key {
		if ch < '0' || ch > '9' {
			return 0, false
		}
		n = n*10 + int(ch-'0')
	}
	return n, true
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [12]byte
	i := len(buf)
	neg := n < 0
	if neg {
		n = -n
	}
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func (s *Server) CapturePath() string {
	if reporter, ok := s.cap.(interface{ Path() string }); ok {
		return reporter.Path()
	}
	return ""
}

func (s *Server) Close() {
	s.mu.Lock()
	s.closed = true
	if s.memDone != nil {
		close(s.memDone)
		s.memDone = nil
	}
	s.mu.Unlock()
	s.disarmIdleWatch()
	s.enc.Close()
	if s.jpeg != nil {
		s.jpeg.Close()
	}
	s.mu.Lock()
	extras := s.encoders
	s.encoders = nil
	s.mu.Unlock()
	for _, enc := range extras {
		if enc != nil {
			enc.Close()
		}
	}
	s.audio.Close()
	s.cap.Close()
}

func (s *Server) armIdleWatch() {
	if s.opt.IdleTimeout <= 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.active != nil {
		return
	}
	if s.idleTimer != nil {
		s.idleTimer.Stop()
	}
	timeout := s.opt.IdleTimeout
	s.idleTimer = time.AfterFunc(timeout, func() {
		s.mu.Lock()
		idle := !s.closed && s.active == nil
		s.mu.Unlock()
		if !idle {
			return
		}
		diag.Printf("idle timeout reached, exiting")
		if s.idleExit != nil {
			s.idleExit()
			return
		}
		os.Exit(0)
	})
}

func (s *Server) disarmIdleWatch() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.idleTimer != nil {
		s.idleTimer.Stop()
		s.idleTimer = nil
	}
}

func featureFlagMap() map[string]bool {
	cur := flags.Current()
	return map[string]bool{
		"audioJitter":       cur.AudioJitter,
		"audioLimiter":      cur.AudioLimiter,
		"mixerSessions":     cur.MixerSessions,
		"hiddenTab":         cur.HiddenTab,
		"activeMonitor":     cur.ActiveMonitor,
		"monitorStats":      cur.MonitorStats,
		"gpuConvert":        cur.GPUConvert,
		"stageDiag":         cur.StageDiag,
		"viewerLayout":      cur.ViewerLayout,
		"keepSession":       cur.KeepSession,
		"idleVerify":        cur.IdleVerify,
		"viewerPriority":    cur.ViewerPriority,
		"cpuBackoff":        cur.CPUBackoff,
		"parallelMonitors":  cur.ParallelMonitors,
		"zeroCopy":          cur.ZeroCopy,
		"crossAdapterShare": cur.CrossAdapterShare,
	}
}

func (s *Server) monitorSentRecently(index int, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lastSentAt == nil {
		return false
	}
	last := s.lastSentAt[index]
	return !last.IsZero() && now.Sub(last) < sentIdleWindow
}

func (s *Server) noteCaptureNs(captureNs int64) {
	s.mu.Lock()
	s.lastCaptureNs = captureNs
	s.mu.Unlock()
}

func (s *Server) noteMonitorCaptureWait(index int, waitNs int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.captureWaitNs == nil {
		s.captureWaitNs = map[int]int64{}
	}
	s.captureWaitNs[index] = waitNs
}

func (s *Server) monitorCaptureWaitNs(index int) int64 {
	if s.captureWaitNs == nil {
		return 0
	}
	return s.captureWaitNs[index]
}

func (s *Server) noteMonitorCaptureNs(index int, captureNs int64) {
	s.mu.Lock()
	if s.captureNs == nil {
		s.captureNs = map[int]int64{}
	}
	s.captureNs[index] = captureNs
	s.lastCaptureNs = captureNs
	s.mu.Unlock()
}

func (s *Server) monitorCaptureNs(index int) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.captureNs != nil {
		if ns, ok := s.captureNs[index]; ok {
			return ns
		}
	}
	return s.lastCaptureNs
}

func (s *Server) noteMonitorSentStats(index, bytes int, encodeNs, convertNs, shareNs int64, encoder encode.Encoder, captureNs, sendNs int64) {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lastSentAt == nil {
		s.lastSentAt = map[int]time.Time{}
	}
	if s.sentWindow == nil {
		s.sentWindow = map[int]int{}
	}
	if s.sentBytesWin == nil {
		s.sentBytesWin = map[int]int{}
	}
	if s.stages == nil {
		s.stages = map[int]*rollingStage{}
	}
	s.lastSentAt[index] = now
	s.sentWindow[index]++
	s.sentBytesWin[index] += bytes
	stage := s.stages[index]
	if stage == nil {
		stage = &rollingStage{}
		s.stages[index] = stage
	}
	stage.add(now, StageSample{
		Encoded:       true,
		Sent:          true,
		Bytes:         bytes,
		CaptureNs:     captureNs,
		CaptureWaitNs: s.monitorCaptureWaitNs(index),
		ConvertNs:     convertNs,
		ShareNs:       shareNs,
		EncodeNs:      encodeNs,
		SendWaitNs:    sendNs,
		Convert:       encode.EncoderConvertPath(encoder),
		Encoder:       encode.TilePath(encoder),
		Captured:      true,
	})
}

func (s *Server) attachDiag(msg *protocol.Message) {
	if msg == nil {
		return
	}
	msg.CapturePath = s.CapturePath()
	var monitors []protocol.Monitor
	if s.cap != nil {
		monitors = s.cap.Monitors()
	}
	now := time.Now()
	s.mu.Lock()
	elapsed := now.Sub(s.statsAt)
	if elapsed <= 0 {
		elapsed = time.Second
	}
	stats := map[string]any{}
	diagMap := map[string]any{}
	var sentFPS float64
	software := false
	for index, stage := range s.stages {
		snap := stage.snapshot(now)
		fps, kbps, idle := SentMonitorStats(s.sentWindow[index], s.sentBytesWin[index], elapsed, s.lastSentAt[index], now)
		if flags.Current().MonitorStats {
			// The 1s send window is cleared by this heartbeat. If it is empty
			// while the rolling stage still has frames this encoder sent, keep
			// that rate so the tile does not report 0 FPS during fallback.
			if s.sentWindow[index] == 0 && snap.Sent > 0 {
				fps = snap.FPS
				kbps = snap.BitrateKbps
				idle = false
			}
			snap.FPS = fps
			snap.BitrateKbps = kbps
			snap.Idle = idle
			if !idle {
				s.idleMon[index] = false
			}
		}
		key := itoa(index)
		row := map[string]any{
			"fps": snap.FPS, "bitrateKbps": snap.BitrateKbps, "idle": snap.Idle,
			"encoder": snap.Encoder, "convertPath": snap.ConvertPath,
			"fallbackReason": s.fallbackReason[index], "shareMs": snap.ShareMs,
			"adapterVendor": s.monitorVendor[index],
			"targetKbps":    s.targetKbps[index],
		}
		stats[key] = row
		if index >= 0 && index < len(monitors) && monitors[index].ID != "" {
			stats[monitors[index].ID] = row
		}
		diagMap[key] = snap
		sentFPS += snap.FPS
		if snap.Encoder == "SW" || snap.Encoder == "software" {
			software = true
			if s.fallbackReason[index] == "" {
				s.fallbackReason[index] = "software encoder active"
			}
		}
	}
	s.sentWindow = map[int]int{}
	s.sentBytesWin = map[int]int{}
	s.statsAt = now
	targetSum := 0
	for _, kbps := range s.targetKbps {
		targetSum += kbps
	}
	abrScale := s.abrScale
	abrState := s.abrState
	s.mu.Unlock()
	msg.TargetKbps = targetSum
	msg.BitrateScale = abrScale
	if msg.BitrateScale <= 0 {
		msg.BitrateScale = 1
	}
	msg.AbrState = abrState
	if msg.AbrState == "" {
		msg.AbrState = "steady"
	}
	s.mu.Lock()
	if s.lastHostAt.IsZero() || time.Since(s.lastHostAt) >= 3*time.Second {
		s.mu.Unlock()
		load := hoststats.SampleLoad()
		s.mu.Lock()
		s.lastHostLoad = load
		s.lastHostAt = time.Now()
	}
	load := s.lastHostLoad
	s.mu.Unlock()
	cpu, gpu := 0.0, 0.0
	if load.CPUPercent != nil {
		cpu = *load.CPUPercent
	}
	if load.GPUPercent != nil {
		gpu = *load.GPUPercent
	}
	s.mu.Lock()
	viewerFPS := s.viewerFPS
	if viewerFPS <= 0 {
		viewerFPS = sentFPS
	}
	snaps := make([]StageWindow, 0, len(diagMap))
	tileSnaps := map[int]StageWindow{}
	tileCaps := map[int]int{}
	for key, raw := range diagMap {
		snap, ok := raw.(StageWindow)
		if !ok {
			continue
		}
		if index, ok := parseMonitorKey(key); ok && s.idleMon[index] {
			snap.Idle = true
		}
		snaps = append(snaps, snap)
		if index, ok := parseMonitorKey(key); ok {
			tileSnaps[index] = snap
			tileCaps[index] = s.fpsCap[index]
		}
	}
	priority := s.currentActiveMonitorLocked()
	rttMs := s.viewerRTTMs
	networkRTT := s.networkRTTMs
	decodeMs := s.viewerDecodeMs
	dropped := s.viewerDropped
	sessionFPS := s.opt.FPS
	s.mu.Unlock()
	streamerMs := 0.0
	activeStages := 0
	for _, snap := range snaps {
		if snap.Idle {
			continue
		}
		streamerMs += StreamerWorkMs(snap.CaptureMs, snap.CaptureWaitMs, snap.ConvertMs, snap.EncodeMs)
		activeStages++
	}
	if activeStages > 0 {
		streamerMs /= float64(activeStages)
	}
	tileFPS, tileCap, tileOK := PriorityTileRate(tileSnaps, tileCaps, priority, sessionFPS)
	if tileOK {
		viewerFPS = tileFPS
	} else {
		tileFPS = viewerFPS
		tileCap = float64(sessionFPS)
	}
	targetFPS := float64(sessionFPS)
	if tileCap > 0 {
		targetFPS = tileCap
	}
	verdict := VerdictForMonitors(snaps, SlowedByInput{
		RTTMs:          networkRTT,
		NetworkRTTMs:   networkRTT,
		StreamRTTMs:    rttMs,
		HostCPU:        cpu,
		HostGPU:        gpu,
		ViewerFPS:      viewerFPS,
		TargetFPS:      targetFPS,
		SoftwareEncode: software,
		StreamerMs:     streamerMs,
		ViewerDecodeMs: decodeMs,
		ViewerDropped:  dropped,
	})
	verdict = s.pipelineHold.Apply(time.Now(), verdict, tileFPS, tileCap)
	if flags.Current().MonitorStats {
		msg.MonitorStats = stats
		msg.Idle = s.idleMap()
	}
	if flags.Current().StageDiag {
		msg.StageDiag = diagMap
		msg.SlowBy = verdict
		if verdict != s.lastVerdict {
			diag.Printf("slowed by %s cpu=%.0f gpu=%.0f", verdict, cpu, gpu)
			s.lastVerdict = verdict
		}
	}
	s.attachPriority(msg)
	if flags.Current().AudioJitter {
		if counter, ok := s.audio.(audio.AudioCounter); ok {
			underruns, concealed, bufferMs := counter.AudioCounters()
			msg.AudioUnderruns = underruns
			msg.AudioConcealed = concealed
			msg.AudioBufferMs = bufferMs
		}
	}
}

func (s *Server) attachPriority(msg *protocol.Message) {
	if msg == nil {
		return
	}
	s.mu.Lock()
	mode := s.viewerPriorityMode
	if mode == "" {
		if s.viewerPrioritySet {
			mode = "follow"
		} else {
			mode = "auto"
		}
	}
	index := s.currentActiveMonitorLocked()
	s.mu.Unlock()
	msg.PriorityMode = mode
	msg.PriorityMonitor = &index
	msg.ActiveMonitor = &index
}

func viewerReadIdleTimeout() time.Duration {
	if flags.Current().HiddenTab {
		return 15 * time.Minute
	}
	return 40 * time.Second
}
