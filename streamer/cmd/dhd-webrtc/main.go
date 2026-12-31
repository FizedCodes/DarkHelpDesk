package main

import (
	"flag"
	"log"
	"runtime/debug"
	"time"

	"darkhelpdesk/streamer/internal/diag"
	"darkhelpdesk/streamer/internal/flags"
	"darkhelpdesk/streamer/internal/input"
	"darkhelpdesk/streamer/internal/protocol"
	"darkhelpdesk/streamer/internal/session"
)

func main() {
	debug.SetGCPercent(50)
	debug.SetMemoryLimit(256 << 20)

	listen := flag.String("listen", "127.0.0.1:5910", "loopback listen address")
	monitor := flag.String("monitor", "all", "monitor id or all")
	fps := flag.Int("fps", 60, "target frames per second")
	lowData := flag.Bool("low-data", false, "reduce fps and JPEG quality")
	idleTimeout := flag.Duration("idle-timeout", 3*time.Minute, "exit after this idle period with no viewers; 0 disables")
	audioJitter := flag.Bool("audio-jitter", true, "viewer/capture audio jitter concealment; false restores v1.22.1")
	audioLimiter := flag.Bool("audio-limiter", true, "post-mix output limiter; false restores v1.22.1")
	mixerSessions := flag.Bool("mixer-sessions", true, "group WASAPI sessions by process tree/exe; false restores v1.22.1")
	hiddenTab := flag.Bool("hidden-tab", true, "hidden-tab keepalive hints; false restores v1.22.1")
	activeMonitor := flag.Bool("active-monitor", true, "foreground fallback and 500ms dwell; false restores v1.22.1")
	monitorStats := flag.Bool("monitor-stats", true, "sent-frame per-monitor stats; false restores v1.22.1")
	gpuConvert := flag.Bool("gpu-convert", true, "GPU BGRA to NV12 conversion; false restores the v1.22.1 CPU path")
	stageDiag := flag.Bool("stage-diag", true, "per-stage diagnostics and slowed-by verdict; false restores v1.22.1")
	viewerLayout := flag.Bool("viewer-layout", true, "v1.23 viewer layout hints; false restores v1.22.1")
	keepSession := flag.Bool("keep-session", true, "keep a live viewer when a module opens a control tunnel; false restores v1.22.1")
	idleVerify := flag.Bool("idle-verify", true, "verify DXGI idle with a sampled frame hash; false restores v1.23.0 idle skip")
	viewerPriority := flag.Bool("viewer-priority", true, "honor viewer priorityMonitor over host cursor; false restores host-mouse priority")
	cpuBackoff := flag.Bool("cpu-backoff", true, "drop the non-priority monitor to 10 FPS when host CPU stays saturated; false restores the 30 FPS inactive cap")
	parallelMonitors := flag.Bool("parallel-monitors", true, "capture/convert/encode/send each monitor on its own pipeline; false restores the v1.23 serial loop")
	zeroCopy := flag.Bool("zero-copy", true, "keep captured frames on the GPU through NV12 convert and hardware encode; false restores the v1.23 readback path")
	crossAdapterShare := flag.Bool("cross-adapter-share", true, "copy a hybrid-laptop frame GPU-to-GPU onto the encoder adapter; false restores CPU readback")
	flag.Parse()

	base := flags.FromEnv()
	passed := map[string]bool{}
	flag.Visit(func(f *flag.Flag) { passed[f.Name] = true })
	pick := func(name string, value *bool) *bool {
		if passed[name] {
			return value
		}
		return nil
	}
	flags.SetCurrent(flags.ApplyCLI(base, pick("audio-jitter", audioJitter), pick("audio-limiter", audioLimiter), pick("mixer-sessions", mixerSessions), pick("hidden-tab", hiddenTab), pick("active-monitor", activeMonitor), pick("monitor-stats", monitorStats), pick("gpu-convert", gpuConvert), pick("stage-diag", stageDiag), pick("viewer-layout", viewerLayout), pick("keep-session", keepSession), pick("idle-verify", idleVerify), pick("viewer-priority", viewerPriority), pick("cpu-backoff", cpuBackoff), pick("parallel-monitors", parallelMonitors), pick("zero-copy", zeroCopy), pick("cross-adapter-share", crossAdapterShare)))

	diag.Init()
	defer diag.Close()
	defer diag.Recover("main")
	input.EnablePerMonitorDPI()
	srv, err := session.New(session.Options{
		Listen:      *listen,
		Monitor:     *monitor,
		FPS:         *fps,
		LowData:     *lowData,
		IdleTimeout: *idleTimeout,
	})
	if err != nil {
		diag.Errorf("startup failed: %v", err)
		log.Fatal(err)
	}
	defer srv.Close()
	cur := flags.Current()
	diag.Printf("DarkHelpDesk WebRTC streamer listening on %s codec=%s mic default %v flags=%+v", *listen, srv.Codec(), protocol.DefaultMicEnabled(), cur)
	if err := srv.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}
