package capture

// OutputFrame is one monitor's cached BGRA pixels in virtual-desktop coordinates.
type OutputFrame struct {
	X, Y, Width, Height int
	BGRA                []byte
}

// VirtualBounds returns the union of monitor rectangles.
func VirtualBounds(outputs []OutputFrame) (minX, minY, width, height int) {
	if len(outputs) == 0 {
		return 0, 0, 0, 0
	}
	minX, minY = outputs[0].X, outputs[0].Y
	maxX, maxY := outputs[0].X+outputs[0].Width, outputs[0].Y+outputs[0].Height
	for _, out := range outputs[1:] {
		if out.X < minX {
			minX = out.X
		}
		if out.Y < minY {
			minY = out.Y
		}
		if out.X+out.Width > maxX {
			maxX = out.X + out.Width
		}
		if out.Y+out.Height > maxY {
			maxY = out.Y + out.Height
		}
	}
	return minX, minY, maxX - minX, maxY - minY
}

// CompositeBGRA copies each monitor buffer into a virtual-desktop canvas.
func CompositeBGRA(dst []byte, dstW, dstH, originX, originY int, outputs []OutputFrame) {
	need := dstW * dstH * 4
	if dstW <= 0 || dstH <= 0 || len(dst) < need {
		return
	}
	for i := 0; i < need; i++ {
		dst[i] = 0
	}
	for _, out := range outputs {
		if out.Width <= 0 || out.Height <= 0 || len(out.BGRA) < out.Width*out.Height*4 {
			continue
		}
		dx := out.X - originX
		dy := out.Y - originY
		for y := 0; y < out.Height; y++ {
			destY := dy + y
			if destY < 0 || destY >= dstH {
				continue
			}
			srcX, destX, width := 0, dx, out.Width
			if destX < 0 {
				srcX = -destX
				width += destX
				destX = 0
			}
			if destX+width > dstW {
				width = dstW - destX
			}
			if width <= 0 {
				continue
			}
			si := (y*out.Width + srcX) * 4
			di := (destY*dstW + destX) * 4
			copy(dst[di:di+width*4], out.BGRA[si:si+width*4])
		}
	}
}
