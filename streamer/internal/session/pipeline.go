package session

import (
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"darkhelpdesk/streamer/internal/capture"
	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/encode"
	"darkhelpdesk/streamer/internal/flags"
	"darkhelpdesk/streamer/internal/protocol"
)

// pipelineHooks lets unit tests drive independent monitor loops with fakes.
type pipelineHooks struct {
	capture func(index int) (capture.MonitorFrame, error)
	encode  func(index int, frame capture.MonitorFrame) error
	indexes []int
	fps     int
}

// RunIndependentPipelines runs one goroutine per monitor. A slow monitor must
// not reduce another monitor's loop rate. Each loop locks its OS thread so
// D3D/MF stay on a stable thread when the real capturer/encoder need it.
func RunIndependentPipelines(done <-chan struct{}, hooks pipelineHooks) {
	if hooks.fps <= 0 {
		hooks.fps = 60
	}
	var wg sync.WaitGroup
	for _, index := range hooks.indexes {
		wg.Add(1)
		go func(monitor int) {
			defer wg.Done()
			defer diag.Recover("monitor-pipeline")
			runtime.LockOSThread()
			defer runtime.UnlockOSThread()
			interval := time.Second / time.Duration(hooks.fps)
			next := time.Now()
			for {
				select {
				case <-done:
					return
				default:
				}
				frame, err := hooks.capture(monitor)
				if err == nil && hooks.encode != nil {
					_ = hooks.encode(monitor, frame)
				}
				next = next.Add(interval)
				wait := time.Until(next)
				if wait < 0 {
					next = time.Now()
					wait = 0
				}
				timer := time.NewTimer(wait)
				select {
				case <-done:
					timer.Stop()
					return
				case <-timer.C:
				}
			}
		}(index)
	}
	wg.Wait()
}

func (s *Server) pumpMedia(writer *packetWriter, done <-chan struct{}) {
	if flags.Current().ParallelMonitors {
		if s.pumpMediaParallel(writer, done) {
			return
		}
		diag.Printf("parallel monitors fell back to the serial capture/encode loop")
	}
	s.pumpMediaSerial(writer, done)
}

func (s *Server) pumpMediaParallel(writer *packetWriter, done <-chan struct{}) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	if independent, ready := s.cap.(capture.IndependentCapturer); ready {
		if err := independent.PrepareIndependentCapture(); err != nil {
			diag.Errorf("independent capture prepare failed: %v", err)
			return false
		}
	}
	mons := s.cap.Monitors()
	if len(mons) == 0 {
		return false
	}

	stop := make(chan struct{})
	var stopOnce sync.Once
	halt := func() { stopOnce.Do(func() { close(stop) }) }
	defer halt()

	var failed atomic.Bool
	var wg sync.WaitGroup

	wg.Add(1)
	go func() {
		defer wg.Done()
		defer diag.Recover("active-monitor")
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				halt()
				return
			case <-stop:
				return
			case <-ticker.C:
				s.observeActiveMonitor(writer)
				s.observeCPUBackoff(time.Now(), s.currentActiveMonitor())
				s.publishActiveState(writer)
			}
		}
	}()

	started := make(chan struct{}, len(mons))
	for i := range mons {
		index := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer diag.Recover("monitor-pipeline")
			runtime.LockOSThread()
			defer runtime.UnlockOSThread()
			started <- struct{}{}
			s.runMonitorPipeline(writer, done, stop, index, &failed, halt)
		}()
	}
	for range mons {
		select {
		case <-started:
		case <-done:
			halt()
			wg.Wait()
			return true
		}
	}

	select {
	case <-done:
		halt()
		wg.Wait()
		return true
	case <-stop:
		wg.Wait()
		return !failed.Load()
	}
}

