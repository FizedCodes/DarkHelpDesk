package session

import (
	"sync/atomic"
	"testing"
	"time"

	"darkhelpdesk/streamer/internal/capture"
	"darkhelpdesk/streamer/internal/flags"
)

func TestIndependentPipelinesSlowMonitorDoesNotStallTheOther(t *testing.T) {
	var fast, slow atomic.Int64
	done := make(chan struct{})
	go func() {
		time.Sleep(220 * time.Millisecond)
		close(done)
	}()
	RunIndependentPipelines(done, pipelineHooks{
		indexes: []int{0, 1},
		fps:     60,
		capture: func(index int) (capture.MonitorFrame, error) {
			return capture.MonitorFrame{Index: index, Frame: capture.Frame{Width: 64, Height: 64, Dirty: true}}, nil
		},
		encode: func(index int, frame capture.MonitorFrame) error {
			if index == 0 {
				time.Sleep(40 * time.Millisecond)
				slow.Add(1)
				return nil
			}
			time.Sleep(4 * time.Millisecond)
			fast.Add(1)
			return nil
		},
	})
	if fast.Load() < 8 {
		t.Fatalf("fast monitor stalled behind the slow one: fast=%d slow=%d", fast.Load(), slow.Load())
	}
	if slow.Load() < 2 {
		t.Fatalf("slow monitor made no progress: slow=%d", slow.Load())
	}
	if fast.Load() <= slow.Load() {
		t.Fatalf("independent pipelines must let the fast monitor run ahead: fast=%d slow=%d", fast.Load(), slow.Load())
	}
}

func TestParallelMonitorsKillSwitch(t *testing.T) {
	flags.ResetForTest()
	defer flags.ResetForTest()
	if !flags.Current().ParallelMonitors || !flags.Current().ZeroCopy {
		t.Fatal("v1.24 flags must default on")
	}
	cur := flags.Current()
	cur.ParallelMonitors = false
	cur.ZeroCopy = false
	flags.SetCurrent(cur)
	if flags.Current().ParallelMonitors || flags.Current().ZeroCopy {
		t.Fatal("kill switch must restore the serial/readback path")
	}
}

func TestPriorityPayloadOnPong(t *testing.T) {
	srv := &Server{hostActive: 1, viewerPriority: 0, viewerPrioritySet: true, viewerPriorityMode: "follow"}
	msg := protocolPong()
	srv.attachPriority(&msg)
	if msg.PriorityMode != "follow" {
		t.Fatalf("priorityMode=%s", msg.PriorityMode)
	}
	if msg.PriorityMonitor == nil || *msg.PriorityMonitor != 0 {
		t.Fatalf("priorityMonitor=%v", msg.PriorityMonitor)
	}
}
