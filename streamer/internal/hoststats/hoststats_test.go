package hoststats

import "testing"

func TestSampleLoadAndProcessesReturnUsableSnapshots(t *testing.T) {
	load := SampleLoad()
	if load.SampledAt == "" {
		t.Fatal("load sample missing timestamp")
	}
	if load.CPUPercent == nil || load.RAMTotalGb == nil {
		t.Fatalf("expected CPU and RAM fields, got %+v", load)
	}
	snap := SampleProcesses()
	if snap.Cores < 1 {
		t.Fatalf("cores=%d", snap.Cores)
	}
	if len(snap.Processes) == 0 {
		t.Fatal("expected at least one process")
	}
}
