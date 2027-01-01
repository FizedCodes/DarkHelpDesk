package capture

import (
	"strings"
	"testing"
)

func optimusCandidatesEnumeratedSwapped() []DXGIOutputCandidate {
	laptop := DesktopRect{Left: 0, Top: 0, Right: 1920, Bottom: 1080}
	external := DesktopRect{Left: 1920, Top: 0, Right: 3840, Bottom: 1080}
	// Optimus DXGI often lists the Intel panel on NVIDIA and the NVIDIA
	// external display on Intel. Owner LUIDs disagree with that listing.
	return []DXGIOutputCandidate{
		{AdapterLUID: 0x10DE01, AdapterName: "NVIDIA GeForce GTX 1070", Vendor: 0x10DE, DeviceName: `\\.\DISPLAY1`, MonitorHandle: 0x1001, Desktop: laptop, Attached: true},
		{AdapterLUID: 0x808601, AdapterName: "Intel(R) UHD Graphics", Vendor: 0x8086, DeviceName: `\\.\DISPLAY2`, MonitorHandle: 0x1002, Desktop: external, Attached: true},
		{AdapterLUID: 0x808601, AdapterName: "Intel(R) UHD Graphics", Vendor: 0x8086, DeviceName: `\\.\DISPLAY1`, MonitorHandle: 0x1001, Desktop: laptop, Attached: true},
		{AdapterLUID: 0x10DE01, AdapterName: "NVIDIA GeForce GTX 1070", Vendor: 0x10DE, DeviceName: `\\.\DISPLAY2`, MonitorHandle: 0x1002, Desktop: external, Attached: true},
	}
}

func optimusOwners() []DisplayOwner {
	return []DisplayOwner{
		{GDIName: `\\.\DISPLAY1`, TargetLUID: 0x808601, SourceLUID: 0x10DE01},
		{GDIName: `\\.\DISPLAY2`, TargetLUID: 0x10DE01, SourceLUID: 0x808601},
	}
}

func TestAssignMonitorAdaptersPrefersDisplayConfigTargetWhenEnumerationDisagrees(t *testing.T) {
	choices := AssignMonitorAdapters(optimusCandidatesEnumeratedSwapped(), optimusOwners())
	if len(choices) != 2 {
		t.Fatalf("expected 2 monitors, got %d", len(choices))
	}
	byName := map[string]MonitorCaptureChoice{}
	for _, choice := range choices {
		byName[choice.GDIName] = choice
	}
	laptop := byName[`\\.\DISPLAY1`]
	if laptop.CaptureLUID != 0x808601 || laptop.CaptureVendor != 0x8086 {
		t.Fatalf("laptop panel must capture on Intel target LUID, got %+v", laptop)
	}
	if laptop.OwnerLUID != 0x808601 {
		t.Fatalf("laptop owner must be DisplayConfig target, got %#x", laptop.OwnerLUID)
	}
	external := byName[`\\.\DISPLAY2`]
	if external.CaptureLUID != 0x10DE01 || external.CaptureVendor != 0x10DE {
		t.Fatalf("external display must capture on NVIDIA target LUID, got %+v", external)
	}
	if PlannedCaptureEncoder(external.CaptureVendor) != "NVENC" {
		t.Fatal("NVIDIA display must plan NVENC")
	}
	if PlannedCaptureEncoder(laptop.CaptureVendor) != "QSV" {
		t.Fatal("Intel display must plan Quick Sync")
	}
}

func TestAssignMonitorAdaptersDoesNotUseFirstEnumeratedAdapter(t *testing.T) {
	cands := []DXGIOutputCandidate{
		{AdapterLUID: 0x10DE01, AdapterName: "NVIDIA GeForce GTX 1070", Vendor: 0x10DE, DeviceName: `\\.\DISPLAY1`, MonitorHandle: 7, Desktop: DesktopRect{0, 0, 1920, 1080}, Attached: true},
	}
	owners := []DisplayOwner{{GDIName: `\\.\DISPLAY1`, TargetLUID: 0x808601, SourceLUID: 0x808601}}
	choices := AssignMonitorAdapters(cands, owners)
	if len(choices) != 1 {
		t.Fatalf("got %d choices", len(choices))
	}
	if choices[0].CaptureLUID != 0x808601 {
		t.Fatalf("owner LUID must win over the first DXGI listing, got %#x", choices[0].CaptureLUID)
	}
	if choices[0].EnumeratedLUID != 0x10DE01 {
		t.Fatalf("diag must keep the DXGI listing LUID, got %#x", choices[0].EnumeratedLUID)
	}
}

func TestOwnerAdapterLUIDPrefersTargetOverSource(t *testing.T) {
	got := OwnerAdapterLUID(DisplayOwner{TargetLUID: 0x10DE01, SourceLUID: 0x808601})
	if got != 0x10DE01 {
		t.Fatalf("scanout owner must be the target LUID, got %#x", got)
	}
}

func TestOutputsMatchByHandleThenDesktop(t *testing.T) {
	a := DXGIOutputCandidate{MonitorHandle: 9, Desktop: DesktopRect{0, 0, 1920, 1080}}
	b := DXGIOutputCandidate{MonitorHandle: 9, Desktop: DesktopRect{1920, 0, 3840, 1080}}
	if !OutputsMatch(a, b) {
		t.Fatal("same monitor handle must match even if coords were listed differently")
	}
	c := DXGIOutputCandidate{DeviceName: `\\.\DISPLAY2`, Desktop: DesktopRect{1920, 0, 3840, 1080}}
	d := DXGIOutputCandidate{Desktop: DesktopRect{1920, 0, 3840, 1080}}
	if !OutputsMatch(c, d) {
		t.Fatal("DesktopCoordinates must match when the handle is missing")
	}
}

func TestFormatMonitorAdapterDiagIncludesRequiredFields(t *testing.T) {
	line := FormatMonitorAdapterDiag(MonitorCaptureChoice{
		GDIName:         `\\.\DISPLAY2`,
		DXGIAdapterName: "NVIDIA GeForce GTX 1070",
		DXGIAdapterLUID: 0x10DE01,
		OwnerLUID:       0x10DE01,
		CaptureLUID:     0x10DE01,
		CaptureVendor:   0x10DE,
		Reason:          "DisplayConfig target LUID matches DXGI output DesktopCoordinates/monitor handle",
	}, "NVENC", "")
	for _, part := range []string{`gdi=\\.\DISPLAY2`, "dxgiAdapter=NVIDIA GeForce GTX 1070", "dxgiLUID=0x10de01", "ownerLUID=0x10de01", "captureLUID=0x10de01", "encoder=NVENC", "reason="} {
		if !strings.Contains(line, part) {
			t.Fatalf("diag line missing %q: %s", part, line)
		}
	}
}
