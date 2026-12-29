package session

import (
	"net"
	"os"
	"runtime"
	"runtime/debug"
	"sync"
	"time"

	"darkhelpdesk/streamer/internal/audio"
	"darkhelpdesk/streamer/internal/capture"
	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/encode"
	"darkhelpdesk/streamer/internal/input"
	"darkhelpdesk/streamer/internal/mixer"
	"darkhelpdesk/streamer/internal/protocol"
)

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
	diag.Printf("session ready codec=%s output=auto mic=auto captureMic=off", enc.Codec())
	return &Server{
		opt:      opt,
		cap:      cap,
		enc:      enc,
		jpeg:     encode.JPEG(),
		audio:    aud,
		input:    input.Open(),
		mixer:    mixer.New(),
		idleExit: func() { os.Exit(0) },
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
		replaced := protocol.Message{Type: "replaced", Reason: "Taken over by another viewer"}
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
		Type:     "ready",
		Codec:    s.enc.Codec(),
		Monitors: s.cap.Monitors(),
		Locked:   &locked,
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
	writer.onVideoDrop = func() {
		s.enc.RequestKeyframe()
	}
	go func() {
		defer diag.Recover("writer")
		writer.run(done)
	}()
	s.writeMixer(writer)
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
			s.mu.Lock()
			s.forceJPEG = false
			s.mu.Unlock()
		}
		s.enc.RequestKeyframe()
	case "ping":
		writer.sendJSON(protocol.Message{Type: "pong"})
	case "keyframe":
		s.enc.RequestKeyframe()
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
		s.audio.SetMicBoost(msg.MicBoost)
		snap := s.mixer.Snapshot()
		s.audio.SetVoiceFX(snap.MicAGC, snap.AutoDuck)
		s.audio.SetVoiceIsolation(snap.VoiceIsolation)
	case "mixer-refresh":
		s.refreshMixer()
		s.writeMixer(writer)
	}
}

type capturedFrame struct {
	frame   capture.Frame
	monitor string
	quality int
	lowData bool
	sharp   bool
	fps     int
}

type encodedFrame struct {
	kind byte
	data []byte
}

func (s *Server) pumpMedia(writer *packetWriter, done <-chan struct{}) {
	latestCap := make(chan capturedFrame, 1)
	latestEnc := make(chan encodedFrame, 1)
	workers := 1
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
			sharp := s.opt.SharpText
			s.mu.Unlock()
			fps = encode.ClampFPS(fps)
			if low && fps > 12 {
				fps = 12
			}
			if setter, ok := s.cap.(interface{ SetFPS(int) }); ok {
				setter.SetFPS(fps)
			}
			frame, err := s.cap.Capture(monitor)
			if err != nil {
				if time.Since(lastCaptureErr) >= 2*time.Second {
					diag.Errorf("capture failed: %v", err)
					lastCaptureErr = time.Now()
					writer.sendJSON(protocol.Message{Type: "status", CaptureWarn: "Screen capture failed: " + err.Error()})
				}
			} else {
				if capture.FrameMostlyBlack(frame.BGRA, frame.Width, frame.Height) {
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
				item := capturedFrame{frame: frame, monitor: monitor, quality: slider, lowData: low, sharp: sharp, fps: fps}
				select {
				case <-latestCap:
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

	var encodeWG sync.WaitGroup
	for i := 0; i < workers; i++ {
		encodeWG.Add(1)
		go func() {
			defer diag.Recover("encode")
			defer encodeWG.Done()
			var scaleBuf []byte
			for item := range latestCap {
				quality := item.quality
				if item.lowData && quality > 3 {
					quality = 3
				}
				width, height, bgra, nextBuf := encode.ScaleForViewportSharpInto(scaleBuf, item.frame.Width, item.frame.Height, item.frame.BGRA, item.monitor, quality, item.lowData, item.sharp)
				scaleBuf = nextBuf
				s.mu.Lock()
				forceJPEG := s.forceJPEG
				s.mu.Unlock()
				encoder := s.enc
				if forceJPEG {
					encoder = s.jpeg
				}
				if setter, ok := encoder.(interface{ SetLowData(bool) }); ok {
					setter.SetLowData(item.lowData)
				}
				if setter, ok := encoder.(interface{ SetFPS(int) }); ok {
					setter.SetFPS(item.fps)
				}
				encode.SetBitrateScale(encoder, writer.BitrateScale())
				encoded, err := encoder.Encode(width, height, bgra, quality)
				if err != nil || encoded.Buffering || len(encoded.Bytes) == 0 {
					continue
				}
				kind := protocol.TypeVideo
				if encoded.JPEG {
					kind = protocol.TypeJPEG
				}
				out := encodedFrame{kind: kind, data: encoded.Bytes}
				select {
				case <-latestEnc:
				default:
				}
				select {
				case latestEnc <- out:
				default:
				}
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer diag.Recover("encode-wait")
		defer wg.Done()
		encodeWG.Wait()
		close(latestEnc)
	}()

	wg.Add(1)
	go func() {
		defer diag.Recover("send-video")
		defer wg.Done()
		for item := range latestEnc {
			writer.sendVideo(item.kind, item.data)
		}
	}()

	wg.Wait()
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
			codecKey := s.Codec() + "|" + reason
			s.mu.Lock()
			changed := codecKey != s.lastCodec
			if changed {
				s.lastCodec = codecKey
			}
			s.mu.Unlock()
			if changed {
				writer.sendJSON(protocol.Message{Type: "codec", Codec: s.Codec(), Reason: reason})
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
		sessions = append(sessions, protocol.AudioSession{PID: item.PID, Name: item.Name, Volume: item.Volume, Muted: item.Muted, Output: item.Output, HidePID: mixer.IsSyntheticPID(item.PID)})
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
	writer.sendJSON(protocol.Message{
		Type:           "mixer",
		Sessions:       sessions,
		Mics:           mics,
		Outputs:        outputs,
		CaptureMic:     snap.CaptureMic,
		MicVolume:      snap.MicVolume,
		MicDevice:      snap.MicDevice,
		MicBoost:       snap.MicBoost,
		MicAGC:         &agc,
		AutoDuck:       &duck,
		VoiceIsolation: &iso,
		DetectedMic:    snap.DetectedMic,
		OutputDevice:   snap.OutputDevice,
		Master:         &master,
		Muted:          &muted,
		DesktopPeak:    snap.DesktopPeak,
		MicPeak:        snap.MicPeak,
		MicGainDb:      audio.MicGainDb(snap.MicVolume, snap.MicBoost),
		Error:          snap.Error,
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

func (s *Server) Close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.disarmIdleWatch()
	s.enc.Close()
	if s.jpeg != nil {
		s.jpeg.Close()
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
