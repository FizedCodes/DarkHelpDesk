package capture

import "testing"

func TestStaticCaptureFPSDropsThenRampsInstantly(t *testing.T) {
	if StaticCaptureFPS(60, 0, true) != 60 {
		t.Fatal("a changed frame must keep the requested FPS")
	}
	if StaticCaptureFPS(60, 3, false) != 60 {
		t.Fatal("a short quiet stretch must keep full FPS")
	}
	idle := StaticCaptureFPS(60, 8, false)
	if idle < 5 || idle > 10 {
		t.Fatalf("idle capture should poll at 5-10 Hz, got %d", idle)
	}
	if StaticCaptureFPS(60, 20, true) != 60 {
		t.Fatal("capture must ramp back to full FPS instantly on change")
	}
}

func TestAcquireTimeoutForPaceUsesIdleWait(t *testing.T) {
	if AcquireTimeoutForPace(60, true, false) != 16 {
		t.Fatal("first frame should keep the longer DXGI wait")
	}
	if AcquireTimeoutForPace(60, false, false) != 8 {
		t.Fatal("active 60 FPS capture should keep the 8 ms wait")
	}
	if AcquireTimeoutForPace(60, false, true) != IdleAcquireTimeoutMS() {
		t.Fatal("idle capture should wait for the next DXGI frame")
	}
}

func TestActiveChangingFramesKeepRequestedCaptureRate(t *testing.T) {
	quiet := 0
	for i := 0; i < 60; i++ {
		fps := StaticCaptureFPS(60, quiet, true)
		if fps != 60 {
			t.Fatalf("active frame %d captured at %d FPS, want 60", i, fps)
		}
		quiet = NextQuietFrames(quiet, true)
		if AcquireTimeoutForPace(fps, false, fps < 60) != 8 {
			t.Fatal("active 60 FPS capture must keep the short DXGI wait")
		}
	}
}

func TestNextQuietFramesResetsOnDirty(t *testing.T) {
	if NextQuietFrames(7, true) != 0 {
		t.Fatal("a dirty frame must reset the quiet counter")
	}
	if NextQuietFrames(7, false) != 8 {
		t.Fatal("an unchanged frame must extend the quiet counter")
	}
}
