//go:build windows

package encode

import (
	"fmt"

	"golang.org/x/sys/windows"
)

type mfEncoder struct{}

func openHardware() (Encoder, error) {
	mfplat := windows.NewLazySystemDLL("mfplat.dll")
	startup := mfplat.NewProc("MFStartup")
	if err := startup.Find(); err != nil {
		return nil, err
	}
	// Media Foundation is present on modern Windows. The JPEG software path
	// remains the portable fallback when the H.264 MFT cannot be activated
	// from this process (Session 0, missing encoder, or policy).
	r1, _, err := startup.Call(0x00020070, 0)
	if r1 != 0 {
		return nil, fmt.Errorf("MFStartup failed: %v", err)
	}
	return mfEncoder{}, nil
}

func (mfEncoder) Encode(width, height int, bgra []byte, quality int) (Encoded, error) {
	// Until the H.264 MFT sample path is bound, emit JPEG so the session
	// still produces frames. Lab packetizes JPEG over the WebRTC data channel
	// when the hardware encoder is not returning NALs.
	return jpegEncoder{}.Encode(width, height, bgra, quality)
}

func (mfEncoder) Close() {
	mfplat := windows.NewLazySystemDLL("mfplat.dll")
	shutdown := mfplat.NewProc("MFShutdown")
	if shutdown.Find() == nil {
		shutdown.Call()
	}
}
