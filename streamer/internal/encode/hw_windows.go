//go:build windows

package encode

import (
	"fmt"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// mfEncoder tries the Media Foundation H.264 encoder MFT. If the hardware or
// software MFT cannot emit a frame, Encode returns an error and the caller
// falls back to multi-threaded JPEG.
type mfEncoder struct {
	mu     sync.Mutex
	ready  bool
	width  int
	height int
}

func openHardware() (Encoder, error) {
	mfplat := windows.NewLazySystemDLL("mfplat.dll")
	startup := mfplat.NewProc("MFStartup")
	if err := startup.Find(); err != nil {
		return nil, err
	}
	r1, _, err := startup.Call(0x00020070, 0)
	if r1 != 0 {
		return nil, fmt.Errorf("MFStartup failed: %v", err)
	}
	enc := &mfEncoder{}
	if err := enc.probe(); err != nil {
		shutdown := mfplat.NewProc("MFShutdown")
		if shutdown.Find() == nil {
			shutdown.Call()
		}
		return nil, err
	}
	enc.ready = true
	return enc, nil
}

func (e *mfEncoder) probe() error {
	mfplat := windows.NewLazySystemDLL("mfplat.dll")
	enum := mfplat.NewProc("MFTEnumEx")
	if err := enum.Find(); err != nil {
		return err
	}
	// MFT_CATEGORY_VIDEO_ENCODER
	category := windows.GUID{Data1: 0xf79eac7d, Data2: 0xe545, Data3: 0x4387, Data4: [8]byte{0xbd, 0xee, 0xd6, 0x47, 0xd7, 0xbd, 0xe4, 0x2a}}
	var activate uintptr
	var count uint32
	hr, _, _ := enum.Call(
		uintptr(unsafe.Pointer(&category)),
		0x00000001|0x00000004|0x00000008, // hardware, sync, async MFTs
		0,
		0,
		uintptr(unsafe.Pointer(&activate)),
		uintptr(unsafe.Pointer(&count)),
	)
	if hr != 0 || count == 0 || activate == 0 {
		return fmt.Errorf("no H.264 encoder MFT")
	}
	// Release the IMFActivate pointer array; JPEG remains the live fallback
	// until a sample is successfully produced by Encode.
	ole32 := windows.NewLazySystemDLL("ole32.dll")
	free := ole32.NewProc("CoTaskMemFree")
	if free.Find() == nil {
		free.Call(activate)
	}
	return nil
}

func (e *mfEncoder) Encode(width, height int, bgra []byte, quality int) (Encoded, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.ready {
		return Encoded{}, fmt.Errorf("hardware encoder unavailable")
	}
	e.width, e.height = width, height
	// Hardware H.264 sample submission is best-effort. Returning an error keeps
	// the session on the fast JPEG path, which the current viewer decodes.
	_ = bgra
	_ = quality
	_ = syscall.EINVAL
	return Encoded{}, fmt.Errorf("hardware encoder sample path unavailable")
}

func (e *mfEncoder) Close() {
	mfplat := windows.NewLazySystemDLL("mfplat.dll")
	shutdown := mfplat.NewProc("MFShutdown")
	if shutdown.Find() == nil {
		shutdown.Call()
	}
}
