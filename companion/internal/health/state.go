package health

// Observation is one 2-minute health sample.
type Observation struct {
	MeshUp bool
}

// Decision is the failover action after debounce.
type Decision struct {
	MeshUp          bool
	WantTunnel      bool
	TearDownTunnel  bool
	ConsecutiveUp   int
	ConsecutiveDown int
	Reason          string
}

const DebounceCount = 2

// Machine is the mesh/DDNS failover state machine.
// Design: tear the reverse tunnel down after the mesh is confirmed up.
// Keepalive of an idle public SSH session is avoided.
type Machine struct {
	consecutiveUp   int
	consecutiveDown int
	tunnelWanted    bool
}

func NewMachine() *Machine {
	return &Machine{}
}

func (m *Machine) Snapshot() Decision {
	return Decision{
		MeshUp:          m.consecutiveDown == 0 && m.consecutiveUp > 0,
		WantTunnel:      m.tunnelWanted,
		ConsecutiveUp:   m.consecutiveUp,
		ConsecutiveDown: m.consecutiveDown,
	}
}

// Step applies one observation. Mesh must fail DebounceCount times before the
// tunnel is requested, and succeed DebounceCount times before it is torn down.
func (m *Machine) Step(obs Observation) Decision {
	if obs.MeshUp {
		m.consecutiveUp++
		m.consecutiveDown = 0
	} else {
		m.consecutiveDown++
		m.consecutiveUp = 0
	}

	decision := Decision{
		MeshUp:          obs.MeshUp,
		ConsecutiveUp:   m.consecutiveUp,
		ConsecutiveDown: m.consecutiveDown,
	}

	if !obs.MeshUp && m.consecutiveDown >= DebounceCount {
		m.tunnelWanted = true
		decision.WantTunnel = true
		decision.Reason = "mesh down after debounce; establish DDNS reverse tunnel"
		return decision
	}
	if obs.MeshUp && m.consecutiveUp >= DebounceCount && m.tunnelWanted {
		m.tunnelWanted = false
		decision.WantTunnel = false
		decision.TearDownTunnel = true
		decision.Reason = "mesh recovered after debounce; tear down DDNS reverse tunnel"
		return decision
	}

	decision.WantTunnel = m.tunnelWanted
	if m.tunnelWanted {
		decision.Reason = "holding DDNS reverse tunnel until mesh recovery is confirmed"
	} else if obs.MeshUp {
		decision.Reason = "mesh reachable; no tunnel"
	} else {
		decision.Reason = "mesh miss; waiting for debounce before opening tunnel"
	}
	return decision
}
