package health

import "testing"

func TestMeshUpNeverOpensTunnel(t *testing.T) {
	m := NewMachine()
	for i := 0; i < 5; i++ {
		d := m.Step(Observation{MeshUp: true})
		if d.WantTunnel || d.TearDownTunnel {
			t.Fatalf("tick %d: unexpected tunnel action %+v", i, d)
		}
	}
}

func TestMeshDownOpensTunnelAfterDebounce(t *testing.T) {
	m := NewMachine()
	first := m.Step(Observation{MeshUp: false})
	if first.WantTunnel {
		t.Fatal("first miss must not open the tunnel")
	}
	second := m.Step(Observation{MeshUp: false})
	if !second.WantTunnel {
		t.Fatal("second consecutive miss must open the tunnel")
	}
}

func TestFlappingIsDebounced(t *testing.T) {
	m := NewMachine()
	_ = m.Step(Observation{MeshUp: false})
	up := m.Step(Observation{MeshUp: true})
	if up.WantTunnel {
		t.Fatal("single recovery during debounce must not keep a tunnel request")
	}
	_ = m.Step(Observation{MeshUp: false})
	_ = m.Step(Observation{MeshUp: false})
	if !m.Snapshot().WantTunnel {
		t.Fatal("tunnel should be wanted after two downs")
	}
	// One mesh success is not enough to tear down.
	hold := m.Step(Observation{MeshUp: true})
	if hold.TearDownTunnel || !hold.WantTunnel {
		t.Fatalf("single mesh success must hold the tunnel: %+v", hold)
	}
	recover := m.Step(Observation{MeshUp: true})
	if !recover.TearDownTunnel || recover.WantTunnel {
		t.Fatalf("second mesh success must tear down: %+v", recover)
	}
}

func TestTunnelStaysDownWhileMeshStaysUp(t *testing.T) {
	m := NewMachine()
	_ = m.Step(Observation{MeshUp: true})
	_ = m.Step(Observation{MeshUp: true})
	d := m.Step(Observation{MeshUp: true})
	if d.WantTunnel {
		t.Fatal("stable mesh must not request a tunnel")
	}
}
