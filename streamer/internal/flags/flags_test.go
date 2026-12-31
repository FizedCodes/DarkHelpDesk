package flags

import "testing"

func TestDefaultsAreOn(t *testing.T) {
	d := Defaults()
	if !d.AudioJitter || !d.AudioLimiter || !d.MixerSessions || !d.HiddenTab || !d.ActiveMonitor || !d.MonitorStats || !d.GPUConvert || !d.StageDiag || !d.ViewerLayout || !d.KeepSession || !d.IdleVerify || !d.ViewerPriority || !d.CPUBackoff {
		t.Fatalf("every v1.23 flag must default ON: %+v", d)
	}
}

func TestParseBoolKillSwitch(t *testing.T) {
	if ParseBool("0", true) || ParseBool("false", true) || ParseBool("off", true) {
		t.Fatal("kill switch values must disable the feature")
	}
	if !ParseBool("", true) || !ParseBool("1", false) || !ParseBool("on", false) {
		t.Fatal("empty keeps default and truthy values enable")
	}
}

func TestApplyCLIOverridesEnv(t *testing.T) {
	off := false
	got := ApplyCLI(Defaults(), &off, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil)
	if got.AudioJitter {
		t.Fatal("CLI false must disable audio jitter")
	}
	if !got.GPUConvert {
		t.Fatal("unset CLI flags must keep defaults")
	}
}
