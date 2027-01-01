package health

import (
	"net"
	"testing"
	"time"
)

func TestProbePrefersTailscale(t *testing.T) {
	p := Prober{
		TailscaleHost: "lab.example",
		ZeroTierIP:    "10.241.0.2",
		ProbePort:     3844,
		Timeout:       time.Second,
		Dial: func(network, address string, timeout time.Duration) (net.Conn, error) {
			if address == "lab.example:3844" {
				c1, c2 := net.Pipe()
				_ = c2.Close()
				return c1, nil
			}
			return nil, errString("should not dial zerotier")
		},
	}
	got := p.Probe()
	if !got.MeshUp || got.Via != "tailscale" {
		t.Fatalf("%+v", got)
	}
}

func TestProbeFallsBackToZeroTierPeer(t *testing.T) {
	p := Prober{
		TailscaleHost: "lab.example",
		ZeroTierIP:    "10.241.0.2",
		ProbePort:     3844,
		Dial: func(network, address string, timeout time.Duration) (net.Conn, error) {
			return nil, errString("down")
		},
		PeerCheck: func(labIP string) bool { return labIP == "10.241.0.2" },
	}
	got := p.Probe()
	if !got.MeshUp || got.Via != "zerotier-peer" {
		t.Fatalf("%+v", got)
	}
}

func TestPeerOutputHasLab(t *testing.T) {
	out := "200 peers\nfcbaeb9b6c 10.241.0.2 12 DIRECT 3\n"
	if !PeerOutputHasLab(out, "10.241.0.2") {
		t.Fatal("expected lab peer")
	}
	if PeerOutputHasLab(out, "10.241.0.9") {
		t.Fatal("did not expect other ip")
	}
}

type errString string

func (e errString) Error() string { return string(e) }