func (s *Server) runMonitorPipeline(writer *packetWriter, done, stop <-chan struct{}, index int, failed *atomic.Bool, halt func()) {
	next := time.Now()
	timer := time.NewTimer(time.Hour)
	if !timer.Stop() {
		<-timer.C
	}
	defer timer.Stop()
	scaleBuf := []byte(nil)
	var lastErr time.Time
	for {
		select {
		case <-done:
			return
		case <-stop:
			return
		default:
		}
		s.mu.Lock()
		fps := s.opt.FPS
		monitor := s.opt.Monitor
		low := s.opt.LowData
		slider := s.opt.Quality
		forceJPEG := s.forceJPEG
		s.mu.Unlock()
		fps = encode.ClampFPS(fps)
		if low && fps > 12 {
			fps = 12
		}
		if setter, ok := s.cap.(interface{ SetFPS(int) }); ok {
			setter.SetFPS(fps)
		}
		writer.SetFrameBudget(frameBudgetBytes(slider, fps))

		if scope, ok := s.cap.(interface{ SetCaptureScope(string) }); ok {
			scope.SetCaptureScope(monitor)
		}
		if !s.monitorWanted(monitor, index) {
			s.releaseMonitorEncoder(index)
			next = time.Now().Add(50 * time.Millisecond)
		} else {
			captureStarted := time.Now()
			item, err := capture.CaptureMonitorIndex(s.cap, index)
			captureNs := time.Since(captureStarted).Nanoseconds()
			if err != nil {
				if time.Since(lastErr) >= 2*time.Second {
					diag.Errorf("capture mon=%d failed: %v", index, err)
					lastErr = time.Now()
					writer.sendJSON(protocol.Message{Type: "status", CaptureWarn: "Screen capture failed: " + err.Error()})
				}
				if failed != nil && captureFatal(err) {
					failed.Store(true)
					halt()
					return
				}
			} else {
				atomic.AddUint64(&s.counterFor(item.Index).captured, 1)
				s.noteMonitorCapture(item)
				s.noteMonitorCaptureWait(item.Index, item.Frame.WaitNs)
				s.encodeAndSendMonitor(writer, item, slider, low, fps, forceJPEG, captureNs, &scaleBuf)
				s.logCounters()
			}
			allView := AllMonitorView(monitor)
			activeIndex := s.currentActiveMonitor()
			backoff := s.gameLoadActive()
			fpsCap := MonitorFPSCapForLoad(allView, index, activeIndex, fps, InactiveFPSCap, backoff, false)
			if fpsCap <= 0 {
				fpsCap = fps
			}
			next = next.Add(time.Second / time.Duration(fpsCap))
		}
		wait := time.Until(next)
		if wait < 0 {
			next = time.Now()
			wait = 0
		}
		timer.Reset(wait)
		select {
		case <-done:
			return
		case <-stop:
			return
		case <-timer.C:
		}
	}
}

func captureFatal(err error) bool {
	return err != nil && (err.Error() == "capturer unavailable" || err.Error() == "independent capture unavailable")
}

func (s *Server) monitorWanted(monitor string, index int) bool {
	if AllMonitorView(monitor) {
		return true
	}
	mons := s.cap.Monitors()
	if index >= 0 && index < len(mons) {
		return mons[index].ID == monitor
	}
	return false
}

func (s *Server) cpuBackoffActive() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cpuBackoffOn
}

