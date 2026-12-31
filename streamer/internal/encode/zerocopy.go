package encode

// ConvertGPUZeroCopy is the convert/encoder label shown when the captured
// texture stays on the GPU through NV12 conversion and hardware encode.
const ConvertGPUZeroCopy = "GPU zero-copy"

// ZeroCopyInput is the selection state for the GPU zero-copy path.
type ZeroCopyInput struct {
	FlagOn         bool
	Hardware       bool
	D3D11Aware     bool
	HaveGPUTexture bool
	NeedScale      bool
	Failed         bool
}

// SelectZeroCopy reports whether this frame should stay on the GPU. Any missing
// requirement falls back to the v1.23 readback path.
func SelectZeroCopy(in ZeroCopyInput) bool {
	if !in.FlagOn || in.Failed {
		return false
	}
	if !in.Hardware || !in.D3D11Aware || !in.HaveGPUTexture {
		return false
	}
	if in.NeedScale {
		return false
	}
	return true
}

// ConvertPathLabel maps the internal convert path onto the viewer tile label.
func ConvertPathLabel(path ConvertPath, zeroCopy bool) string {
	if zeroCopy {
		return ConvertGPUZeroCopy
	}
	if path == ConvertGPU {
		return "GPU"
	}
	return "CPU"
}
