package main

import (
	"flag"
	"log"
	"os"

	"darkhelpdesk/streamer/internal/protocol"
	"darkhelpdesk/streamer/internal/session"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:5910", "loopback listen address")
	monitor := flag.String("monitor", "all", "monitor id or all")
	fps := flag.Int("fps", 30, "target frames per second")
	lowData := flag.Bool("low-data", false, "reduce fps and JPEG quality")
	flag.Parse()

	log.SetOutput(os.Stderr)
	srv, err := session.New(session.Options{
		Listen:  *listen,
		Monitor: *monitor,
		FPS:     *fps,
		LowData: *lowData,
	})
	if err != nil {
		log.Fatal(err)
	}
	defer srv.Close()
	log.Printf("DarkHelpDesk WebRTC streamer listening on %s (mic default %v)", *listen, protocol.DefaultMicEnabled())
	if err := srv.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}
