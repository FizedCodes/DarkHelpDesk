package tunnel

import (
	"os/exec"
	"testing"
	"time"
)

func TestKillOneLegLeavesTheOtherAlive(t *testing.T) {
	a := &Leg{Name: "ipv6"}
	b := &Leg{Name: "ipv4"}
	if err := a.Start(exec.Command("sleep", "30")); err != nil {
		t.Fatal(err)
	}
	if err := b.Start(exec.Command("sleep", "30")); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && (!a.Alive() || !b.Alive()) {
		time.Sleep(20 * time.Millisecond)
	}
	if !a.Alive() || !b.Alive() {
		t.Fatal("both legs should be alive")
	}
	a.Kill()
	time.Sleep(50 * time.Millisecond)
	if a.Alive() {
		t.Fatal("killed leg stayed alive")
	}
	if !b.Alive() {
		t.Fatal("other leg was restarted or killed")
	}
	b.Kill()
}
