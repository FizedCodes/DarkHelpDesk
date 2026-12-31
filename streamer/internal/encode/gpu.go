package encode

// GPUFrame is a captured D3D11 BGRA texture that can skip CPU readback.
type GPUFrame struct {
	Texture     uintptr
	Device      uintptr
	Width       int
	Height      int
	AdapterLUID uint64
}

// GPUEncoder encodes from a D3D11 texture when the hardware path supports it.
type GPUEncoder interface {
	EncodeGPU(frame GPUFrame, bgra []byte, quality int) (Encoded, error)
}

// AdapterBinder lets an encoder create its D3D11 device on the capture adapter.
type AdapterBinder interface {
	BindAdapter(luid uint64, vendorID uint32)
}

// EncodeMaybeGPU uses the GPU texture path when both sides support it.
func EncodeMaybeGPU(enc Encoder, width, height int, bgra []byte, quality int, frame GPUFrame) (Encoded, error) {
	if frame.Texture != 0 && frame.Device != 0 {
		if gpu, ok := enc.(GPUEncoder); ok {
			out, err := gpu.EncodeGPU(frame, bgra, quality)
			if err == nil {
				return out, nil
			}
		}
	}
	return enc.Encode(width, height, bgra, quality)
}

// BindEncoderAdapter selects the capture adapter for hardware encode.
func BindEncoderAdapter(enc Encoder, luid uint64, vendorID uint32) {
	if binder, ok := enc.(AdapterBinder); ok {
		binder.BindAdapter(luid, vendorID)
	}
}

// CaptureDeviceBinder lets an encoder reuse the capture D3D11 device.
type CaptureDeviceBinder interface {
	BindCaptureDevice(device, context uintptr)
}

// BindCaptureDevice shares the capture adapter device with the encoder.
func BindCaptureDevice(enc Encoder, device, context uintptr) {
	if device == 0 {
		return
	}
	if binder, ok := enc.(CaptureDeviceBinder); ok {
		binder.BindCaptureDevice(device, context)
	}
}
