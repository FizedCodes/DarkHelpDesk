package capture

// WantAllMonitors reports whether the viewer asked for the combined desktop.
func WantAllMonitors(monitorID string) bool {
	return monitorID == "" || monitorID == "all"
}

// ShouldCaptureMonitor reports whether this output should be duplicated, read
// back, and converted for the current viewer selection.
func ShouldCaptureMonitor(selected, id string) bool {
	if WantAllMonitors(selected) {
		return true
	}
	return selected == id
}

// CaptureSelection describes which outputs stay live after a monitor change.
type CaptureSelection struct {
	Active  []string
	Stopped []string
}

// PlanCaptureSelection starts capture for newly selected outputs and stops the
// rest so a single-monitor view does not keep unused duplications alive.
func PlanCaptureSelection(selected string, ids []string) CaptureSelection {
	plan := CaptureSelection{}
	for _, id := range ids {
		if ShouldCaptureMonitor(selected, id) {
			plan.Active = append(plan.Active, id)
			continue
		}
		plan.Stopped = append(plan.Stopped, id)
	}
	return plan
}
