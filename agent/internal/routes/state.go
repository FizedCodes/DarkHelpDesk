package routes

// IPv6State is the warm reverse-tunnel status.
type IPv6State string

const (
	IPv6Up          IPv6State = "up"
	IPv6Down        IPv6State = "down"
	IPv6Unavailable IPv6State = "unavailable"
)

// Snapshot is one health observation.
type Snapshot struct {
	MeshUp     bool
	IPv6       IPv6State
	Session    string
	LivePaths  int
	WantTunnel bool
}

// Decide reports the parallel mesh + IPv6 state. The IPv6 tunnel stays wanted
// whenever IPv6 is usable. Mesh is never restarted by this decision.
func Decide(meshUp bool, ipv6 IPv6State) Snapshot {
	if ipv6 == "" {
		ipv6 = IPv6Down
	}
	live := 0
	if meshUp {
		live++
	}
	if ipv6 == IPv6Up {
		live++
	}
	if live > 3 {
		live = 3
	}
	session := "none"
	if meshUp {
		session = "mesh"
	} else if ipv6 == IPv6Up {
		session = "ipv6"
	}
	return Snapshot{
		MeshUp:     meshUp,
		IPv6:       ipv6,
		Session:    session,
		LivePaths:  live,
		WantTunnel: ipv6 != IPv6Unavailable,
	}
}

// ClassifyIPv6 maps a dial error to unavailable vs down.
func ClassifyIPv6(reachable bool, noIPv6 bool) IPv6State {
	if reachable {
		return IPv6Up
	}
	if noIPv6 {
		return IPv6Unavailable
	}
	return IPv6Down
}
