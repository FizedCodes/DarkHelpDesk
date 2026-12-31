//go:build windows

package encode

import (
	"fmt"
	"runtime"
	"sync"

	"golang.org/x/sys/windows"
)

const coinitMultithreaded = 0x0

type threadEncoder struct {
	inner  Encoder
	reqs   chan encodeCall
	closed chan struct{}
	once   sync.Once
}

type encodeCall struct {
	width, height, quality int
	bgra                   []byte
	keyframe               bool
	close                  bool
	setFPS                 bool
	fps                    int
	setScale               bool
	scale                  float64
	bind                   bool
	luid                   uint64
	vendor                 uint32
	captured               bool
	texture                uintptr
	device                 uintptr
	needScale              bool
	reply                  chan encodeResult
}

type encodeResult struct {
	out Encoded
	err error
}

func startEncoderThread(open func() (Encoder, error)) (Encoder, error) {
	ready := make(chan error, 1)
	enc := &threadEncoder{
		reqs:   make(chan encodeCall),
		closed: make(chan struct{}),
	}
	go enc.loop(open, ready)
	if err := <-ready; err != nil {
		return nil, err
	}
	return enc, nil
}

func (e *threadEncoder) loop(open func() (Encoder, error), ready chan error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := coInitialize(); err != nil {
		ready <- err
		return
	}
	defer coUninitialize()
	inner, err := open()
	if err != nil {
		ready <- err
		return
	}
	e.inner = inner
	ready <- nil
	for call := range e.reqs {
		if call.close {
			inner.Close()
			close(call.reply)
			return
		}
		if call.keyframe {
			inner.RequestKeyframe()
			call.reply <- encodeResult{}
			continue
		}
		if call.setFPS {
			setEncoderFPS(inner, call.fps)
			call.reply <- encodeResult{}
			continue
		}
		if call.setScale {
			SetBitrateScale(inner, call.scale)
			call.reply <- encodeResult{}
			continue
		}
		if call.bind {
			BindAdapter(inner, call.luid, call.vendor)
			call.reply <- encodeResult{}
			continue
		}
		if call.captured {
			if captured, ok := inner.(interface {
				EncodeCaptured(int, int, []byte, uintptr, uintptr, int, bool) (Encoded, error)
			}); ok {
				out, err := captured.EncodeCaptured(call.width, call.height, call.bgra, call.texture, call.device, call.quality, call.needScale)
				call.reply <- encodeResult{out: out, err: err}
				continue
			}
		}
		out, err := inner.Encode(call.width, call.height, call.bgra, call.quality)
		call.reply <- encodeResult{out: out, err: err}
	}
}

func (e *threadEncoder) Encode(width, height int, bgra []byte, quality int) (Encoded, error) {
	reply := make(chan encodeResult, 1)
	select {
	case <-e.closed:
		return Encoded{}, fmt.Errorf("encoder closed")
	case e.reqs <- encodeCall{width: width, height: height, bgra: bgra, quality: quality, reply: reply}:
	}
	res := <-reply
	return res.out, res.err
}

func (e *threadEncoder) RequestKeyframe() {
	reply := make(chan encodeResult, 1)
	select {
	case <-e.closed:
		return
	case e.reqs <- encodeCall{keyframe: true, reply: reply}:
		<-reply
	}
}

func (e *threadEncoder) SetLowData(lowData bool) {
	setEncoderLowData(e.inner, lowData)
}

func (e *threadEncoder) submit(call encodeCall) encodeResult {
	reply := make(chan encodeResult, 1)
	call.reply = reply
	select {
	case <-e.closed:
		return encodeResult{err: fmt.Errorf("encoder closed")}
	case e.reqs <- call:
	}
	return <-reply
}

func (e *threadEncoder) SetFPS(fps int) {
	_ = e.submit(encodeCall{setFPS: true, fps: fps})
}

