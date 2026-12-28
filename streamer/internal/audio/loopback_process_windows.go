//go:build windows

package audio

import (
	"fmt"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/winptr"
	"github.com/go-ole/go-ole"
	"github.com/moutend/go-wca/pkg/wca"
	"golang.org/x/sys/windows"
)

const (
	vtBlob                                      = 65
	audioClientActivationTypeProcessLoopback    = 1
	processLoopbackModeExcludeTargetProcessTree = 1
	sOK                                         = 0
)

var (
	iidActivateCompletion = ole.NewGUID("{41D949AB-9862-444A-80F6-C261334DA5EB}")
	iidIUnknown           = ole.NewGUID("{00000000-0000-0000-C000-000000000046}")
	iidIAgileObject       = ole.NewGUID("{94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90}")
)

type activateParams struct {
	ActivationType uint32
	TargetPID      uint32
	LoopbackMode   uint32
}

type propVariantBlob struct {
	VT        uint16
	Reserved1 uint16
	Reserved2 uint16
	Reserved3 uint16
	CbSize    uint32
	_         uint32
	PBlobData uintptr
}

type completionHandler struct {
	vtbl *completionVtbl
	refs uint32
	done chan activateOutcome
}

type completionVtbl struct {
	QueryInterface    uintptr
	AddRef            uintptr
	Release           uintptr
	ActivateCompleted uintptr
}

type activateOutcome struct {
	client *wca.IAudioClient
	err    error
}

type asyncOperation struct {
	vtbl *asyncOpVtbl
}

type asyncOpVtbl struct {
	QueryInterface    uintptr
	AddRef            uintptr
	Release           uintptr
	GetActivateResult uintptr
}

func openProcessLoopback() (*loopClient, error) {
	params := activateParams{
		ActivationType: audioClientActivationTypeProcessLoopback,
		TargetPID:      uint32(windows.GetCurrentProcessId()),
		LoopbackMode:   processLoopbackModeExcludeTargetProcessTree,
	}
	variant := propVariantBlob{
		VT:        vtBlob,
		CbSize:    uint32(unsafe.Sizeof(params)),
		PBlobData: uintptr(unsafe.Pointer(&params)),
	}
	handler := newCompletionHandler()
	path, err := windows.UTF16PtrFromString(`VAD\Process_Loopback`)
	if err != nil {
		return nil, err
	}
	var op *asyncOperation
	proc := windows.NewLazySystemDLL("mmdevapi.dll").NewProc("ActivateAudioInterfaceAsync")
	hr, _, _ := proc.Call(
		uintptr(unsafe.Pointer(path)),
		uintptr(unsafe.Pointer(wca.IID_IAudioClient)),
		uintptr(unsafe.Pointer(&variant)),
		uintptr(unsafe.Pointer(handler)),
		uintptr(unsafe.Pointer(&op)),
	)
	if hr != sOK {
		return nil, fmt.Errorf("ActivateAudioInterfaceAsync 0x%x", hr)
	}
	if op != nil {
		defer releaseUnknown(uintptr(unsafe.Pointer(op)))
	}
	select {
	case outcome := <-handler.done:
		if outcome.err != nil {
			return nil, outcome.err
		}
		return startProcessClient(outcome.client)
	case <-time.After(3 * time.Second):
		return nil, fmt.Errorf("process loopback activation timed out")
	}
}

