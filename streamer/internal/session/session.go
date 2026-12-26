package session

import (
	"encoding/json"
	"net"
	"sync"
	"time"

	"darkhelpdesk/streamer/internal/audio"
	"darkhelpdesk/streamer/internal/capture"
	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/encode"
	"darkhelpdesk/streamer/internal/input"
	"darkhelpdesk/streamer/internal/mixer"
	"darkhelpdesk/streamer/internal/protocol"
	"github.com/pion/webrtc/v4"
)

type Options struct {
	Listen  string
	Monitor string
	FPS     int
	Quality int
	LowData bool
}

type Server struct {
	opt       Options
	cap       capture.Capturer
	enc       encode.Encoder
	audio     audio.Capturer
	input     input.Injector
	mixer     *mixer.State
	jpeg      encode.Encoder
	forceJPEG bool
	mu        sync.Mutex
	writeMu   sync.Mutex
	running   bool
}

func New(opt Options) (*Server, error) {
	if opt.Listen == "" {
		opt.Listen = "127.0.0.1:5910"
	}
	if opt.FPS <= 0 {
		opt.FPS = 30
	}
	if opt.Quality <= 0 {
		opt.Quality = 6
	}
	if opt.LowData && opt.FPS > 12 {
		opt.FPS = 12
	}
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
		opt:   opt,
		cap:   cap,
		enc:   enc,
		jpeg:  encode.JPEG(),
		audio: aud,
		input: input.Open(),
		mixer: mixer.New(),
	}, nil
}

func (s *Server) ListenAndServe() error {
	ln, err := net.Listen("tcp", s.opt.Listen)
	if err != nil {
		return err
	}
	defer ln.Close()
	for {
		conn, err := ln.Accept()
		if err != nil {
			return err
		}
		go s.handle(conn)
	}
}

func (s *Server) handle(conn net.Conn) {
	defer conn.Close()
	_ = protocol.WriteJSON(conn, protocol.Message{
		Type:     "ready",
		Codec:    s.enc.Codec(),
		Monitors: s.cap.Monitors(),
	})
	s.refreshMixer()
	done := make(chan struct{})
	writer := newPacketWriter(conn)
	go writer.run(done)
	go s.pumpMedia(writer, done)
	go s.pumpAudio(writer, done)
	go s.pumpMixer(writer, done)
	go s.pumpHeartbeat(writer, done)
	defer close(done)

	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err == nil {
		defer pc.Close()
		_, _ = pc.CreateDataChannel("control", nil)
	}

	for {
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
		s.handleMessage(writer, pc, msg)
	}
}

