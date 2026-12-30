package capture

import "testing"

func TestShouldCaptureMonitorSkipsUnselectedOutputs(t *testing.T) {
	if !ShouldCaptureMonitor("all", "monitor-2") || !ShouldCaptureMonitor("", "monitor-1") {
		t.Fatal("All view must capture every monitor")
	}
	if !ShouldCaptureMonitor("monitor-1", "monitor-1") {
		t.Fatal("selected monitor must stay active")
	}
	if ShouldCaptureMonitor("monitor-1", "monitor-2") {
		t.Fatal("unselected monitor must not be captured")
	}
}

func TestPlanCaptureSelectionStartsAndStopsOutputs(t *testing.T) {
	ids := []string{"monitor-1", "monitor-2"}
	one := PlanCaptureSelection("monitor-2", ids)
	if len(one.Active) != 1 || one.Active[0] != "monitor-2" {
		t.Fatalf("single monitor active=%v", one.Active)
	}
	if len(one.Stopped) != 1 || one.Stopped[0] != "monitor-1" {
		t.Fatalf("single monitor stopped=%v", one.Stopped)
	}
	all := PlanCaptureSelection("all", ids)
	if len(all.Active) != 2 || len(all.Stopped) != 0 {
		t.Fatalf("All view must keep every output active: %+v", all)
	}
}
