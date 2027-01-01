package encode

import "testing"

func TestSelectZeroCopyRequiresEveryGate(t *testing.T) {
	ok := ZeroCopyInput{FlagOn: true, Hardware: true, D3D11Aware: true, HaveGPUTexture: true}
	if !SelectZeroCopy(ok) {
		t.Fatal("all gates open must select zero-copy")
	}
	cases := []ZeroCopyInput{
		{FlagOn: false, Hardware: true, D3D11Aware: true, HaveGPUTexture: true},
		{FlagOn: true, Hardware: false, D3D11Aware: true, HaveGPUTexture: true},
		{FlagOn: true, Hardware: true, D3D11Aware: false, HaveGPUTexture: true},
		{FlagOn: true, Hardware: true, D3D11Aware: true, HaveGPUTexture: false},
		{FlagOn: true, Hardware: true, D3D11Aware: true, HaveGPUTexture: true, NeedScale: true},
		{FlagOn: true, Hardware: true, D3D11Aware: true, HaveGPUTexture: true, Failed: true},
	}
	for i, in := range cases {
		if SelectZeroCopy(in) {
			t.Fatalf("case %d must fall back to readback: %+v", i, in)
		}
	}
}

func TestConvertPathLabelZeroCopy(t *testing.T) {
	if got := ConvertPathLabel(ConvertGPU, true); got != ConvertGPUZeroCopy {
		t.Fatalf("zero-copy label=%s", got)
	}
	if got := ConvertPathLabel(ConvertGPU, false); got != "GPU" {
		t.Fatalf("gpu convert label=%s", got)
	}
	if got := ConvertPathLabel(ConvertCPU, false); got != "CPU" {
		t.Fatalf("cpu label=%s", got)
	}
}