func startProcessClient(client *wca.IAudioClient) (*loopClient, error) {
	if client == nil {
		return nil, fmt.Errorf("process loopback client missing")
	}
	format := wca.WAVEFORMATEX{
		WFormatTag:      3, // IEEE float
		NChannels:       2,
		NSamplesPerSec:  CanonicalRate,
		WBitsPerSample:  32,
		NBlockAlign:     8,
		NAvgBytesPerSec: CanonicalRate * 8,
	}
	flags := uint32(wca.AUDCLNT_STREAMFLAGS_LOOPBACK | wca.AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | wca.AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY)
	if err := client.Initialize(wca.AUDCLNT_SHAREMODE_SHARED, flags, 10_000_000, 0, &format, nil); err != nil {
		client.Release()
		return nil, err
	}
	out := &loopClient{client: client, format: Format{SampleRate: CanonicalRate, Channels: 2, Bits: 32, Float: true}}
	if err := client.GetService(wca.IID_IAudioCaptureClient, &out.capture); err != nil {
		client.Release()
		return nil, err
	}
	if err := client.Start(); err != nil {
		out.capture.Release()
		client.Release()
		return nil, err
	}
	diag.Printf("audio mode=process-loopback exclude pid=%d", windows.GetCurrentProcessId())
	return out, nil
}

var (
	completionOnce  sync.Once
	completionTable completionVtbl
)

func completionVtable() *completionVtbl {
	completionOnce.Do(func() {
		completionTable = completionVtbl{
			QueryInterface:    syscall.NewCallback(completionQueryInterface),
			AddRef:            syscall.NewCallback(completionAddRef),
			Release:           syscall.NewCallback(completionRelease),
			ActivateCompleted: syscall.NewCallback(completionActivateCompleted),
		}
	})
	return &completionTable
}

func newCompletionHandler() *completionHandler {
	h := &completionHandler{refs: 1, done: make(chan activateOutcome, 1)}
	h.vtbl = completionVtable()
	return h
}

func completionQueryInterface(this uintptr, riid uintptr, out uintptr) uintptr {
	if out == 0 {
		return 0x80004003
	}
	guid := (*ole.GUID)(winptr.FromUintptr(riid))
	if guid == nil {
		return 0x80004003
	}
	if ole.IsEqualGUID(guid, iidIUnknown) || ole.IsEqualGUID(guid, iidActivateCompletion) || ole.IsEqualGUID(guid, iidIAgileObject) {
		*(*uintptr)(winptr.FromUintptr(out)) = this
		completionAddRef(this)
		return sOK
	}
	*(*uintptr)(winptr.FromUintptr(out)) = 0
	return 0x80004002
}

func completionAddRef(this uintptr) uintptr {
	h := (*completionHandler)(winptr.FromUintptr(this))
	if h == nil {
		return 0
	}
	h.refs++
	return uintptr(h.refs)
}

func completionRelease(this uintptr) uintptr {
	h := (*completionHandler)(winptr.FromUintptr(this))
	if h == nil {
		return 0
	}
	if h.refs > 0 {
		h.refs--
	}
	return uintptr(h.refs)
}

func completionActivateCompleted(this uintptr, op uintptr) uintptr {
	h := (*completionHandler)(winptr.FromUintptr(this))
	if h == nil {
		return 0x80004003
	}
	var activateHR uintptr
	var unk uintptr
	async := (*asyncOperation)(winptr.FromUintptr(op))
	if async == nil || async.vtbl == nil {
		return 0x80004003
	}
	hr, _, _ := syscall.SyscallN(async.vtbl.GetActivateResult, op, uintptr(unsafe.Pointer(&activateHR)), uintptr(unsafe.Pointer(&unk)))
	outcome := activateOutcome{}
	if hr != sOK {
		outcome.err = fmt.Errorf("GetActivateResult 0x%x", hr)
	} else if activateHR != sOK {
		outcome.err = fmt.Errorf("process loopback activate 0x%x", activateHR)
	} else if unk == 0 {
		outcome.err = fmt.Errorf("process loopback returned no client")
	} else {
		outcome.client = (*wca.IAudioClient)(winptr.FromUintptr(unk))
	}
	select {
	case h.done <- outcome:
	default:
	}
	return sOK
}

func releaseUnknown(unk uintptr) {
	if unk == 0 {
		return
	}
	vtbl := *(**[3]uintptr)(winptr.FromUintptr(unk))
	syscall.SyscallN(vtbl[2], unk)
}
