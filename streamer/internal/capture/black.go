package capture

// FrameMostlyBlack reports whether a BGRA frame is essentially empty.
// Capture fallbacks that violate GDI rules often return solid black frames.
func FrameMostlyBlack(bgra []byte, width, height int) bool {
	if width <= 0 || height <= 0 || len(bgra) < width*height*4 {
		return true
	}
	pixels := width * height
	step := pixels / 64
	if step < 1 {
		step = 1
	}
	lit := 0
	sampled := 0
	for i := 0; i < pixels; i += step {
		off := i * 4
		sampled++
		if bgra[off] > 8 || bgra[off+1] > 8 || bgra[off+2] > 8 {
			lit++
			if lit > 1 {
				return false
			}
		}
	}
	return sampled == 0 || lit == 0
}
