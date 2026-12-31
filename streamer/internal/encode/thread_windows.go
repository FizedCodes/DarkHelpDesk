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
	gpu                    GPUFrame
	useGPU                 bool
	keyframe               bool
	bind                   bool
	bindDevice             bool
	luid                   uint64
	vendor                 uint32
	device                 uintptr
	context                uintptr
	close                  bool
	resync                 bool
	rebuild                bool
	forceCPU               bool
	setForceCPU            bool
	setFPS                 bool
	fps                    int
	setScale               bool
	scale                  float64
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
		if call.bind {
			BindEncoderAdapter(inner, call.luid, call.vendor)
			call.reply <- encodeResult{}
			continue
		}
		if call.bindDevice {
			BindCaptureDevice(inner, call.device, call.context)
			call.reply <- encodeResult{}
			continue
		}
		if call.resync {
			ResyncEncoder(inner)
			call.reply <- encodeResult{}
			continue
		}
		if call.rebuild {
			RebuildEncoder(inner)
			call.reply <- encodeResult{}
			continue
		}
		if call.setForceCPU {
			SetForceCPUConvert(inner, call.forceCPU)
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
		var out Encoded
		var err error
		if call.useGPU {
			if gpu, ok := inner.(GPUEncoder); ok {
				out, err = gpu.EncodeGPU(call.gpu, call.bgra, call.quality)
			} else {
				out, err = inner.Encode(call.width, call.height, call.bgra, call.quality)
			}
		} else {
			out, err = inner.Encode(call.width, call.height, call.bgra, call.quality)
		}
		call.reply <- encodeResult{out: out, err: err}
	}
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

func (e *threadEncoder) Encode(width, height int, bgra []byte, quality int) (Encoded, error) {
	res := e.submit(encodeCall{width: width, height: height, bgra: bgra, quality: quality})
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
	_ = e.submit(encodeCall{setFPS: true, fps: fps})
}

func (e *threadEncoder) SetBitrateScale(scale float64) {
	_ = e.submit(encodeCall{setScale: true, scale: scale})
}

func (e *threadEncoder) ConfiguredFPS() int {
	if reporter, ok := e.inner.(interface{ ConfiguredFPS() int }); ok {
		return reporter.ConfiguredFPS()
	}
	return 0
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

func (e *threadEncoder) Path() string {
	if e.inner == nil {
		return PendingPath
	}
	return EncoderPath(e.inner)
}

func (e *threadEncoder) BindCaptureDevice(device, context uintptr) {
	_ = e.submit(encodeCall{bindDevice: true, device: device, context: context})
}

func (e *threadEncoder) BindAdapter(luid uint64, vendorID uint32) {
	_ = e.submit(encodeCall{bind: true, luid: luid, vendor: vendorID})
}

func (e *threadEncoder) EncodeGPU(frame GPUFrame, bgra []byte, quality int) (Encoded, error) {
	res := e.submit(encodeCall{useGPU: true, gpu: frame, width: frame.Width, height: frame.Height, bgra: bgra, quality: quality})
	return res.out, res.err
}

func (e *threadEncoder) Resync() {
	_ = e.submit(encodeCall{resync: true})
}

func (e *threadEncoder) Rebuild() {
	_ = e.submit(encodeCall{rebuild: true})
}

func (e *threadEncoder) SetForceCPUConvert(force bool) {
	_ = e.submit(encodeCall{setForceCPU: true, forceCPU: force})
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
