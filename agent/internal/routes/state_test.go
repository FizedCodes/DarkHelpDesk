package routes

import "testing"

func TestDecideParallelPaths(t *testing.T) {
	both := Decide(true, IPv6Up)
	if both.Session != "mesh" || both.LivePaths != 2 || !both.WantTunnel {
		t.Fatalf("mesh+ipv6: %+v", both)
	}
	ipv6Only := Decide(false, IPv6Up)
	if ipv6Only.Session != "ipv6" || ipv6Only.LivePaths != 1 || !ipv6Only.WantTunnel {
		t.Fatalf("mesh down ipv6 ok: %+v", ipv6Only)
	}
	none := Decide(false, IPv6Down)
	if none.Session != "none" || none.LivePaths != 0 || !none.WantTunnel {
		t.Fatalf("both down: %+v", none)
	}
	no6 := Decide(true, IPv6Unavailable)
	if no6.Session != "mesh" || no6.IPv6 != IPv6Unavailable || no6.WantTunnel {
		t.Fatalf("no ipv6: %+v", no6)
	}
	if ClassifyIPv6(false, true) != IPv6Unavailable {
		t.Fatal("expected unavailable")
	}
	bothTunnels := Decide(false, IPv6Up, true)
	if bothTunnels.LivePaths != 2 || bothTunnels.Session != "ipv6" {
		t.Fatalf("ipv6+ipv4: %+v", bothTunnels)
	}
	ipv4Only := Decide(false, IPv6Down, true)
	if ipv4Only.Session != "ipv4" || ipv4Only.LivePaths != 1 {
		t.Fatalf("ipv4 only: %+v", ipv4Only)
	}
}
