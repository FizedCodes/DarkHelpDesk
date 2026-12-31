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
	opt          Options
	cap          capture.Capturer
	enc          encode.Encoder
	audio        audio.Capturer
	input        input.Injector
	mixer        *mixer.State
	jpeg         encode.Encoder
	forceJPEG    bool
	encoders     map[int]encode.Encoder
	boundAdapter map[int]uint64
	forceKeys    map[int]bool
	sentMonitor  map[int]bool
	activeMon    map[int]bool
	sendState    map[int]*monitorSendState
	lastKeyAt    map[int]time.Time
	counters     map[int]*monitorCounters
	fairness     *FairnessController
	jpegSentAt   map[int]time.Time
	cpuConvert   map[int]bool
	appliedRate  map[int]appliedEncodeRate
	lastCountLog time.Time
	mu           sync.Mutex
	writeMu      sync.Mutex
	running      bool
	active       net.Conn
	activeWriter *packetWriter
	nextConn     uint64
	lastMixer    string
	lastCodec    string
	idleTimer    *time.Timer
	idleExit     func()
	closed       bool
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
	enc := encode.Open()
	_ = aud.SetOutput("auto")
	_ = aud.SetMicDevice("auto")
	mix := mixer.New()
	diag.Printf("session ready codec=%s output=auto mic=auto captureMic=%v", enc.Codec(), mix.Snapshot().CaptureMic)
	return &Server{
		opt:          opt,
		cap:          cap,
		enc:          enc,
		jpeg:         encode.JPEG(),
		audio:        aud,
		input:        input.Open(),
		mixer:        mix,
		encoders:     map[int]encode.Encoder{},
		boundAdapter: map[int]uint64{},
		forceKeys:    map[int]bool{},
		sentMonitor:  map[int]bool{},
		activeMon:    map[int]bool{},
		sendState:    map[int]*monitorSendState{},
		lastKeyAt:    map[int]time.Time{},
		counters:     map[int]*monitorCounters{},
		fairness:     NewFairnessController(1_500_000, time.Second),
		jpegSentAt:   map[int]time.Time{},
		cpuConvert:   map[int]bool{},
		appliedRate:  map[int]appliedEncodeRate{},
		idleExit:     func() { os.Exit(0) },
	}, nil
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
	_ = conn.SetReadDeadline(time.Now().Add(250 * time.Millisecond))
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
		}
	}
	s.mu.Unlock()
	for index, item := range snapshot {
		diag.Printf("video mon=%d captured=%d encoded=%d sent=%d dropped=%d bytes=%d skipCongest=%d skipIdle=%d skipReplace=%d idleRefresh=%d", index, item.captured, item.encoded, item.sent, item.dropped, item.bytes, item.skipCongest, item.skipIdle, item.skipReplace, item.idleRefresh)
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

	const viewerReadIdle = 40 * time.Second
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
		if msg.Monitor != "" && msg.Monitor != s.opt.Monitor {
			s.opt.Monitor = msg.Monitor
			changed = true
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
		if msg.Quality > 0 {
			if msg.Quality != s.opt.Quality {
				changed = true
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
		s.mu.Unlock()
		if changed {
			encode.ResetFallback(s.enc)
			s.resetMonitorEncoders()
			s.mu.Lock()
			s.forceJPEG = false
			s.mu.Unlock()
		}
		s.requestAllKeyframes()
	case "ping":
		writer.sendJSON(protocol.Message{Type: "pong"})
	case "stats":
		body, _ := json.Marshal(hoststats.SampleLoad())
		writer.sendJSON(protocol.Message{Type: "stats", Body: string(body)})
	case "processes":
		body, _ := json.Marshal(hoststats.SampleProcesses())
		writer.sendJSON(protocol.Message{Type: "processes", Body: string(body)})
	case "keyframe":
		if msg.MonitorIndex != nil {
			s.requestMonitorKeyframe(*msg.MonitorIndex)
		} else {
			s.requestAllKeyframes()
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
	case "mixer-app":
		muted := false
		if msg.Muted != nil {
			muted = *msg.Muted
		}
		if err := s.audio.SetApp(msg.PID, msg.Volume, muted); err != nil {
			s.reportMixerError(writer, "app volume", err)
			return
		}
		s.mixer.ClearError()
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
			if deviceChanged {
				if err := s.audio.SetMicDevice(msg.MicDevice); err != nil {
					s.reportMixerError(writer, "mic device="+msg.MicDevice, err)
					return
				}
			}
			diag.Printf("mic closed capture=false device=%s boost=%v volume=%d", msg.MicDevice, msg.MicBoost, msg.MicVolume)
		} else if !prev.CaptureMic || deviceChanged {
			if err := s.audio.SetMicDevice(msg.MicDevice); err != nil {
				s.reportMixerError(writer, "mic switch device="+msg.MicDevice, err)
				return
			}
			diag.Printf("mic capture=%v device=%s boost=%v volume=%d", msg.CaptureMic, msg.MicDevice, msg.MicBoost, msg.MicVolume)
		}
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
		s.audio.SetMicBoost(msg.MicBoost)
		snap := s.mixer.Snapshot()
		s.audio.SetVoiceFX(snap.MicAGC, snap.AutoDuck)
		s.audio.SetVoiceIsolation(snap.VoiceIsolation)
		s.audio.SetVoiceIsolationMode(snap.IsolationMode)
	case "mixer-refresh":
		s.refreshMixer()
		s.writeMixer(writer)
	}
}

type capturedBatch struct {
	frames  []capture.MonitorFrame
	monitor string
	quality int
	lowData bool
	fps     int
	paceFPS int
}

func (s *Server) pumpMedia(writer *packetWriter, done <-chan struct{}) {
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
		quietFrames := 0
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
			paceFPS := fps
			idle := false
			if !s.singleAdapterHotPath(nil) {
				paceFPS = capture.StaticCaptureFPS(fps, quietFrames, quietFrames == 0)
				idle = paceFPS < fps
			}
			if setter, ok := s.cap.(interface{ SetFPS(int) }); ok {
				setter.SetFPS(paceFPS)
			}
			if setter, ok := s.cap.(interface{ SetIdle(bool) }); ok {
				setter.SetIdle(idle)
			}
			frames, err := s.cap.CaptureMonitors(monitor)
			dirty := false
			if err == nil {
				for _, item := range frames {
					atomic.AddUint64(&s.counterFor(item.Index).captured, 1)
					s.noteMonitorCapture(item)
					if item.Frame.Dirty {
						dirty = true
					}
					// Adapter bind happens on the encode worker so capture never waits on an encoder COM thread.
				}
				s.logCounters()
				if recovered, ok := s.cap.(interface{ Recovered() bool }); ok && recovered.Recovered() {
					s.requestAllKeyframes()
					diag.Printf("capture recovery forced keyframe")
				}
			}
			quietFrames = capture.NextQuietFrames(quietFrames, dirty)
			if dirty {
				paceFPS = fps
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
				item := capturedBatch{frames: frames, monitor: monitor, quality: slider, lowData: low, fps: encode.ClampFPS(fps), paceFPS: encode.ClampFPS(paceFPS)}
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
			waitFPS := fps
			if idle {
				waitFPS = paceFPS
			}
			if waitFPS <= 0 {
				waitFPS = fps
			}
			next = next.Add(time.Second / time.Duration(waitFPS))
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
			quality := item.quality
			if item.lowData && quality > 3 {
				quality = 3
			}
			s.mu.Lock()
			forceJPEG := s.forceJPEG
			s.mu.Unlock()
			now := time.Now()
			singleAdapter := s.singleAdapterHotPath(item.frames)
			congested := false
			if singleAdapter {
				congested = writer.IsCongested()
			}
			activity := make([]encode.MonitorActivity, len(item.frames))
			for i, mon := range item.frames {
				pending := s.keyframePending(mon.Index) || s.monitorNeedsKeyframe(mon.Index)
				dirty := mon.Frame.Dirty || s.monitorPendingDirty(mon.Index)
				idle := s.monitorIdleRefreshDue(mon.Index, now)
				encodeNow := capture.ShouldEncodeMonitorEx(dirty, s.monitorSent(mon.Index), pending, s.monitorPendingDirty(mon.Index), idle)
				activity[i] = encode.MonitorActivity{Active: encodeNow && dirty}
				s.setMonitorActive(mon.Index, activity[i].Active)
			}
			shares := encode.AllocateMonitorBitrateShares(activity)
			indexes := make([]int, 0, len(item.frames))
			for _, mon := range item.frames {
				indexes = append(indexes, mon.Index)
			}
			if s.fairness != nil && (!singleAdapter || congested) {
				s.fairness.SetShares(EqualShares(indexes))
			}
			tag := item.monitor == "" || item.monitor == "all" || len(item.frames) > 1
			// One encode goroutine, matching PR #19. Per-monitor workers plus a
			// shared capture D3D device stalled NeedInput on a single adapter.
			for i, mon := range item.frames {
				s.encodeAndSendMonitor(writer, item, mon, i, shares, tag, congested, quality, forceJPEG, now, scaleBufs, singleAdapter)
			}
		}
	}()

	wg.Wait()
}

func (s *Server) encodeAndSendMonitor(writer *packetWriter, item capturedBatch, mon capture.MonitorFrame, i int, shares []float64, tag, congested bool, quality int, forceJPEG bool, now time.Time, scaleBufs map[int][]byte, singleAdapter bool) {
	pending := s.keyframePending(mon.Index) || s.monitorNeedsKeyframe(mon.Index)
	dirty := mon.Frame.Dirty || s.monitorPendingDirty(mon.Index)
	idle := s.monitorIdleRefreshDue(mon.Index, now)
	if !capture.ShouldEncodeMonitorEx(dirty, s.monitorSent(mon.Index), pending, s.monitorPendingDirty(mon.Index), idle) {
		atomic.AddUint64(&s.counterFor(mon.Index).skipIdle, 1)
		return
	}
	monitorCongested := writer.IsMonitorCongested(mon.Index)
	if singleAdapter {
		monitorCongested = congested
	}
	if monitorCongested && !pending && s.monitorSent(mon.Index) {
		if dirty {
			s.markMonitorPendingDirty(mon.Index)
		}
		s.noteMonitorSkip(mon.Index)
		atomic.AddUint64(&s.counterFor(mon.Index).skipCongest, 1)
		return
	}
	width, height, bgra := mon.Frame.Width, mon.Frame.Height, mon.Frame.BGRA
	s.mu.Lock()
	buf := scaleBufs[mon.Index]
	s.mu.Unlock()
	width, height, bgra, nextBuf := encode.ScaleMonitorInto(buf, mon.Frame.Width, mon.Frame.Height, mon.Frame.BGRA, item.lowData)
	s.mu.Lock()
	scaleBufs[mon.Index] = nextBuf
	s.mu.Unlock()
	encoder := s.encoderFor(mon.Index, forceJPEG)
	jpegPath := encoder.Codec() == "jpeg" || forceJPEG
	if jpegPath {
		if fps := encode.JPEGFallbackMaxFPS(); item.fps > fps {
			s.mu.Lock()
			last := s.jpegSentAt[mon.Index]
			s.mu.Unlock()
			if !last.IsZero() && now.Sub(last) < time.Second/time.Duration(fps) {
				return
			}
		}
		quality = encode.CapJPEGQuality(quality)
		maxW := encode.JPEGFallbackMaxWidth()
		if width > maxW {
			dstH := height * maxW / width
			width, height = maxW&^1, dstH&^1
			bgra = encode.ScaleBGRAInto(nil, mon.Frame.Width, mon.Frame.Height, width, height, mon.Frame.BGRA)
		}
	}
	if mon.Frame.AdapterLUID != 0 {
		s.bindMonitorAdapter(mon.Index, mon.Frame.AdapterLUID, mon.Frame.AdapterVendor)
	}
	s.setMonitorCPUConvert(mon.Index, encoder, singleAdapter)
	s.watchEncodeProgress(mon.Index, encoder, dirty, now)
	if setter, ok := encoder.(interface{ SetLowData(bool) }); ok {
		setter.SetLowData(item.lowData)
	}
	encoderFPS := encode.ClampFPS(item.fps)
	if setter, ok := encoder.(interface{ SetFPS(int) }); ok {
		setter.SetFPS(encoderFPS)
	}
	share := 1.0
	if i < len(shares) && shares[i] > 0 {
		share = shares[i]
	}
	scale := writer.BitrateScale() * share
	encode.SetBitrateScale(encoder, scale)
	s.logAppliedEncodeRate(mon.Index, item.fps, item.paceFPS, encoderFPS, width, quality, item.lowData, scale)
	if pending {
		encoder.RequestKeyframe()
	}
	var encoded encode.Encoded
	var err error
	if singleAdapter {
		encoded, err = encoder.Encode(width, height, bgra, quality)
	} else {
		gpuFrame := encode.GPUFrame{}
		if width == mon.Frame.Width && height == mon.Frame.Height && mon.Frame.AdapterLUID != 0 {
			gpuFrame = encode.GPUFrame{
				Texture:     mon.Frame.GPUTexture,
				Device:      mon.Frame.GPUDevice,
				Width:       width,
				Height:      height,
				AdapterLUID: mon.Frame.AdapterLUID,
			}
		}
		encoded, err = encode.EncodeMaybeGPU(encoder, width, height, bgra, quality, gpuFrame)
	}
	if err != nil || encoded.Buffering || len(encoded.Bytes) == 0 {
		atomic.AddUint64(&s.counterFor(mon.Index).dropped, 1)
		if dirty {
			s.markMonitorPendingDirty(mon.Index)
		}
		return
	}
	if s.fairness != nil && (!singleAdapter || congested) && !s.fairness.Allow(mon.Index, len(encoded.Bytes), now) {
		atomic.AddUint64(&s.counterFor(mon.Index).skipCongest, 1)
		if dirty {
			s.markMonitorPendingDirty(mon.Index)
		}
		return
	}
	atomic.AddUint64(&s.counterFor(mon.Index).encoded, 1)
	if idle && !dirty && !pending {
		atomic.AddUint64(&s.counterFor(mon.Index).idleRefresh, 1)
	}
	kind := protocol.TypeVideo
	payload := encoded.Bytes
	if encoded.JPEG {
		kind = protocol.TypeJPEG
		s.mu.Lock()
		if s.jpegSentAt == nil {
			s.jpegSentAt = map[int]time.Time{}
		}
		s.jpegSentAt[mon.Index] = now
		s.mu.Unlock()
	}
	if tag {
		if encoded.JPEG {
			kind = protocol.TypeJPEGMonitor
		} else {
			kind = protocol.TypeVideoMonitor
		}
		payload = protocol.TagMonitorPacket(mon.Index, encoded.Bytes)
	}
	writer.sendMonitorVideo(mon.Index, kind, payload)
	if s.fairness != nil && (!singleAdapter || congested) {
		s.fairness.NoteSent(mon.Index, len(payload), now)
	}
	atomic.AddUint64(&s.counterFor(mon.Index).sent, 1)
	atomic.AddUint64(&s.counterFor(mon.Index).bytes, uint64(len(payload)))
	s.markMonitorSent(mon.Index, videoPacketIsKeyframe(kind, payload) || encoded.JPEG)
	if s.monitorNeedsKeyframe(mon.Index) {
		s.requestMonitorKeyframe(mon.Index)
	}
}

func (s *Server) setMonitorCPUConvert(index int, encoder encode.Encoder, force bool) {
	s.mu.Lock()
	if s.cpuConvert == nil {
		s.cpuConvert = map[int]bool{}
	}
	already, seen := s.cpuConvert[index]
	s.mu.Unlock()
	if seen && already == force {
		return
	}
	encode.SetForceCPUConvert(encoder, force)
	s.mu.Lock()
	if s.cpuConvert == nil {
		s.cpuConvert = map[int]bool{}
	}
	s.cpuConvert[index] = force
	s.mu.Unlock()
}

func (s *Server) singleAdapterHotPath(frames []capture.MonitorFrame) bool {
	if reporter, ok := s.cap.(interface{ AdapterCount() int }); ok {
		if count := reporter.AdapterCount(); count > 0 {
			return capture.SingleAdapterHotPath(count)
		}
	}
	luids := make([]uint64, 0, len(frames))
	for _, frame := range frames {
		luids = append(luids, frame.Frame.AdapterLUID)
	}
	return capture.FramesShareAdapter(luids)
}

func (s *Server) watchEncodeProgress(index int, encoder encode.Encoder, dirty bool, now time.Time) {
	encoded := atomic.LoadUint64(&s.counterFor(index).encoded)
	s.mu.Lock()
	state := s.monitorStateLocked(index)
	if encoded != state.lastEncoded {
		state.lastEncoded = encoded
		state.encodeAdvance = now
		state.watchdogResync = false
		s.mu.Unlock()
		return
	}
	if state.encodeAdvance.IsZero() {
		state.encodeAdvance = now
		s.mu.Unlock()
		return
	}
	stalled := dirty && now.Sub(state.encodeAdvance) >= encode.EncodeWatchdogAfter()
	alreadyResynced := state.watchdogResync
	if stalled {
		state.watchdogResync = true
		state.encodeAdvance = now
	}
	s.mu.Unlock()
	if !stalled {
		return
	}
	if !alreadyResynced {
		diag.Printf("encoder watchdog resync monitor=%d after %s without encoded frames", index, encode.EncodeWatchdogAfter())
		encode.ResyncEncoder(encoder)
		encoder.RequestKeyframe()
		return
	}
	diag.Errorf("encoder watchdog rebuild monitor=%d after resync did not restore output", index)
	encode.RebuildEncoder(encoder)
	encoder.RequestKeyframe()
}

type appliedEncodeRate struct {
	requestedFPS int
	pacingFPS    int
	encoderFPS   int
	bitrate      int
	loggedAt     time.Time
}

func (s *Server) logAppliedEncodeRate(index, requestedFPS, pacingFPS, encoderFPS, width, quality int, lowData bool, scale float64) {
	if pacingFPS <= 0 {
		pacingFPS = requestedFPS
	}
	if encoderFPS <= 0 {
		encoderFPS = encode.ClampFPS(requestedFPS)
	}
	bitrate := encode.BitrateForQualityScaled(quality, lowData, width, scale)
	next := appliedEncodeRate{requestedFPS: requestedFPS, pacingFPS: pacingFPS, encoderFPS: encoderFPS, bitrate: bitrate}
	now := time.Now()
	s.mu.Lock()
	if s.appliedRate == nil {
		s.appliedRate = map[int]appliedEncodeRate{}
	}
	prev, seen := s.appliedRate[index]
	same := seen && prev.requestedFPS == next.requestedFPS && prev.pacingFPS == next.pacingFPS && prev.encoderFPS == next.encoderFPS && prev.bitrate == next.bitrate
	if same || (seen && now.Sub(prev.loggedAt) < 5*time.Second) {
		s.mu.Unlock()
		return
	}
	next.loggedAt = now
	s.appliedRate[index] = next
	s.mu.Unlock()
	diag.Printf("encode rate mon=%d requestedFPS=%d pacingFPS=%d encoderFPS=%d bitrate=%d", index, requestedFPS, pacingFPS, encoderFPS, bitrate)
}

func (s *Server) bindMonitorAdapter(index int, luid uint64, vendor uint32) {
	if luid == 0 {
		return
	}
	s.mu.Lock()
	if s.boundAdapter == nil {
		s.boundAdapter = map[int]uint64{}
	}
	already := s.boundAdapter[index] == luid
	s.mu.Unlock()
	if already {
		return
	}
	encode.BindEncoderAdapter(s.encoderFor(index, false), luid, vendor)
	s.mu.Lock()
	if s.boundAdapter == nil {
		s.boundAdapter = map[int]uint64{}
	}
	s.boundAdapter[index] = luid
	s.mu.Unlock()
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
	s.encoders[index] = enc
	return enc
}

func (s *Server) requestMonitorKeyframe(index int) {
	now := time.Now()
	s.mu.Lock()
	if s.forceKeys == nil {
		s.forceKeys = map[int]bool{}
	}
	if s.lastKeyAt == nil {
		s.lastKeyAt = map[int]time.Time{}
	}
	s.forceKeys[index] = true
	allowed := keyframeRequestAllowed(s.lastKeyAt[index], now)
	if allowed {
		s.lastKeyAt[index] = now
	}
	enc := s.enc
	extra := s.encoders[index]
	s.mu.Unlock()
	if !allowed {
		return
	}
	if index <= 0 && enc != nil {
		enc.RequestKeyframe()
	}
	if extra != nil {
		extra.RequestKeyframe()
	}
}

func (s *Server) requestAllKeyframes() {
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
		s.requestMonitorKeyframe(index)
	}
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
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sentMonitor == nil {
		s.sentMonitor = map[int]bool{}
	}
	s.sentMonitor[index] = true
	state := s.monitorStateLocked(index)
	state.noteSent(time.Now(), keyframe)
	if keyframe && s.forceKeys != nil {
		s.forceKeys[index] = false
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
	s.mu.Lock()
	defer s.mu.Unlock()
	s.monitorStateLocked(item.Index).noteCapture(item.Frame.Dirty, item.Frame.BGRA, item.Frame.Width, item.Frame.Height)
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

func (s *Server) monitorIdleRefreshDue(index int, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.monitorStateLocked(index).idleRefreshDue(now)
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
	s.boundAdapter = map[int]uint64{}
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
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	gate := audio.AudioSendGate{}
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
			pcm, err := s.audio.ReadPCM(snap.CaptureMic, snap.MicDevice, snap.MicVolume, snap.Master, snap.Muted)
			if err != nil {
				pcm = nil
			}
			desktopPeak, micPeak := s.audio.Peaks()
			s.mixer.SetPeaks(desktopPeak, micPeak)
			rate := audio.CanonicalRate
			s.mu.Lock()
			low := s.opt.LowData
			s.mu.Unlock()
			if low {
				pcm = audio.DownsampleStereo(pcm)
				rate = 24000
			}
			need := rate / 50 * audio.CanonicalChannels
			if len(pcm) < need {
				padded := make([]int16, need)
				copy(padded, pcm)
				pcm = padded
			}
			send, keepalive := gate.ShouldSend(pcm, snap.Muted, snap.CaptureMic)
			if !send {
				continue
			}
			if keepalive {
				pcm = audio.SilentPCM(pcm)
			}
			writer.sendAudioADPCM(audio.FrameADPCM(rate, audio.CanonicalChannels, pcm))
		}
	}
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
			path := s.EncodePath()
			codecKey := s.Codec() + "|" + reason + "|" + path + "|" + version.ShortHash()
			s.mu.Lock()
			changed := codecKey != s.lastCodec
			if changed {
				s.lastCodec = codecKey
			}
			s.mu.Unlock()
			if changed {
				writer.sendJSON(protocol.Message{Type: "codec", Codec: s.Codec(), Reason: reason, EncodePath: path, CapturePath: s.CapturePath(), StreamerVersion: version.Number, StreamerHash: version.ShortHash(), MonitorPaths: s.monitorPathMap()})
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
			writer.sendJSON(protocol.Message{Type: "pong", Locked: &locked})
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
		sessions = append(sessions, protocol.AudioSession{PID: item.PID, Name: item.Name, Volume: item.Volume, Muted: item.Muted, Output: item.Output, HidePID: mixer.IsSyntheticPID(item.PID), Exe: item.Exe})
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
	rnn := audio.RNNoiseAvailable()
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
		RNNoiseAvailable:   &rnn,
		DetectedMic:        snap.DetectedMic,
		OutputDevice:       snap.OutputDevice,
		Master:             &master,
		Muted:              &muted,
		DesktopPeak:        snap.DesktopPeak,
		MicPeak:            snap.MicPeak,
		MicGainDb:          audio.MicGainDb(snap.MicVolume, snap.MicBoost),
		Error:              snap.Error,
	})
}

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
	if path := encode.EncoderPath(s.enc); path != "" {
		return path
	}
	return encode.PendingPath
}

func (s *Server) monitorPathMap() map[string]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]string{}
	if s.enc != nil {
		path := encode.EncoderPath(s.enc)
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
		if path == "" {
			path = encode.PendingPath
		}
		out[itoa(index)] = path
	}
	return out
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
