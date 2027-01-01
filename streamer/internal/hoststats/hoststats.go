package hoststats

import "time"

type Load struct {
	CPUPercent      *float64 `json:"cpuPercent"`
	RAMUsedGb       *float64 `json:"ramUsedGb"`
	RAMTotalGb      *float64 `json:"ramTotalGb"`
	RAMPercent      *float64 `json:"ramPercent"`
	GPUPercent      *float64 `json:"gpuPercent"`
	GPUTempC        *float64 `json:"gpuTempC"`
	VRAMUsedMb      *float64 `json:"vramUsedMb"`
	VRAMTotalMb     *float64 `json:"vramTotalMb"`
	SampledAt       string   `json:"sampledAt"`
	BatteryPercent  *int     `json:"batteryPercent"`
	BatteryCharging *bool    `json:"batteryCharging"`
	BatteryPlugged  *bool    `json:"batteryPluggedIn"`
	DeviceKind      string   `json:"deviceKind"`
}

type Process struct {
	PID     int      `json:"pid"`
	PPID    int      `json:"ppid"`
	Name    string   `json:"name"`
	Path    string   `json:"path"`
	Session int      `json:"session"`
	CPU     *float64 `json:"cpu"`
	WS      float64  `json:"ws"`
	IO      *float64 `json:"io"`
	GPU     *float64 `json:"gpu"`
}

type Snapshot struct {
	Cores        int       `json:"cores"`
	GPUAvailable bool      `json:"gpuAvailable"`
	ElapsedMs    int       `json:"elapsedMs"`
	Processes    []Process `json:"processes"`
}

func SampleLoad() Load {
	return sampleLoad()
}

func SampleProcesses() Snapshot {
	return sampleProcesses()
}

func nowISO() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

func f64(v float64) *float64 { return &v }
