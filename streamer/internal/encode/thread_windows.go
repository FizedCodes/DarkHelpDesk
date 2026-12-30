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

func (e *threadEncoder) SetFPS(fps int) {
	setEncoderFPS(e.inner, fps)
}

func (e *threadEncoder) Codec() string {
	if e.inner != nil {
		return e.inner.Codec()
	}
	return "h264"
}

func (e *threadEncoder) Path() string {
	return EncoderPath(e.inner)
}

func (e *threadEncoder) BindAdapter(luid uint64, vendorID uint32) {
	BindEncoderAdapter(e.inner, luid, vendorID)
}

func (e *threadEncoder) EncodeGPU(frame GPUFrame, bgra []byte, quality int) (Encoded, error) {
	if gpu, ok := e.inner.(GPUEncoder); ok {
		return gpu.EncodeGPU(frame, bgra, quality)
	}
	return e.Encode(frame.Width, frame.Height, bgra, quality)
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
