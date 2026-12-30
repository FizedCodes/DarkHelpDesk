package encode

import "testing"

func TestEncoderPathLabelNamesHardwareAndConvert(t *testing.T) {
	if EncoderPathLabel("NVIDIA H.264 Encoder MFT", true, true) != "NVENC GPU-convert" {
		t.Fatal(EncoderPathLabel("NVIDIA H.264 Encoder MFT", true, true))
	}
	if EncoderPathLabel("CMSH264EncoderMFT", false, false) != "SW CPU-convert" {
		t.Fatal(EncoderPathLabel("CMSH264EncoderMFT", false, false))
	}
	if EncoderPathLabel("Intel Quick Sync Video H.264 Encoder MFT", true, false) != "QSV CPU-convert" {
		t.Fatal(EncoderPathLabel("Intel Quick Sync Video H.264 Encoder MFT", true, false))
	}
	if ConvertPathLabel(true) != "GPU-convert" || ConvertPathLabel(false) != "CPU-convert" {
		t.Fatal("convert path labels")
	}
}