func (s *Server) encodeAndSendMonitor(writer *packetWriter, mon capture.MonitorFrame, slider int, low bool, fps int, forceJPEG bool, captureNs int64, scaleBuf *[]byte) {
	now := time.Now()
	s.mu.Lock()
	monitor := s.opt.Monitor
	s.mu.Unlock()
	allView := AllMonitorView(monitor)
	activeIndex := s.currentActiveMonitor()
	backoff := s.gameLoadActive()
	pending := s.keyframePending(mon.Index) || s.monitorNeedsKeyframe(mon.Index)
	dirty := mon.Frame.Dirty || s.monitorPendingDirty(mon.Index)
	s.noteMonitorMotion(mon.Index, dirty, now)
	s.maybeMotionStopKeyframe(mon.Index, now)
	if SkipIdleNonPriority(backoff, mon.Index, activeIndex, dirty, pending) {
		atomic.AddUint64(&s.counterFor(mon.Index).skipIdle, 1)
		return
	}
	fpsCap := MonitorFPSCapForLoad(allView, mon.Index, activeIndex, fps, InactiveFPSCap, backoff, false)
	idle := s.monitorIdleRefreshDue(mon.Index, now, fpsCap)
	encodeNow := capture.ShouldEncodeMonitorEx(dirty, s.monitorSent(mon.Index), pending, s.monitorPendingDirty(mon.Index), idle)
	if !encodeNow && s.monitorNeedsMinRefresh(mon.Index, activeIndex, now) {
		encodeNow = true
	}
	if !encodeNow && s.backgroundDeliveryDue(allView, mon.Index, activeIndex, now, fpsCap) {
		encodeNow = true
	}
	s.setMonitorActive(mon.Index, encodeNow && dirty)
	idleFlag := !dirty && s.monitorIdleNow(mon.Index)
	if flags.Current().MonitorStats {
		idleFlag = IdleWhileSending(idleFlag, s.monitorSentRecently(mon.Index, now))
	}
	s.setMonitorIdle(mon.Index, idleFlag)
	s.setMonitorFPSCap(mon.Index, fpsCap)
	s.publishActiveState(writer)

	if !encodeNow {
		atomic.AddUint64(&s.counterFor(mon.Index).skipIdle, 1)
		return
	}
	if ActiveMonitorNeedsPace(fpsCap, fps) && s.monitorSent(mon.Index) && !pending && !s.monitorEncodeDue(mon.Index, now, fpsCap) {
		if dirty || s.monitorPendingDirty(mon.Index) {
			s.markMonitorPendingDirty(mon.Index)
		}
		return
	}
	congested := writer.IsCongested()
	if congested && !pending && s.monitorSent(mon.Index) && !s.backgroundDeliveryDue(allView, mon.Index, activeIndex, now, fpsCap) {
		if dirty {
			s.markMonitorPendingDirty(mon.Index)
		}
		s.noteMonitorSkip(mon.Index)
		atomic.AddUint64(&s.counterFor(mon.Index).skipCongest, 1)
		return
	}

	quality := slider
	if low && quality > 3 {
		quality = 3
	}
	srcW, srcH, srcBGRA, encodedSeq, encodedAt := s.monitorLatestImage(mon.Index, mon.Frame)
	width, height, bgra := srcW, srcH, srcBGRA
	needScale := false
	if len(srcBGRA) > 0 {
		var nextBuf []byte
		width, height, bgra, nextBuf = encode.ScaleMonitorInto(*scaleBuf, srcW, srcH, srcBGRA, low)
		*scaleBuf = nextBuf
		needScale = width != srcW || height != srcH
	} else if mon.Frame.GPU.Valid() {
		width, height = mon.Frame.GPU.Width, mon.Frame.GPU.Height
		needScale = low && width > encode.MonitorMaxWidth(low)
	}
	encoder := s.encoderFor(mon.Index, forceJPEG)
	fpsCap = MonitorFPSCapForLoad(allView, mon.Index, activeIndex, fps, InactiveFPSCap, backoff, encoderIsSoftware(encoder))
	s.setMonitorFPSCap(mon.Index, fpsCap)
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
		// Prefer the adapter that owns this display. Cross-adapter encode is the fallback
		// only when this capture adapter has no hardware encoder of its own.
		setter.SetAllowOtherHW(encode.AllowCrossAdapterEncode(mon.Frame.AdapterVendor, s.hybridAdapters()))
	}
	if setter, ok := encoder.(interface{ SetLowData(bool) }); ok {
		setter.SetLowData(low)
	}
	if setter, ok := encoder.(interface{ SetFPS(int) }); ok {
		setter.SetFPS(fps)
	}
	if encode.EncoderPath(encoder) == "JPEG" {
		if len(bgra) == 0 {
			atomic.AddUint64(&s.counterFor(mon.Index).dropped, 1)
			return
		}
		if width > encode.JPEGFallbackMaxWidth() {
			var nextBuf []byte
			width, height, bgra, nextBuf = encode.ScaleMonitorInto(*scaleBuf, width, height, bgra, true)
			*scaleBuf = nextBuf
			if width > encode.JPEGFallbackMaxWidth() {
				dstW := encode.JPEGFallbackMaxWidth()
				dstH := height * dstW / width
				bgra = encode.ScaleBGRAInto(*scaleBuf, width, height, dstW, dstH&^1, bgra)
				width, height = dstW, dstH&^1
			}
		}
		quality = encode.CapJPEGQuality(quality)
		s.mu.Lock()
		last := s.lastJPEGAt[mon.Index]
		s.mu.Unlock()
		if !last.IsZero() && time.Since(last) < time.Second/time.Duration(encode.JPEGFallbackMaxFPS()) {
			return
		}
	}
	share := s.monitorBitrateShare(mon.Index, activeIndex, allView, backoff)
	encode.SetBitrateScale(encoder, writer.BitrateScale()*share)
	s.maybeResetKeyframeStall(mon.Index, encoder)
	if encode.Watchdog(encoder) {
		s.requestMonitorKeyframe(mon.Index)
	}
	encode.NoteCapture(encoder)
	background := allView && mon.Index != activeIndex && fpsCap > 0 && fpsCap <= 10
	if !s.beginTileFrame(mon.Index, background) {
		if dirty {
			s.markMonitorPendingDirty(mon.Index)
		}
		return
	}
	defer s.endTileFrame(mon.Index)
	encodeStarted := time.Now()
	encoded, err := encodeCaptured(encoder, width, height, bgra, mon.Frame.GPU, quality, needScale)
	s.noteEncodeFallback(mon.Index, encoder, mon.Frame.GPU, encoded, err)
	encodeNs := time.Since(encodeStarted).Nanoseconds()
	if err != nil || encoded.Buffering || len(encoded.Bytes) == 0 {
		atomic.AddUint64(&s.counterFor(mon.Index).dropped, 1)
		if dirty {
			s.markMonitorPendingDirty(mon.Index)
		}
		return
	}
	if !encoded.JPEG && (pending || s.monitorNeedsKeyframe(mon.Index)) && !encode.PacketHasCompleteIDR(encoded.Bytes) {
		atomic.AddUint64(&s.counterFor(mon.Index).dropped, 1)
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
	}
	tag := monitor == "" || monitor == "all" || allView
	if tag {
		if encoded.JPEG {
			kind = protocol.TypeJPEGMonitor
		} else {
			kind = protocol.TypeVideoMonitor
		}
		payload = protocol.TagMonitorPacket(mon.Index, encoded.Bytes)
	}
	if s.fairness != nil {
		indexes := s.monitorIndexes()
		s.fairness.SetShares(EqualShares(indexes))
	}
	if s.fairness != nil && !s.fairness.Allow(mon.Index, len(payload), time.Now(), congested) {
		atomic.AddUint64(&s.counterFor(mon.Index).skipCongest, 1)
		s.markMonitorPendingDirty(mon.Index)
		return
	}
	sendStarted := time.Now()
	writer.sendMonitorVideo(mon.Index, kind, payload)
	sendNs := time.Since(sendStarted).Nanoseconds()
	if s.fairness != nil {
		s.fairness.NoteSent(mon.Index, len(payload), time.Now())
	}
	atomic.AddUint64(&s.counterFor(mon.Index).sent, 1)
	atomic.AddUint64(&s.counterFor(mon.Index).bytes, uint64(len(payload)))
	s.noteMonitorSentStats(mon.Index, len(payload), encodeNs, encode.EncoderConvertNs(encoder), encode.EncoderShareNs(encoder), encoder, captureNs, sendNs)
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
		s.targetKbps[mon.Index] = encode.BitrateForQuality(quality, low, width) / 1000
	}
	s.mu.Unlock()
	s.markMonitorSentSeq(mon.Index, encoded.JPEG || encode.PacketHasCompleteIDR(encoded.Bytes), encodedSeq, encodedAt)
}

