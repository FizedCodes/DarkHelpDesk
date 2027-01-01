package session

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"darkhelpdesk/streamer/internal/encode"
)

func TestBitrateShareReallocationUsesLiveScaleWithoutReconfigure(t *testing.T) {
	first := encode.AllocateCursorBitrateShares(2, 0, []bool{false, false}, true)
	second := encode.AllocateCursorBitrateShares(2, 1, []bool{false, true}, true)
	if first[0] == second[0] || first[1] == second[1] {
		t.Fatalf("active switch must reallocate shares, first=%v second=%v", first, second)
	}
	if encode.MonitorBitrateTarget(6, false, 1920, 1, first[0]) != encode.BitrateForQuality(6, false, 1920) {
		t.Fatal("active monitor must use PR #19's full per-encoder q6 target")
	}
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("caller path")
	}
	src, err := os.ReadFile(filepath.Join(filepath.Dir(file), "session.go"))
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	if !strings.Contains(text, "encode.SetBitrateScale(encoder, writer.BitrateScale()*share)") {
		t.Fatal("bitrate shares must apply through the live SetBitrateScale path")
	}
	if strings.Contains(text, "encoder.Close()") && strings.Contains(text, "active switch") {
		t.Fatal("active switch must not rebuild encoders")
	}
	hw, err := os.ReadFile(filepath.Join(filepath.Dir(file), "..", "encode", "hw_windows.go"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(hw), "applyRateControl(e.transform, bitrate, MaxQPForQuality(slider))") {
		t.Fatal("live bitrate must use CODECAPI rate control")
	}
	if !strings.Contains(string(hw), "e.configuredFPS != e.frameRate()") {
		t.Fatal("FPS reconfigure guard must stay in the encoder")
	}
}
