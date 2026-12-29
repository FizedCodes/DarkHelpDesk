//go:build !windows

package hoststats

func sampleLoad() Load {
	cpu := 12.5
	used := 4.0
	total := 16.0
	pct := 25.0
	return Load{
		CPUPercent: &cpu,
		RAMUsedGb:  &used,
		RAMTotalGb: &total,
		RAMPercent: &pct,
		SampledAt:  nowISO(),
		DeviceKind: "Unknown",
	}
}

func sampleProcesses() Snapshot {
	cpu := 1.5
	return Snapshot{
		Cores:        4,
		GPUAvailable: false,
		ElapsedMs:    200,
		Processes: []Process{
			{PID: 100, PPID: 1, Name: "stub.exe", Path: `C:\stub.exe`, Session: 1, CPU: &cpu, WS: 32 * 1024 * 1024},
		},
	}
}
