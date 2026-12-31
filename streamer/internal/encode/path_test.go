package encode

import "testing"

func TestEncoderPathLabelNamesHardwareAndConvert(t *testing.T) {
	if EncoderPathLabel("NVIDIA H.264 Encoder MFT", true, true) != "NVENC GPU" {
		t.Fatal(EncoderPathLabel("NVIDIA H.264 Encoder MFT", true, true))
	}
	if EncoderPathLabel("CMSH264EncoderMFT", false, false) != "SW" {
		t.Fatal(EncoderPathLabel("CMSH264EncoderMFT", false, false))
	}
	if EncoderPathLabel("Intel Quick Sync Video H.264 Encoder MFT", true, false) != "QSV CPU" {
		t.Fatal(EncoderPathLabel("Intel Quick Sync Video H.264 Encoder MFT", true, false))
	}
	if ConvertPathLabel(true) != "GPU-convert" || ConvertPathLabel(false) != "CPU-convert" {
		t.Fatal("convert path labels")
	}
}
