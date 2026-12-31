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
	activeBitrateShare     = 0.80
	idleBitrateShare       = 0.20
	cursorActiveShare      = 0.70
	cursorIdleKeepalive    = 0.08
	cursorBusyInactiveRest = 0.30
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

// AllocateCursorBitrateShares gives the cursor's monitor the larger share of the
// quality total. Idle monitors keep only a keepalive slice. Single-monitor view
// returns a full share for the selected display.
func AllocateCursorBitrateShares(count, active int, idle []bool, allView bool) []float64 {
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
	busyOthers := 0
	idleOthers := 0
	for i := 0; i < count; i++ {
		if i == active {
			continue
		}
		if i < len(idle) && idle[i] {
			idleOthers++
		} else {
			busyOthers++
		}
	}
	if busyOthers == 0 && idleOthers == 0 {
		shares[active] = 1
		return shares
	}
	idleEach := 0.0
	if idleOthers > 0 {
		idleEach = cursorIdleKeepalive
		if idleEach*float64(idleOthers) > 0.20 {
			idleEach = 0.20 / float64(idleOthers)
		}
	}
	remain := 1 - idleEach*float64(idleOthers)
	if busyOthers == 0 {
		shares[active] = remain
		for i := 0; i < count; i++ {
			if i != active {
				shares[i] = idleEach
			}
		}
		return shares
	}
	activeShare := cursorActiveShare
	if activeShare > remain {
		activeShare = remain * 0.70
	}
	otherEach := (remain - activeShare) / float64(busyOthers)
	for i := 0; i < count; i++ {
		switch {
		case i == active:
			shares[i] = activeShare
		case i < len(idle) && idle[i]:
			shares[i] = idleEach
		default:
			shares[i] = otherEach
		}
	}
	return shares
}
