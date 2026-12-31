package flags

import (
	"os"
	"strconv"
	"strings"
	"sync"
)

// Feature kill switches. Every flag defaults ON. Set the matching env var to
// 0/false/off, or pass the streamer CLI --flag=false, to restore v1.22.1 behavior
// for that item without a rebuild.
const (
	AudioJitterEnv      = "DHD_AUDIO_JITTER"
	AudioLimiterEnv     = "DHD_AUDIO_LIMITER"
	MixerSessionsEnv    = "DHD_MIXER_SESSIONS"
	HiddenTabEnv        = "DHD_HIDDEN_TAB"
	ActiveMonitorEnv    = "DHD_ACTIVE_MONITOR"
	MonitorStatsEnv     = "DHD_MONITOR_STATS"
	GPUConvertEnv       = "DHD_GPU_CONVERT"
	StageDiagEnv        = "DHD_STAGE_DIAG"
	ViewerLayoutEnv     = "DHD_VIEWER_LAYOUT"
	KeepSessionEnv      = "DHD_KEEP_SESSION"
	IdleVerifyEnv       = "DHD_IDLE_VERIFY"
	ViewerPriorityEnv   = "DHD_VIEWER_PRIORITY"
	CPUBackoffEnv       = "DHD_CPU_BACKOFF"
	ParallelMonitorsEnv = "DHD_PARALLEL_MONITORS"
	ZeroCopyEnv              = "DHD_ZERO_COPY"
	CrossAdapterShareEnv     = "DHD_CROSS_ADAPTER_SHARE"
)

// Set is the resolved on/off state for every v1.23.0 feature.
type Set struct {
	AudioJitter      bool `json:"audioJitter"`
	AudioLimiter     bool `json:"audioLimiter"`
	MixerSessions    bool `json:"mixerSessions"`
	HiddenTab        bool `json:"hiddenTab"`
	ActiveMonitor    bool `json:"activeMonitor"`
	MonitorStats     bool `json:"monitorStats"`
	GPUConvert       bool `json:"gpuConvert"`
	StageDiag        bool `json:"stageDiag"`
	ViewerLayout     bool `json:"viewerLayout"`
	KeepSession      bool `json:"keepSession"`
	IdleVerify       bool `json:"idleVerify"`
	ViewerPriority   bool `json:"viewerPriority"`
	CPUBackoff       bool `json:"cpuBackoff"`
	ParallelMonitors bool `json:"parallelMonitors"`
	ZeroCopy            bool `json:"zeroCopy"`
	CrossAdapterShare   bool `json:"crossAdapterShare"`
}

var (
	mu      sync.RWMutex
	current = Defaults()
)

// Defaults is every feature enabled.
func Defaults() Set {
	return Set{
		AudioJitter:      true,
		AudioLimiter:     true,
		MixerSessions:    true,
		HiddenTab:        true,
		ActiveMonitor:    true,
		MonitorStats:     true,
		GPUConvert:       true,
		StageDiag:        true,
		ViewerLayout:     true,
		KeepSession:      true,
		IdleVerify:       true,
		ViewerPriority:   true,
		CPUBackoff:       true,
		ParallelMonitors: true,
		ZeroCopy:          true,
		CrossAdapterShare: true,
	}
}

// ParseBool reports whether a flag/env value means ON. Empty keeps the default.
func ParseBool(raw string, fallback bool) bool {
	s := strings.TrimSpace(strings.ToLower(raw))
	if s == "" {
		return fallback
	}
	switch s {
	case "0", "false", "off", "no", "disable", "disabled":
		return false
	case "1", "true", "on", "yes", "enable", "enabled":
		return true
	}
	if n, err := strconv.Atoi(s); err == nil {
		return n != 0
	}
	return fallback
}

func envOr(name string, fallback bool) bool {
	return ParseBool(os.Getenv(name), fallback)
}

// FromEnv reads kill switches from the process environment. Missing vars stay ON.
func FromEnv() Set {
	d := Defaults()
	return Set{
		AudioJitter:      envOr(AudioJitterEnv, d.AudioJitter),
		AudioLimiter:     envOr(AudioLimiterEnv, d.AudioLimiter),
		MixerSessions:    envOr(MixerSessionsEnv, d.MixerSessions),
		HiddenTab:        envOr(HiddenTabEnv, d.HiddenTab),
		ActiveMonitor:    envOr(ActiveMonitorEnv, d.ActiveMonitor),
		MonitorStats:     envOr(MonitorStatsEnv, d.MonitorStats),
		GPUConvert:       envOr(GPUConvertEnv, d.GPUConvert),
		StageDiag:        envOr(StageDiagEnv, d.StageDiag),
		ViewerLayout:     envOr(ViewerLayoutEnv, d.ViewerLayout),
		KeepSession:      envOr(KeepSessionEnv, d.KeepSession),
		IdleVerify:       envOr(IdleVerifyEnv, d.IdleVerify),
		ViewerPriority:   envOr(ViewerPriorityEnv, d.ViewerPriority),
		CPUBackoff:       envOr(CPUBackoffEnv, d.CPUBackoff),
		ParallelMonitors: envOr(ParallelMonitorsEnv, d.ParallelMonitors),
		ZeroCopy:          envOr(ZeroCopyEnv, d.ZeroCopy),
		CrossAdapterShare: envOr(CrossAdapterShareEnv, d.CrossAdapterShare),
	}
}

// ApplyCLI overlays explicit CLI values. Nil pointers leave the env/default value.
func ApplyCLI(base Set, audioJitter, audioLimiter, mixerSessions, hiddenTab, activeMonitor, monitorStats, gpuConvert, stageDiag, viewerLayout, keepSession, idleVerify, viewerPriority, cpuBackoff, parallelMonitors, zeroCopy, crossAdapterShare *bool) Set {
	if audioJitter != nil {
		base.AudioJitter = *audioJitter
	}
	if audioLimiter != nil {
		base.AudioLimiter = *audioLimiter
	}
	if mixerSessions != nil {
		base.MixerSessions = *mixerSessions
	}
	if hiddenTab != nil {
		base.HiddenTab = *hiddenTab
	}
	if activeMonitor != nil {
		base.ActiveMonitor = *activeMonitor
	}
	if monitorStats != nil {
		base.MonitorStats = *monitorStats
	}
	if gpuConvert != nil {
		base.GPUConvert = *gpuConvert
	}
	if stageDiag != nil {
		base.StageDiag = *stageDiag
	}
	if viewerLayout != nil {
		base.ViewerLayout = *viewerLayout
	}
	if keepSession != nil {
		base.KeepSession = *keepSession
	}
	if idleVerify != nil {
		base.IdleVerify = *idleVerify
	}
	if viewerPriority != nil {
		base.ViewerPriority = *viewerPriority
	}
	if cpuBackoff != nil {
		base.CPUBackoff = *cpuBackoff
	}
	if parallelMonitors != nil {
		base.ParallelMonitors = *parallelMonitors
	}
	if zeroCopy != nil {
		base.ZeroCopy = *zeroCopy
	}
	if crossAdapterShare != nil {
		base.CrossAdapterShare = *crossAdapterShare
	}
	return base
}

// SetCurrent stores the process-wide flag set.
func SetCurrent(next Set) {
	mu.Lock()
	current = next
	mu.Unlock()
}

// Current returns the process-wide flag set.
func Current() Set {
	mu.RLock()
	defer mu.RUnlock()
	return current
}

// ResetForTest restores defaults.
func ResetForTest() {
	SetCurrent(Defaults())
}
