package main

import (
	"flag"
	"log"
	"runtime/debug"
	"time"

	"darkhelpdesk/streamer/internal/diag"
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
	flag.Parse()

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
	diag.Printf("DarkHelpDesk WebRTC streamer listening on %s codec=%s mic default %v", *listen, srv.Codec(), protocol.DefaultMicEnabled())
	if err := srv.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}
