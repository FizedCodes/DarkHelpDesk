package flags

import "testing"

func TestDefaultsAreOn(t *testing.T) {
	d := Defaults()
	if !d.AudioJitter || !d.AudioLimiter || !d.MixerSessions || !d.HiddenTab || !d.ActiveMonitor || !d.MonitorStats || !d.GPUConvert || !d.StageDiag || !d.ViewerLayout || !d.KeepSession || !d.IdleVerify || !d.ViewerPriority || !d.CPUBackoff || !d.ParallelMonitors || !d.ZeroCopy || !d.CrossAdapterShare {
		t.Fatalf("every v1.23/v1.24 flag must default ON: %+v", d)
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
	got := ApplyCLI(Defaults(), &off, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil)
	if got.AudioJitter {
		t.Fatal("CLI false must disable audio jitter")
	}
	if !got.GPUConvert {
		t.Fatal("unset CLI flags must keep defaults")
	}
}

func TestV124KillSwitches(t *testing.T) {
	off := false
	got := ApplyCLI(Defaults(), nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, &off, &off, nil)
	if got.ParallelMonitors || got.ZeroCopy {
		t.Fatalf("CLI false must disable v1.24 flags: %+v", got)
	}
	if !got.GPUConvert || !got.CPUBackoff {
		t.Fatal("unrelated flags must stay on")
	}
	t.Setenv(ParallelMonitorsEnv, "0")
	t.Setenv(ZeroCopyEnv, "false")
	env := FromEnv()
	if env.ParallelMonitors || env.ZeroCopy {
		t.Fatalf("env kill switch must disable v1.24 flags: %+v", env)
	}
	if !env.ViewerPriority {
		t.Fatal("missing env vars must stay ON")
	}
}
