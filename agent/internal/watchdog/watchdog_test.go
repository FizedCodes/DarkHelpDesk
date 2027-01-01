package watchdog

import "testing"

type fakeServices struct {
	running map[string]bool
	started []string
}

func (f *fakeServices) Running(name string) (bool, error) { return f.running[name], nil }
func (f *fakeServices) Start(name string) error {
	f.started = append(f.started, name)
	f.running[name] = true
	return nil
}

type fakeTasks struct {
	exists  bool
	created int
}

func (f *fakeTasks) Exists(string) (bool, error) { return f.exists, nil }
func (f *fakeTasks) Create(string) error {
	f.created++
	f.exists = true
	return nil
}

func TestEnsureServiceStartsStoppedSshd(t *testing.T) {
	ctl := &fakeServices{running: map[string]bool{"sshd": false}}
	started, err := EnsureService(ctl, SshdService)
	if err != nil || !started {
		t.Fatalf("started=%v err=%v", started, err)
	}
	if len(ctl.started) != 1 || ctl.started[0] != "sshd" {
		t.Fatalf("started %v", ctl.started)
	}
	started, err = EnsureService(ctl, SshdService)
	if err != nil || started {
		t.Fatalf("second ensure started=%v err=%v", started, err)
	}
}

func TestEnsureTaskRecreatesMissingWatchdog(t *testing.T) {
	ctl := &fakeTasks{}
	created, err := EnsureTask(ctl, TaskName)
	if err != nil || !created || ctl.created != 1 {
		t.Fatalf("created=%v count=%d err=%v", created, ctl.created, err)
	}
	created, err = EnsureTask(ctl, TaskName)
	if err != nil || created || ctl.created != 1 {
		t.Fatalf("idempotent created=%v count=%d err=%v", created, ctl.created, err)
	}
}
