package capture

import (
	"testing"
	"time"
)

func TestCaptureBackoffDoublesFrom50msTo2s(t *testing.T) {
	if NextCaptureBackoff(0) != 50*time.Millisecond {
		t.Fatalf("first backoff=%s", NextCaptureBackoff(0))
	}
	if NextCaptureBackoff(50*time.Millisecond) != 100*time.Millisecond {
		t.Fatal("backoff must double")
	}
	if NextCaptureBackoff(1500*time.Millisecond) != 2*time.Second {
		t.Fatal("backoff must cap at 2s")
	}
	var rec CaptureRecovery
	now := time.Now()
	delay := rec.NoteFailure(now, AccessLostHRESULT, "ACCESS_LOST")
	if delay != 50*time.Millisecond {
		t.Fatalf("first ACCESS_LOST delay=%s", delay)
	}
	if rec.Ready(now.Add(10 * time.Millisecond)) {
		t.Fatal("recovery must wait for backoff")
	}
	if !rec.Ready(now.Add(50 * time.Millisecond)) {
		t.Fatal("recovery must run after backoff")
	}
	rec.OnSuccess()
	if rec.Failures != 0 || rec.Backoff != 0 {
		t.Fatal("success must clear recovery state")
	}
}

func TestOutputsNeedReenumerateOnModeChange(t *testing.T) {
	prev := []OutputRect{{X: 0, Y: 0, Width: 1920, Height: 1080}}
	same := []OutputRect{{X: 0, Y: 0, Width: 1920, Height: 1080}}
	if OutputsNeedReenumerate(prev, same) {
		t.Fatal("identical outputs must not re-enumerate")
	}
	resized := []OutputRect{{X: 0, Y: 0, Width: 1280, Height: 720}}
	if !OutputsNeedReenumerate(prev, resized) {
		t.Fatal("resolution change must re-enumerate")
	}
	moved := []OutputRect{{X: 1920, Y: 0, Width: 1920, Height: 1080}}
	if !OutputsNeedReenumerate(prev, moved) {
		t.Fatal("desktop rect change must re-enumerate")
	}
	rotated := []OutputRect{{X: 0, Y: 0, Width: 1920, Height: 1080, Rotation: 2}}
	if !OutputsNeedReenumerate(prev, rotated) {
		t.Fatal("rotation change must re-enumerate")
	}
}

func TestTextureNeedsRecreateOnInPlaceSizeChange(t *testing.T) {
	if !TextureNeedsRecreate(true, 1920, 1080, 1280, 720) {
		t.Fatal("GPU capture texture must be recreated on size change")
	}
	if TextureNeedsRecreate(true, 1920, 1080, 1920, 1080) {
		t.Fatal("same size must keep the existing texture")
	}
	if !TextureNeedsRecreate(false, 0, 0, 1920, 1080) {
		t.Fatal("missing texture must be created")
	}
}

func TestMonitorPixelsChangedEvenWhenDXGIIdle(t *testing.T) {
	w, h := 8, 4
	prev := make([]byte, w*h*4)
	next := make([]byte, w*h*4)
	copy(next, prev)
	if MonitorPixelsChanged(false, prev, next, w, h) {
		t.Fatal("identical pixels must stay idle")
	}
	next[12] = 9
	if !MonitorPixelsChanged(false, prev, next, w, h) {
		t.Fatal("changed pixels must not be counted idle")
	}
	if !MonitorPixelsChanged(true, prev, prev, w, h) {
		t.Fatal("DXGI dirty must encode")
	}
}

func TestDeviceRemovedAndAccessLostHRESULTS(t *testing.T) {
	if !IsAccessLost(AccessLostHRESULT) {
		t.Fatal("ACCESS_LOST HRESULT")
	}
	if !IsDeviceRemoved(DeviceRemovedHRESULT) {
		t.Fatal("DEVICE_REMOVED HRESULT")
	}
}