func (s *Server) handleMessage(writer *packetWriter, pc *webrtc.PeerConnection, msg protocol.Message) {
	switch msg.Type {
	case "offer":
		if pc == nil {
			writer.sendJSON(protocol.Message{Type: "error", Error: "peer connection unavailable"})
			return
		}
		if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: msg.SDP}); err != nil {
			writer.sendJSON(protocol.Message{Type: "error", Error: err.Error()})
			return
		}
		answer, err := pc.CreateAnswer(nil)
		if err != nil {
			writer.sendJSON(protocol.Message{Type: "error", Error: err.Error()})
			return
		}
		_ = pc.SetLocalDescription(answer)
		writer.sendJSON(protocol.Message{Type: "answer", SDP: answer.SDP})
	case "ice":
		if pc == nil || len(msg.Candidate) == 0 {
			return
		}
		var cand webrtc.ICECandidateInit
		if json.Unmarshal(msg.Candidate, &cand) == nil {
			_ = pc.AddICECandidate(cand)
		}
	case "config":
		s.mu.Lock()
		if msg.Monitor != "" {
			s.opt.Monitor = msg.Monitor
		}
		if msg.FPS > 0 {
			s.opt.FPS = msg.FPS
		}
		if msg.Quality > 0 {
			s.opt.Quality = msg.Quality
		}
		s.opt.LowData = msg.LowData
		s.mu.Unlock()
		s.enc.RequestKeyframe()
	case "ping":
		writer.sendJSON(protocol.Message{Type: "pong"})
	case "keyframe":
		s.enc.RequestKeyframe()
	case "fallback-jpeg":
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
		_ = s.audio.SetApp(msg.PID, msg.Volume, muted)
		s.mixer.SetApp(msg.PID, msg.Volume, muted)
	case "mixer-output":
		if err := s.audio.SetOutput(msg.OutputDevice); err != nil {
			diag.Errorf("output switch failed device=%s: %v", msg.OutputDevice, err)
			writer.sendJSON(protocol.Message{Type: "error", Error: err.Error()})
			s.writeMixer(writer)
			return
		}
		diag.Printf("output switched device=%s", msg.OutputDevice)
		s.mixer.SetOutput(msg.OutputDevice)
		s.refreshMixer()
		s.writeMixer(writer)
	case "mixer-mic":
		if err := s.audio.SetMicDevice(msg.MicDevice); err != nil {
			diag.Errorf("mic switch failed device=%s: %v", msg.MicDevice, err)
			writer.sendJSON(protocol.Message{Type: "error", Error: err.Error()})
			s.writeMixer(writer)
			return
		}
		diag.Printf("mic capture=%v device=%s", msg.CaptureMic, msg.MicDevice)
		s.mixer.SetMic(msg.CaptureMic, msg.MicVolume, msg.MicDevice)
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
		defer wg.Done()
		defer close(latestCap)
		next := time.Now()
		for {
			s.mu.Lock()
			fps := s.opt.FPS
			monitor := s.opt.Monitor
			low := s.opt.LowData
			slider := s.opt.Quality
			s.mu.Unlock()
			if fps <= 0 {
				fps = 30
			}
			if low && fps > 12 {
				fps = 12
			}
			frame, err := s.cap.Capture(monitor)
			if err == nil {
				item := capturedFrame{frame: frame, monitor: monitor, quality: slider, lowData: low}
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
			select {
			case <-done:
				return
			case <-time.After(wait):
			}
		}
	}()

	var encodeWG sync.WaitGroup
	for i := 0; i < workers; i++ {
		encodeWG.Add(1)
		go func() {
			defer encodeWG.Done()
			for item := range latestCap {
				width, height, bgra := encode.ScaleForViewport(item.frame.Width, item.frame.Height, item.frame.BGRA, item.monitor)
				quality := item.quality
				if item.lowData && quality > 3 {
					quality = 3
				}
				s.mu.Lock()
				forceJPEG := s.forceJPEG
				s.mu.Unlock()
				encoder := s.enc
				if forceJPEG {
					encoder = s.jpeg
				}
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
		defer wg.Done()
		encodeWG.Wait()
		close(latestEnc)
	}()

	wg.Add(1)
	go func() {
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
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			snap := s.mixer.Snapshot()
			pcm, err := s.audio.ReadPCM(snap.CaptureMic, snap.MicDevice, snap.MicVolume, snap.Master, snap.Muted)
			if err != nil {
				pcm = nil
			}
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
			writer.sendAudio(audio.FramePCM16(rate, audio.CanonicalChannels, pcm))
		}
	}
}

func (s *Server) pumpMixer(writer *packetWriter, done <-chan struct{}) {
	refresh := time.NewTicker(2 * time.Second)
	defer refresh.Stop()
	for {
		select {
		case <-done:
			return
		case <-refresh.C:
			s.refreshMixer()
			s.writeMixer(writer)
			reason := ""
			if reporter, ok := s.enc.(encode.ReasonReporter); ok {
				reason = reporter.Reason()
			}
			writer.sendJSON(protocol.Message{Type: "codec", Codec: s.Codec(), Reason: reason})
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
			writer.sendJSON(protocol.Message{Type: "pong"})
		}
	}
}

func (s *Server) refreshMixer() {
	sessions, mics, err := s.audio.Refresh()
	if err != nil {
		return
	}
	s.mixer.ReplaceDevices(sessions, mics, s.audio.Outputs())
}

func (s *Server) writeMixer(writer *packetWriter) {
	snap := s.mixer.Snapshot()
	sessions := make([]protocol.AudioSession, 0, len(snap.Sessions))
	for _, item := range snap.Sessions {
		sessions = append(sessions, protocol.AudioSession{PID: item.PID, Name: item.Name, Volume: item.Volume, Muted: item.Muted})
	}
	mics := make([]protocol.MicDevice, 0, len(snap.Mics))
	for _, item := range snap.Mics {
		mics = append(mics, protocol.MicDevice{ID: item.ID, Name: item.Name})
	}
	outputs := make([]protocol.MicDevice, 0, len(snap.Outputs))
	for _, item := range snap.Outputs {
		outputs = append(outputs, protocol.MicDevice{ID: item.ID, Name: item.Name})
	}
	writer.sendJSON(protocol.Message{
		Type:         "mixer",
		Sessions:     sessions,
		Mics:         mics,
		Outputs:      outputs,
		CaptureMic:   snap.CaptureMic,
		MicVolume:    snap.MicVolume,
		MicDevice:    snap.MicDevice,
		OutputDevice: snap.OutputDevice,
	})
}

func (s *Server) Codec() string {
	if s.enc != nil {
		return s.enc.Codec()
	}
	return "jpeg"
}

func (s *Server) Close() {
	s.enc.Close()
	if s.jpeg != nil {
		s.jpeg.Close()
	}
	s.audio.Close()
	s.cap.Close()
}
