package encode

// MonitorMaxWidth caps an individual display. Standard 1080p stays native;
// wider panels (4K) and Low-Data mode downscale that monitor only.
func MonitorMaxWidth(lowData bool) int {
	if lowData {
		return 1280
	}
	return 1920
}

// ScaleMonitorInto downscales one monitor when it exceeds the per-display cap.
func ScaleMonitorInto(dst []byte, width, height int, bgra []byte, lowData bool) (int, int, []byte, []byte) {
	maxW := MonitorMaxWidth(lowData)
	if width <= maxW || width <= 0 || height <= 0 {
		return width, height, bgra, dst
	}
	dstW := maxW
	dstH := height * dstW / width
	if dstH < 1 {
		dstH = 1
	}
	dstW &^= 1
	dstH &^= 1
	if dstW < 2 {
		dstW = 2
	}
	if dstH < 2 {
		dstH = 2
	}
	out := ScaleBGRAInto(dst, width, height, dstW, dstH, bgra)
	return dstW, dstH, out, out
}

// MonitorActivity describes one display for shared bitrate allocation.
type MonitorActivity struct {
	Active bool
}

const (
	activeBitrateShare  = 0.80
	idleBitrateShare    = 0.20
	cursorActiveShare   = 1.0
	cursorInactiveShare = 0.55
)

// AllocateMonitorBitrateShares splits the Quality bitrate budget across monitors.
// A moving display receives about 80% while a static display keeps a small idle share.
func AllocateMonitorBitrateShares(monitors []MonitorActivity) []float64 {
	n := len(monitors)
	if n == 0 {
		return nil
	}
	shares := make([]float64, n)
	if n == 1 {
		shares[0] = 1
		return shares
	}
	active := 0
	for _, mon := range monitors {
		if mon.Active {
			active++
		}
	}
	idle := n - active
	if active == 0 {
		each := 1 / float64(n)
		for i := range shares {
			shares[i] = each
		}
		return shares
	}
	if idle == 0 {
		each := 1 / float64(active)
		for i := range shares {
			shares[i] = each
		}
		return shares
	}
	activeEach := activeBitrateShare / float64(active)
	idleEach := idleBitrateShare / float64(idle)
	for i, mon := range monitors {
		if mon.Active {
			shares[i] = activeEach
		} else {
			shares[i] = idleEach
		}
	}
	return shares
}

// AllocateCursorBitrateShares gives the active monitor PR #19's full per-encoder
// q-level target. Inactive monitors get 55% of that target. Single-monitor view
// returns a full share for the selected display.
func AllocateCursorBitrateShares(count, active int, idle []bool, allView bool) []float64 {
	_ = idle
	if count <= 0 {
		return nil
	}
	shares := make([]float64, count)
	if count == 1 || !allView {
		for i := range shares {
			shares[i] = 1
		}
		return shares
	}
	if active < 0 || active >= count {
		active = 0
	}
	for i := range shares {
		if i == active {
			shares[i] = cursorActiveShare
		} else {
			shares[i] = cursorInactiveShare
		}
	}
	return shares
}

// MonitorBitrateTarget is the encoder mean bitrate for one display.
func MonitorBitrateTarget(slider int, lowData bool, width int, congestion, share float64) int {
	if congestion <= 0 {
		congestion = 1
	}
	if share <= 0 {
		share = 1
	}
	bitrate := BitrateForQualityScaled(slider, lowData, width, congestion*share)
	if share < 1 {
		floor := BackgroundBitrateFloor(slider, lowData)
		if bitrate < floor {
			bitrate = floor
		}
	}
	return bitrate
}
