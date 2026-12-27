package encode

import "sync"

// BGRAToNV12 converts BGRA pixels to NV12 using a parallel row loop.
func BGRAToNV12(width, height int, bgra []byte) []byte {
	if width <= 0 || height <= 0 || len(bgra) < width*height*4 {
		return nil
	}
	width &^= 1
	height &^= 1
	out := make([]byte, width*height+width*height/2)
	yPlane := out[:width*height]
	uvPlane := out[width*height:]
	workers := 4
	var wg sync.WaitGroup
	rows := (height + workers - 1) / workers
	for w := 0; w < workers; w++ {
		start := w * rows
		end := start + rows
		if end > height {
			end = height
		}
		if start >= end {
			continue
		}
		wg.Add(1)
		go func(y0, y1 int) {
			defer wg.Done()
			for y := y0; y < y1; y++ {
				for x := 0; x < width; x++ {
					i := (y*width + x) * 4
					b := int(bgra[i])
					g := int(bgra[i+1])
					r := int(bgra[i+2])
					yPlane[y*width+x] = byte(clamp8((66*r+129*g+25*b+128)>>8 + 16))
					if y%2 == 0 && x%2 == 0 {
						u := clamp8(((-38*r - 74*g + 112*b + 128) >> 8) + 128)
						v := clamp8(((112*r - 94*g - 18*b + 128) >> 8) + 128)
						uv := (y/2)*width + x
						uvPlane[uv] = byte(u)
						uvPlane[uv+1] = byte(v)
					}
				}
			}
		}(start, end)
	}
	wg.Wait()
	return out
}

func clamp8(v int) int {
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return v
}

// FrameH264 prefixes Annex-B bytes with a keyframe flag and timestamp.
func FrameH264(keyframe bool, timestampMs uint64, annexB []byte) []byte {
	out := make([]byte, 9+len(annexB))
	if keyframe {
		out[0] = 1
	}
	out[1] = byte(timestampMs >> 56)
	out[2] = byte(timestampMs >> 48)
	out[3] = byte(timestampMs >> 40)
	out[4] = byte(timestampMs >> 32)
	out[5] = byte(timestampMs >> 24)
	out[6] = byte(timestampMs >> 16)
	out[7] = byte(timestampMs >> 8)
	out[8] = byte(timestampMs)
	copy(out[9:], annexB)
	return out
}

type annexBStart struct {
	dataStart int
	codeStart int
}

func annexBNALUnits(data []byte) [][]byte {
	var starts []annexBStart
	for i := 0; i+3 < len(data); i++ {
		if data[i] == 0 && data[i+1] == 0 && data[i+2] == 1 {
			starts = append(starts, annexBStart{dataStart: i + 3, codeStart: i})
			i += 2
		} else if i+4 < len(data) && data[i] == 0 && data[i+1] == 0 && data[i+2] == 0 && data[i+3] == 1 {
			starts = append(starts, annexBStart{dataStart: i + 4, codeStart: i})
			i += 3
		}
	}
	nals := make([][]byte, 0, len(starts))
	for i, start := range starts {
		end := len(data)
		if i+1 < len(starts) {
			end = starts[i+1].codeStart
		}
		if end > start.dataStart {
			nals = append(nals, data[start.dataStart:end])
		}
	}
	return nals
}

func AnnexBIsKeyframe(data []byte) bool {
	for _, nal := range annexBNALUnits(data) {
		if len(nal) == 0 {
			continue
		}
		nalType := nal[0] & 0x1f
		if nalType == 5 || nalType == 7 {
			return true
		}
	}
	return false
}

func AnnexBParameterSets(data []byte) (sps, pps []byte) {
	for _, nal := range annexBNALUnits(data) {
		if len(nal) == 0 {
			continue
		}
		switch nal[0] & 0x1f {
		case 7:
			sps = append([]byte(nil), nal...)
		case 8:
			pps = append([]byte(nil), nal...)
		}
	}
	return sps, pps
}

func AnnexBHasIDRWithParameterSets(data []byte) bool {
	hasSPS, hasPPS, hasIDR := false, false, false
	for _, nal := range annexBNALUnits(data) {
		if len(nal) == 0 {
			continue
		}
		switch nal[0] & 0x1f {
		case 7:
			hasSPS = true
		case 8:
			hasPPS = true
		case 5:
			hasIDR = true
		}
	}
	return hasSPS && hasPPS && hasIDR
}

func annexBStartCode() []byte { return []byte{0, 0, 0, 1} }

func PrependAnnexBParameterSets(annex, sps, pps []byte) []byte {
	if AnnexBHasIDRWithParameterSets(annex) || len(sps) == 0 || len(pps) == 0 {
		return annex
	}
	out := make([]byte, 0, 8+len(sps)+len(pps)+len(annex))
	out = append(out, annexBStartCode()...)
	out = append(out, sps...)
	out = append(out, annexBStartCode()...)
	out = append(out, pps...)
	out = append(out, annex...)
	return out
}

func BitrateForQuality(slider int, lowData bool) int {
	bitrate := 3_000_000
	switch {
	case slider <= 1:
		bitrate = 1_500_000
	case slider <= 3:
		bitrate = 2_000_000
	case slider <= 6:
		bitrate = 3_000_000
	default:
		bitrate = 4_000_000
	}
	if lowData && bitrate > 1_500_000 {
		bitrate = 1_500_000
	}
	return bitrate
}