func (e *threadEncoder) SetBitrateScale(scale float64) {
	_ = e.submit(encodeCall{setScale: true, scale: scale})
}

func (e *threadEncoder) BindAdapter(luid uint64, vendor uint32) {
	_ = e.submit(encodeCall{bind: true, luid: luid, vendor: vendor})
}

func (e *threadEncoder) SetGPUConvert(enabled bool) {
	if setter, ok := e.inner.(interface{ SetGPUConvert(bool) }); ok {
		setter.SetGPUConvert(enabled)
	}
}

func (e *threadEncoder) SetCrossAdapterShare(enabled bool) {
	SetCrossAdapterShare(e.inner, enabled)
}

func (e *threadEncoder) LastShareNs() int64 {
	return EncoderShareNs(e.inner)
}

func (e *threadEncoder) SetZeroCopy(enabled bool) {
	if setter, ok := e.inner.(interface{ SetZeroCopy(bool) }); ok {
		setter.SetZeroCopy(enabled)
	}
}

func (e *threadEncoder) ResetEncoder() {
	if resetter, ok := e.inner.(interface{ ResetEncoder() }); ok {
		resetter.ResetEncoder()
	}
}

func (e *threadEncoder) ParameterSets() ([]byte, []byte) {
	if reporter, ok := e.inner.(interface{ ParameterSets() ([]byte, []byte) }); ok {
		return reporter.ParameterSets()
	}
	return nil, nil
}

func (e *threadEncoder) Identity() EncoderIdentity {
	if reporter, ok := e.inner.(interface{ Identity() EncoderIdentity }); ok {
		return reporter.Identity()
	}
	return EncoderIdentity{}
}

func (e *threadEncoder) PrepareSoftware() {
	if prep, ok := e.inner.(interface{ PrepareSoftware() }); ok {
		prep.PrepareSoftware()
	}
}

func (e *threadEncoder) EncodeCaptured(width, height int, bgra []byte, texture, device uintptr, quality int, needScale bool) (Encoded, error) {
	reply := make(chan encodeResult, 1)
	select {
	case <-e.closed:
		return Encoded{}, fmt.Errorf("encoder closed")
	case e.reqs <- encodeCall{width: width, height: height, bgra: bgra, quality: quality, captured: true, texture: texture, device: device, needScale: needScale, reply: reply}:
	}
	res := <-reply
	return res.out, res.err
}

func (e *threadEncoder) ConvertPath() string {
	if reporter, ok := e.inner.(interface{ ConvertPath() string }); ok {
		return reporter.ConvertPath()
	}
	return "CPU"
}

func (e *threadEncoder) LastConvertNs() int64 {
	return EncoderConvertNs(e.inner)
}

func (e *threadEncoder) Path() string {
	if e.inner == nil {
		return PendingPath
	}
	return EncoderPath(e.inner)
}

func (e *threadEncoder) TargetBitrate() int {
	if reporter, ok := e.inner.(interface{ TargetBitrate() int }); ok {
		return reporter.TargetBitrate()
	}
	return 0
}

func (e *threadEncoder) Codec() string {
	if e.inner != nil {
		return e.inner.Codec()
	}
	return "h264"
}

func (e *threadEncoder) Close() {
	e.once.Do(func() {
		close(e.closed)
		reply := make(chan encodeResult, 1)
		e.reqs <- encodeCall{close: true, reply: reply}
		<-reply
		close(e.reqs)
	})
}

func coInitialize() error {
	proc := windows.NewLazySystemDLL("ole32.dll").NewProc("CoInitializeEx")
	hr, _, _ := proc.Call(0, coinitMultithreaded)
	if !COMInitOK(hr) {
		return fmt.Errorf("CoInitializeEx 0x%x", hr)
	}
	return nil
}

func coUninitialize() {
	proc := windows.NewLazySystemDLL("ole32.dll").NewProc("CoUninitialize")
	proc.Call()
}