func encodeCaptured(encoder encode.Encoder, width, height int, bgra []byte, gpu capture.GPUSurface, quality int, needScale bool) (encode.Encoded, error) {
	if gpuEnc, ok := encoder.(interface {
		EncodeCaptured(int, int, []byte, uintptr, uintptr, int, bool) (encode.Encoded, error)
	}); ok {
		return gpuEnc.EncodeCaptured(width, height, bgra, gpu.Texture, gpu.Device, quality, needScale)
	}
	if len(bgra) == 0 {
		return encode.Encoded{}, errString("cpu frame unavailable for encode")
	}
	return encoder.Encode(width, height, bgra, quality)
}

type errString string

func (e errString) Error() string { return string(e) }

func (s *Server) hybridAdapters() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	seen := map[uint64]bool{}
	for _, luid := range s.monitorLUID {
		if luid != 0 {
			seen[luid] = true
		}
	}
	if len(seen) > 1 {
		return true
	}
	return encode.OtherAdapterEncodeAvailable(encode.ListPhysicalAdapters())
}

func (s *Server) monitorIndexes() []int {
	mons := s.cap.Monitors()
	out := make([]int, 0, len(mons))
	for i := range mons {
		out = append(out, i)
	}
	return out
}

func (s *Server) monitorBitrateShare(index, active int, allView, backoff bool) float64 {
	mons := s.cap.Monitors()
	idleFlags := make([]bool, len(mons))
	activePos := 0
	for i := range mons {
		idleFlags[i] = s.monitorIdleValue(i)
		if i == active {
			activePos = i
		}
	}
	shares := ApplyCPUBackoffShares(encode.AllocateCursorBitrateShares(len(mons), activePos, idleFlags, allView), activePos, backoff)
	if index >= 0 && index < len(shares) && shares[index] > 0 {
		return shares[index]
	}
	return 1
}
